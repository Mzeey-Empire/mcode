import * as NodeFS from "node:fs";
import { resolveBindings, resolveOperation } from "./bindings.mjs";
import { FAMILIES } from "./families.mjs";

function isFilesystemImportCall(ts, node) {
  const argument = node.arguments[0];
  return (node.expression.kind === ts.SyntaxKind.ImportKeyword
    || (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    && argument && ts.isStringLiteral(argument) && FAMILIES.filesystem.modules.includes(argument.text);
}

/** Parse one source without executing it and return invocation findings and inspection diagnostics. */
export function inspectFile(ts, absoluteFile, file, options) {
  const findings = [];
  const diagnostics = [];
  let text;
  try {
    text = NodeFS.readFileSync(absoluteFile, "utf8");
  } catch (error) {
    return { findings, diagnostics: [{ category: "inspection", file, message: error.message }] };
  }
  const source = ts.createSourceFile(absoluteFile, text, ts.ScriptTarget.Latest, true);
  const location = (node) => {
    const position = source.getLineAndCharacterOfPosition(node.getStart(source));
    return { file, line: position.line + 1, column: position.character + 1 };
  };
  for (const diagnostic of source.parseDiagnostics) {
    diagnostics.push({ category: "inspection", file, message: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n") });
  }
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
  function inspectModuleDeclaration(node) {
    if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const specifier = node.moduleSpecifier.text;
      const firstParty = specifier.startsWith(".") || specifier.startsWith("@mcode/")
        || Object.keys(options.paths ?? {}).some((pattern) => specifier.startsWith(pattern.split("*")[0]));
      if (firstParty && !ts.resolveModuleName(specifier, absoluteFile, options, ts.sys).resolvedModule) {
        diagnostics.push({ category: "inspection", ...location(node), message: `Unresolved first-party import: ${specifier}` });
      }
    }
  }
  const visit = (node) => {
    if (ts.isCallExpression(node)) inspectCall(node);
    if (ts.isImportEqualsDeclaration(node)) inspectImportEquals(node);
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) inspectModuleDeclaration(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { findings, diagnostics };
}
