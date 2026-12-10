import { FAMILIES } from "./families.mjs";

/** Resolve a counted module specifier without depending on any particular family. */
export function resolveModule(specifier) {
  // SQLite counts module declarations and expressions, rather than callable bindings.
  const family = Object.keys(FAMILIES).find((key) => key !== "sqliteImport" && Object.hasOwn(FAMILIES[key].modules, specifier));
  if (!family) return undefined;
  const prefix = FAMILIES[family].modules[specifier] || null;
  return { family, operation: prefix, prefix, module: specifier };
}

function resolveGlobal(name) {
  const family = Object.keys(FAMILIES).find((key) => Object.hasOwn(FAMILIES[key].globals, name));
  if (!family) return undefined;
  const prefix = FAMILIES[family].globals[name] || null;
  return { family, operation: prefix, prefix, module: name, global: true };
}

function member(binding, name) {
  if (!binding) return undefined;
  const operation = binding.operation ? `${binding.operation}.${name}` : name;
  const supported = FAMILIES[binding.family].operations.some((key) => key === operation || key.startsWith(operation + "."));
  return supported ? { ...binding, operation } : undefined;
}

/** Return whether a declaration preserves a binding without mutation or defaults. */
export function isConstBinding(ts, declaration) {
  if (!ts.isVariableDeclaration(declaration) || !(declaration.parent.flags & ts.NodeFlags.Const)) return false;
  if (declaration.parent.parent.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) return false;
  if (ts.isIdentifier(declaration.name)) return true;
  return ts.isObjectBindingPattern(declaration.name) && declaration.name.elements.every((element) => {
    const key = element.propertyName ?? element.name;
    return !element.dotDotDotToken && !element.initializer && ts.isIdentifier(element.name)
      && (ts.isIdentifier(key) || ts.isStringLiteral(key));
  });
}

function bindClause(ts, clause, binding, checker, bindings) {
  if (clause.name) bindings.set(checker.getSymbolAtLocation(clause.name), binding);
  if (!clause.namedBindings) return;
  if (ts.isNamespaceImport(clause.namedBindings)) {
    bindings.set(checker.getSymbolAtLocation(clause.namedBindings.name), binding);
    return;
  }
  for (const element of clause.namedBindings.elements) {
    if (element.isTypeOnly) continue;
    const name = (element.propertyName ?? element.name).text;
    bindings.set(checker.getSymbolAtLocation(element.name), name === "default" ? binding : member(binding, name));
  }
}

function bindImportEquals(ts, statement, checker, bindings) {
  if (statement.isTypeOnly || !ts.isExternalModuleReference(statement.moduleReference)) return;
  const expression = statement.moduleReference.expression;
  if (expression && ts.isStringLiteral(expression)) {
    bindings.set(checker.getSymbolAtLocation(statement.name), resolveModule(expression.text));
  }
}

/** Resolve supported import bindings by symbol so local shadowing cannot count as a call. */
export function resolveBindings(ts, source, checker) {
  const bindings = new Map();
  for (const statement of source.statements) {
    if (ts.isImportEqualsDeclaration(statement)) bindImportEquals(ts, statement, checker, bindings);
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const binding = resolveModule(statement.moduleSpecifier.text);
    const clause = statement.importClause;
    if (binding && clause && !clause.isTypeOnly) bindClause(ts, clause, binding, checker, bindings);
  }
  return bindings;
}

function resolveIdentifier(ts, expression, checker, bindings, seen) {
  const symbol = ts.isShorthandPropertyAssignment(expression.parent)
    ? checker.getShorthandAssignmentValueSymbol(expression.parent)
    : checker.getSymbolAtLocation(expression);
  if (!symbol) return resolveGlobal(expression.text);
  if (seen.has(symbol)) return undefined;
  if (bindings.has(symbol)) return bindings.get(symbol);
  seen.add(symbol);
  return resolveDeclaration(ts, symbol.valueDeclaration, checker, bindings, seen);
}

function resolveDeclaration(ts, declaration, checker, bindings, seen) {
  if (!declaration) return undefined;
  if (ts.isVariableDeclaration(declaration) && isConstBinding(ts, declaration) && declaration.initializer) {
    return resolveOperation(ts, declaration.initializer, checker, bindings, seen);
  }
  if (ts.isBindingElement(declaration)) {
    const variable = declaration.parent.parent;
    if (!isConstBinding(ts, variable) || !variable.initializer) return undefined;
    const binding = resolveOperation(ts, variable.initializer, checker, bindings, seen);
    return member(binding, (declaration.propertyName ?? declaration.name).text);
  }
  return undefined;
}

function resolveModuleCall(ts, expression, checker) {
  const awaited = ts.isAwaitExpression(expression);
  const call = awaited ? expression.expression : expression;
  if (!ts.isCallExpression(call) || call.arguments.length !== 1 || !ts.isStringLiteral(call.arguments[0])) return undefined;
  if (awaited) return call.expression.kind === ts.SyntaxKind.ImportKeyword ? resolveModule(call.arguments[0].text) : undefined;
  if (!ts.isIdentifier(call.expression) || call.expression.text !== "require") return undefined;
  return checker.getSymbolAtLocation(call.expression) ? undefined : resolveModule(call.arguments[0].text);
}

function resolveMember(ts, expression, checker, bindings, seen) {
  if (ts.isPropertyAccessExpression(expression)) {
    return member(resolveOperation(ts, expression.expression, checker, bindings, seen), expression.name.text);
  }
  if (ts.isElementAccessExpression(expression) && ts.isStringLiteral(expression.argumentExpression)) {
    return member(resolveOperation(ts, expression.expression, checker, bindings, seen), expression.argumentExpression.text);
  }
  return undefined;
}

/** Identify an API or module through supported expressions and transitive const aliases. */
export function resolveOperation(ts, expression, checker, bindings, seen = new Set()) {
  if (ts.isIdentifier(expression)) return resolveIdentifier(ts, expression, checker, bindings, seen);
  if (ts.isParenthesizedExpression(expression)) return resolveOperation(ts, expression.expression, checker, bindings, seen);
  if (ts.isAwaitExpression(expression) || ts.isCallExpression(expression)) return resolveModuleCall(ts, expression, checker);
  return resolveMember(ts, expression, checker, bindings, seen);
}

function helperFromSymbol(ts, symbol, checker, helpers, seen) {
  if (!symbol || seen.has(symbol)) return undefined;
  seen.add(symbol);
  if (symbol.flags & ts.SymbolFlags.Alias) {
    return helperFromSymbol(ts, checker.getAliasedSymbol(symbol), checker, helpers, seen);
  }
  const declaration = symbol.valueDeclaration;
  if (helpers.has(declaration)) return helpers.get(declaration);
  return helperFromDeclaration(ts, declaration, checker, helpers, seen);
}

function helperFromDeclaration(ts, declaration, checker, helpers, seen) {
  if (!declaration) return undefined;
  if (ts.isVariableDeclaration(declaration) && isConstBinding(ts, declaration) && declaration.initializer) {
    return resolveHelper(ts, declaration.initializer, checker, helpers, seen);
  }
  if (ts.isBindingElement(declaration)) {
    const variable = declaration.parent.parent;
    if (!isConstBinding(ts, variable) || !variable.initializer) return undefined;
    const name = (declaration.propertyName ?? declaration.name).text;
    const property = checker.getTypeAtLocation(variable.initializer).getProperty(name);
    return helperFromSymbol(ts, property, checker, helpers, seen);
  }
  return undefined;
}

/** Resolve audited helpers by their declarations through imports and supported const bindings. */
export function resolveHelper(ts, expression, checker, helpers, seen = new Set()) {
  if (ts.isParenthesizedExpression(expression)) return resolveHelper(ts, expression.expression, checker, helpers, seen);
  let target = expression;
  if (ts.isPropertyAccessExpression(expression)) target = expression.name;
  if (ts.isElementAccessExpression(expression)) {
    if (!ts.isStringLiteral(expression.argumentExpression)) return undefined;
    target = expression.argumentExpression;
  }
  return helperFromSymbol(ts, checker.getSymbolAtLocation(target), checker, helpers, seen);
}
