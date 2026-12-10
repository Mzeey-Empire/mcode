import { FAMILIES } from "./families.mjs";

function bindImportClause(ts, clause, family, checker, bindings) {
  if (clause.name) bindings.set(checker.getSymbolAtLocation(clause.name), { family, operation: null });
  if (!clause.namedBindings) return;
  if (ts.isNamespaceImport(clause.namedBindings)) {
    bindings.set(checker.getSymbolAtLocation(clause.namedBindings.name), { family, operation: null });
    return;
  }
  for (const element of clause.namedBindings.elements) {
    if (element.isTypeOnly) continue;
    const imported = (element.propertyName ?? element.name).text;
    bindings.set(checker.getSymbolAtLocation(element.name), {
      family,
      operation: imported === "default" ? null : imported,
    });
  }
}

/** Resolve supported import bindings by symbol so local shadowing cannot count as a call. */
export function resolveBindings(ts, source, checker) {
  const bindings = new Map();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const family = Object.keys(FAMILIES).find((key) => FAMILIES[key].modules.includes(statement.moduleSpecifier.text));
    const clause = statement.importClause;
    if (!family || !clause || clause.isTypeOnly) continue;
    bindImportClause(ts, clause, family, checker, bindings);
  }
  return bindings;
}

/** Identify a directly imported operation or a property path on an imported object. */
export function resolveOperation(ts, expression, checker, bindings) {
  if (ts.isIdentifier(expression)) return bindings.get(checker.getSymbolAtLocation(expression));
  if (!ts.isPropertyAccessExpression(expression)) return undefined;
  const binding = resolveOperation(ts, expression.expression, checker, bindings);
  if (!binding) return undefined;
  return { family: binding.family, operation: binding.operation ? `${binding.operation}.${expression.name.text}` : expression.name.text };
}
