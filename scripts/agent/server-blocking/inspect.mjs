import { resolveBindings, resolveOperation } from "./bindings.mjs";
import { FAMILIES } from "./families.mjs";

function isFilesystemImportCall(ts, node) {
  const argument = node.arguments[0];
  return (node.expression.kind === ts.SyntaxKind.ImportKeyword
    || (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    && argument && ts.isStringLiteral(argument) && FAMILIES.filesystem.modules.includes(argument.text);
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
  function inspectCall(node) {
    const binding = resolveOperation(ts, node.expression, checker, bindings);
    if (binding && FAMILIES[binding.family].operations.includes(binding.operation)) {
      findings.push({ family: binding.family, operation: binding.operation, ...location(node) });
    }
    if (ts.isElementAccessExpression(node.expression)
      && resolveOperation(ts, node.expression.expression, checker, bindings)) {
      diagnostics.push({ category: "inspection", ...location(node), message: "Unsupported filesystem element access binding" });
    }
    if (isFilesystemImportCall(ts, node)) {
      diagnostics.push({ category: "inspection", ...location(node), message: "Unsupported filesystem import binding" });
    }
  }
  function inspectImportEquals(node) {
    if (ts.isExternalModuleReference(node.moduleReference)
      && node.moduleReference.expression && ts.isStringLiteral(node.moduleReference.expression)
      && FAMILIES.filesystem.modules.includes(node.moduleReference.expression.text)) {
      diagnostics.push({ category: "inspection", ...location(node), message: "Unsupported filesystem import binding" });
    }
  }
  const visit = (node) => {
    if (ts.isCallExpression(node)) inspectCall(node);
    if (ts.isImportEqualsDeclaration(node)) inspectImportEquals(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { findings, diagnostics };
}
