import { isConstBinding, resolveBindings, resolveHelper, resolveModule, resolveOperation } from "./bindings.mjs";
import { relativeFile } from "./discover.mjs";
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

function onlyTypeSpecifiers(ts, clause) {
  return Boolean(clause && (ts.isNamedImports(clause) || ts.isNamedExports(clause))
    && clause.elements.length > 0 && clause.elements.every((element) => element.isTypeOnly));
}

function isTypeOnlyImport(ts, clause) {
  if (!clause) return false;
  return clause.isTypeOnly || (!clause.name && onlyTypeSpecifiers(ts, clause.namedBindings));
}

function sqliteModuleCall(ts, node, checker) {
  const dynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
  const requireCall = ts.isIdentifier(node.expression) && node.expression.text === "require"
    && !checker.getSymbolAtLocation(node.expression);
  if (dynamicImport || requireCall) return { specifier: node.arguments[0], typeOnly: false };
  return undefined;
}

function sqliteReference(ts, node, checker) {
  if (ts.isImportDeclaration(node)) {
    return { specifier: node.moduleSpecifier, typeOnly: isTypeOnlyImport(ts, node.importClause) };
  }
  if (ts.isExportDeclaration(node)) {
    return { specifier: node.moduleSpecifier, typeOnly: node.isTypeOnly || onlyTypeSpecifiers(ts, node.exportClause) };
  }
  if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
    return { specifier: node.moduleReference.expression, typeOnly: node.isTypeOnly };
  }
  if (ts.isCallExpression(node)) return sqliteModuleCall(ts, node, checker);
  return undefined;
}

function sqliteImport(ts, node, checker) {
  const reference = sqliteReference(ts, node, checker);
  const specifier = reference?.specifier;
  if (!specifier || !ts.isStringLiteral(specifier) || !Object.hasOwn(FAMILIES.sqliteImport.modules, specifier.text)) return undefined;
  return `${specifier.text}:${reference.typeOnly ? "type-only" : "value"}`;
}

/** Inspect one parsed source without executing it and return findings and binding diagnostics. */
export function inspectFile(ts, source, file, checker, helpers) {
  const findings = [];
  const diagnostics = [];
  const location = (node) => {
    const position = source.getLineAndCharacterOfPosition(node.getStart(source));
    return { file, line: position.line + 1, column: position.character + 1 };
  };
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
    const helper = resolveHelper(ts, node.expression, checker, helpers);
    if (helper) findings.push({ family: "helper", operation: helper, ...location(node) });
    const binding = resolveOperation(ts, node.expression, checker, bindings);
    if (binding && FAMILIES[binding.family].operations.includes(binding.operation)) {
      findings.push({ family: binding.family, operation: binding.operation, ...location(node) });
    }
  }
  const visit = (node) => {
    const operation = sqliteImport(ts, node, checker);
    if (operation) findings.push({ family: "sqliteImport", operation, ...location(node) });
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

function collectConstHelpers(ts, statement, declarations) {
  if (!(statement.declarationList.flags & ts.NodeFlags.Const)) return;
  for (const declaration of statement.declarationList.declarations) {
    if (ts.isIdentifier(declaration.name)) declarations.set(declaration.name.text, declaration);
  }
}

function collectMethodHelpers(ts, statement, declarations) {
  if (!statement.name) return;
  for (const method of statement.members) {
    if (ts.isMethodDeclaration(method) && method.body && (ts.isIdentifier(method.name) || ts.isStringLiteral(method.name))) {
      declarations.set(`${statement.name.text}.${method.name.text}`, method);
    }
  }
}

function declaredHelpers(ts, source) {
  const declarations = new Map();
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name && statement.body) declarations.set(statement.name.text, statement);
    if (ts.isVariableStatement(statement)) collectConstHelpers(ts, statement, declarations);
    if (ts.isClassDeclaration(statement)) collectMethodHelpers(ts, statement, declarations);
  }
  return declarations;
}

/** Bind reviewed registrations to declarations and diagnose deleted, renamed or unreachable helpers. */
export function registerHelpers(ts, root, sources, registrations) {
  const byFile = new Map([...sources.values()].map((source) => [relativeFile(root, source.fileName), declaredHelpers(ts, source)]));
  const helpers = new Map();
  const diagnostics = [];
  for (const entry of registrations) {
    const operation = `${entry.file}#${entry.symbol}`;
    const declaration = byFile.get(entry.file)?.get(entry.symbol);
    if (declaration) helpers.set(declaration, operation);
    else diagnostics.push({ category: "policy", file: "scripts/agent/server-blocking/policy.json", message: `Stale helper registration: ${operation}` });
  }
  return { helpers, diagnostics };
}
