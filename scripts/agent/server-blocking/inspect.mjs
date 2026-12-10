import { isConstBinding, resolveBindings, resolveModule, resolveOperation } from "./bindings.mjs";
import { FAMILIES } from "./families.mjs";

function exportsCountedMember(ts, clause, binding) {
  if (!clause || !ts.isNamedExports(clause)) return true;
  return clause.elements.some((element) => {
    if (element.isTypeOnly) return false;
    const name = (element.propertyName ?? element.name).text;
    const operation = binding.prefix ? `${binding.prefix}.${name}` : name;
    return name === "default" || FAMILIES[binding.family].operations.some((key) => key === operation || key.startsWith(operation + "."));
  });
}

function isSupportedReference(ts, node, binding) {
  const parent = node.parent;
  if (ts.isParenthesizedExpression(parent)) return true;
  if (ts.isCallExpression(parent) && parent.expression === node) {
    return FAMILIES[binding.family].operations.includes(binding.operation);
  }
  if (ts.isVariableDeclaration(parent) && parent.initializer === node) return isConstBinding(ts, parent);
  // Declaration names and property names are not value reads.
  if (ts.isVariableDeclaration(parent) || ts.isBindingElement(parent)) return parent.name === node;
  return ts.isPropertyAccessExpression(parent) && parent.name === node;
}

/** Inspect one parsed source without executing it and return findings and binding diagnostics. */
export function inspectFile(ts, source, file, options) {
  const findings = [];
  const diagnostics = [];
  const absoluteFile = source.fileName;
  const location = (node) => {
    const position = source.getLineAndCharacterOfPosition(node.getStart(source));
    return { file, line: position.line + 1, column: position.character + 1 };
  };
  // A single-file program supplies lexical symbols, without loading or inspecting dependency code.
  const program = ts.createProgram([absoluteFile], { ...options, noLib: true, noResolve: true }, {
    ...ts.createCompilerHost(options),
    getSourceFile: (name) => name === absoluteFile ? source : undefined,
  });
  const checker = program.getTypeChecker();
  const bindings = resolveBindings(ts, source, checker);
  const resolve = (node) => resolveOperation(ts, node, checker, bindings);
  const diagnose = (node, message, binding) => {
    diagnostics.push({ category: "inspection", ...location(node), message: `${message}: ${binding.operation ?? binding.module}` });
  };

  function inspectExport(node) {
    if (node.isTypeOnly) return;
    if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const binding = resolveModule(node.moduleSpecifier.text);
      if (!binding) return;
      if (exportsCountedMember(ts, node.exportClause, binding)) diagnose(node, "Unsupported re-export", binding);
      return;
    }
    inspectLocalExport(node);
  }

  function inspectLocalExport(node) {
    if (!node.exportClause || !ts.isNamedExports(node.exportClause)) return;
    for (const element of node.exportClause.elements) {
      if (element.isTypeOnly) continue;
      const symbol = checker.getExportSpecifierLocalTargetSymbol(element);
      const binding = bindings.get(symbol) ?? (symbol?.valueDeclaration?.name && resolve(symbol.valueDeclaration.name));
      if (binding) diagnose(element, "Unsupported re-export", binding);
    }
  }

  function inspectReference(node, binding) {
    const parent = node.parent;
    if ((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === node) {
      inspectProperty(node, parent, binding);
      return;
    }
    if (binding.global && binding.operation === binding.prefix) return;
    if (!isSupportedReference(ts, node, binding)) diagnose(node, "Escaping reference", binding);
  }

  function inspectProperty(node, parent, binding) {
    if (ts.isElementAccessExpression(parent) && !ts.isStringLiteral(parent.argumentExpression) && binding.operation === binding.prefix) {
      diagnose(parent, "Nonliteral computed binding", binding);
    } else if (binding.operation !== binding.prefix && !resolve(parent)) {
      diagnose(node, "Escaping reference", binding);
    }
  }

  function inspectCall(node) {
    const binding = resolveOperation(ts, node.expression, checker, bindings);
    if (binding && FAMILIES[binding.family].operations.includes(binding.operation)) {
      findings.push({ family: binding.family, operation: binding.operation, ...location(node) });
    }
  }
  const visit = (node) => {
    if (ts.isTypeNode(node) || ts.isImportDeclaration(node) || ts.isImportEqualsDeclaration(node)) return;
    if (ts.isExportDeclaration(node)) {
      inspectExport(node);
      return;
    }
    if (ts.isCallExpression(node)) inspectCall(node);
    const binding = resolve(node);
    if (binding) inspectReference(node, binding);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { findings, diagnostics };
}
