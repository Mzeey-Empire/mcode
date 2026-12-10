/** Offline starting inventory, deliberately separate from the future budget inspector. */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import ts from "../../../apps/server/node_modules/typescript/lib/typescript.js";

const root = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "../../..");
const canonicalPaths = new Map<string, string>();
function relative(file: string): string {
  let canonical = canonicalPaths.get(file);
  if (!canonical) {
    canonical = NodePath.relative(root, NodeFS.realpathSync.native(file)).replaceAll("\\", "/");
    canonicalPaths.set(file, canonical);
  }
  return canonical;
}
const absolute = (file: string) => NodePath.resolve(root, file);
const configFile = absolute("apps/server/tsconfig.json");
const config = ts.readConfigFile(configFile, ts.sys.readFile);
if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, NodePath.dirname(configFile));
const options = { ...parsed.options, allowJs: true, noEmit: true };
const excluded = (file: string) => /(?:^|\/)(?:__tests__|__fixtures__|node_modules|dist)(?:\/|$)/.test(file)
  || /\.(?:test|spec|bench)\.[cm]?[jt]sx?$/.test(file) || /\.d\.[cm]?ts$/.test(file);
const firstParty = (file: string) => /^(?:apps\/server\/src\/|packages\/[^/]+\/src\/)/.test(relative(file));
const files = new Map<string, ts.SourceFile>();
const edges: { from: string; to: string; kind: string }[] = [];
const diagnostics: string[] = [];
const pending = parsed.fileNames.filter((file) => !excluded(relative(file)));

function literal(node: ts.Node | undefined): string | undefined {
  return node && ts.isStringLiteralLike(node) ? node.text : undefined;
}
function importTarget(node: ts.Node): { name: string; kind: string } | undefined {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
    const name = literal(node.moduleSpecifier);
    if (name && !typeOnlyDeclaration(node)) return { name, kind: "import/export" };
  }
  if (ts.isImportEqualsDeclaration(node)) return importEqualsTarget(node);
  return expressionTarget(node);
}
function importEqualsTarget(node: ts.ImportEqualsDeclaration): { name: string; kind: string } | undefined {
  if (!node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)) {
    const name = literal(node.moduleReference.expression);
    if (name) return { name, kind: "require" };
  }
}
function typeOnlyDeclaration(node: ts.ImportDeclaration | ts.ExportDeclaration): boolean {
  if (ts.isExportDeclaration(node)) return typeOnlyExport(node);
  const clause = node.importClause;
  if (!clause) return false;
  if (clause.isTypeOnly) return true;
  if (clause.name || !clause.namedBindings || !ts.isNamedImports(clause.namedBindings)) return false;
  return clause.namedBindings.elements.length > 0 && clause.namedBindings.elements.every((element) => element.isTypeOnly);
}
function typeOnlyExport(node: ts.ExportDeclaration): boolean {
  if (node.isTypeOnly) return true;
  if (!node.exportClause || !ts.isNamedExports(node.exportClause)) return false;
  return node.exportClause.elements.length > 0 && node.exportClause.elements.every((element) => element.isTypeOnly);
}
function moduleCall(node: ts.CallExpression): boolean {
  return node.expression.kind === ts.SyntaxKind.ImportKeyword
    || ts.isIdentifier(node.expression) && node.expression.text === "require";
}
function expressionTarget(node: ts.Node): { name: string; kind: string } | undefined {
  if (ts.isCallExpression(node) && moduleCall(node)) {
    const name = literal(node.arguments[0]);
    if (name) return { name, kind: "dynamic/require" };
  }
  if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "URL") {
    const name = literal(node.arguments?.[0]);
    if (name && /\.[cm]?[jt]s$/.test(name)) return { name, kind: "URL entry candidate" };
  }
}

function discoverTarget(node: ts.Node, source: ts.SourceFile, key: string): void {
  const target = importTarget(node);
  if (!target) return;
  const resolved = key === "apps/server/src/features/terminal/host/pty-host-child.ts" && target.name === "./pty-host.cjs"
    ? absolute("apps/server/src/features/terminal/host/pty-host-entry.ts")
    : ts.resolveModuleName(target.name, source.fileName, options, ts.sys).resolvedModule?.resolvedFileName;
  if (resolved) {
    if (firstParty(resolved) && !excluded(relative(resolved))) {
      edges.push({ from: key, to: relative(resolved), kind: target.kind });
      pending.push(resolved);
    }
    return;
  }
  if (target.name.startsWith("@mcode/") || target.name.startsWith(".")) {
    diagnostics.push(`${key}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}: unresolved ${target.kind} ${target.name}`);
  }
}

while (pending.length) {
  const file = pending.pop()!;
  const key = relative(file);
  if (files.has(key) || excluded(key)) continue;
  const source = ts.createSourceFile(file, NodeFS.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  files.set(key, source);
  function discover(node: ts.Node) {
    discoverTarget(node, source, key);
    ts.forEachChild(node, discover);
  }
  discover(source);
}
// A URL naming a child bundle discovers source but does not import it into its parent.
const runtimeDependencies = new Map<string, string[]>();
for (const edge of edges) {
  if (edge.kind === "URL entry candidate") continue;
  const dependencies = runtimeDependencies.get(edge.from) ?? [];
  dependencies.push(edge.to);
  runtimeDependencies.set(edge.from, dependencies);
}
const bundleScript = NodeFS.readFileSync(absolute("scripts/build-server-dev-bundle.mjs"), "utf8");
const entries = [...bundleScript.matchAll(/entryPoints:\s*\[\s*NodePath\.resolve\(serverRoot, "dist-tsc\/([^"]+)\.js"\)/g)]
  .map((match) => `apps/server/src/${match[1]}.ts`);
if (entries.length !== 6) throw new Error("Expected six production bundle entries");
const reachedBy: Record<string, string[]> = Object.fromEntries([...files.keys()].sort().map((file) => [file, []]));
for (const entry of entries) {
  const queue = [entry];
  const visited = new Set<string>();
  while (queue.length) {
    const file = queue.pop()!;
    if (visited.has(file)) continue;
    visited.add(file);
    if (!reachedBy[file]) throw new Error(`Bundle dependency missing from universe: ${file}`);
    reachedBy[file].push(entry);
    queue.push(...runtimeDependencies.get(file) ?? []);
  }
}
function executionContext(file: string): string {
  const reaching = reachedBy[file]!;
  const server = reaching.includes("apps/server/src/index.ts");
  const workers = reaching.filter((entry) => entry !== "apps/server/src/index.ts");
  if (server && workers.length) return "mixed";
  if (workers.length) return "worker or child";
  if (!server) return "serving (unreachable production module, counted)";
  // Only production callers are server-bootstrap.ts:1233,1238, before its IPC/HTTP listeners.
  if (file === "apps/server/src/runtime/process/orphan-cleanup.ts") return "startup";
  return "serving";
}
const program = ts.createProgram([...files.keys()].map(absolute), options);
const checker = program.getTypeChecker();
const parseErrors = program.getSyntacticDiagnostics().filter((d) => d.file && files.has(relative(d.file.fileName)));
if (parseErrors.length) throw new Error(ts.formatDiagnosticsWithColorAndContext(parseErrors, {
  getCanonicalFileName: (f) => f, getCurrentDirectory: () => root, getNewLine: () => "\n",
}));

const helperDefinitions: Record<string, string[]> = {
  "packages/shared/src/logging/index.ts": ["appendLogSync", "getRecentLogs", "getLogPath", "resolveLogDir"],
  "packages/shared/src/diagnostics/recorder.ts": ["flushSync"],
  "packages/shared/src/diagnostics/internal/sink.ts": ["flushSync", "rewriteUnconfirmedSync", "writeQueuedSync", "markFailed", "writeLastMarkersSync", "appendLinesSync", "sizeOfSync", "rotateIfPresentSync"],
  "apps/server/src/runtime/diagnostics/server-diagnostics.ts": ["appendDailyLogSync", "appendJsonlSync", "recordFatalError"],
  "apps/server/src/runtime/persistence/sqlite/bounded-write-batches.ts": ["runBoundedWriteBatchesSync", "runBoundedWriteBatch", "runBoundedWriteBatches"],
  "apps/server/src/features/agents/turns/turn-file-tracker.ts": ["beginTurn", "beginExecutionTurn", "beginTurnFromHandoff", "captureToolUseObservation", "synchronousObservations", "synchronousObservation"],
};
const helperRegistry = Object.entries(helperDefinitions).flatMap(([file, symbols]) => symbols.map((symbol) => ({ file, symbol })));
const helperNames = new Set(Object.values(helperDefinitions).flat());
function registered(declaration: ts.Declaration | undefined): string | undefined {
  if (!declaration) return;
  const file = relative(declaration.getSourceFile().fileName);
  const name = "name" in declaration && declaration.name && ts.isIdentifier(declaration.name) ? declaration.name.text : undefined;
  if (name && helperDefinitions[file]?.includes(name)) return `${file}#${name}`;
}
function moduleName(node: ts.Node): string | undefined {
  let parent: ts.Node | undefined = node;
  while (parent && !ts.isImportDeclaration(parent) && !ts.isImportEqualsDeclaration(parent)) parent = parent.parent;
  if (parent && ts.isImportDeclaration(parent)) return literal(parent.moduleSpecifier);
  if (parent && ts.isImportEqualsDeclaration(parent) && ts.isExternalModuleReference(parent.moduleReference)) return literal(parent.moduleReference.expression);
}
function binding(node: ts.Expression, seen = new Set<ts.Node>()): string | undefined {
  if (seen.has(node)) return;
  seen.add(node);
  const unwrapped = unwrap(node);
  if (unwrapped) return binding(unwrapped, seen);
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
    return memberBinding(node, seen);
  }
  if (ts.isCallExpression(node)) return requireBinding(node);
  if (!ts.isIdentifier(node)) return;
  return identifierBinding(node, seen);
}
function unwrap(node: ts.Expression): ts.Expression | undefined {
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node)) return node.expression;
}
function memberBinding(node: ts.PropertyAccessExpression | ts.ElementAccessExpression, seen: Set<ts.Node>): string | undefined {
  const base = binding(node.expression, seen);
  const member = ts.isPropertyAccessExpression(node) ? node.name.text : literal(node.argumentExpression);
  return base && member ? `${base}.${member}` : undefined;
}
function identifierBinding(node: ts.Identifier, seen: Set<ts.Node>): string | undefined {
  const symbol = checker.getSymbolAtLocation(node);
  const declarations = symbol?.declarations ?? [];
  for (const declaration of declarations) {
    const target = declarationBinding(declaration, seen);
    if (target) return target;
  }
  if (["Bun", "process", "Atomics"].includes(node.text) && !declarations.some((d) => firstParty(d.getSourceFile().fileName))) return node.text === "Bun" ? "bun" : node.text;
}
function requireBinding(node: ts.CallExpression): string | undefined {
  if (!ts.isIdentifier(node.expression) || node.expression.text !== "require") return;
  const symbol = checker.getSymbolAtLocation(node.expression);
  if (symbol?.declarations?.some((declaration) => firstParty(declaration.getSourceFile().fileName))) return;
  return literal(node.arguments[0])?.replace(/^node:/, "");
}
function declarationBinding(declaration: ts.Declaration, seen: Set<ts.Node>): string | undefined {
  if (ts.isNamespaceImport(declaration) || ts.isImportClause(declaration) || ts.isImportEqualsDeclaration(declaration)) return moduleName(declaration)?.replace(/^node:/, "");
  if (ts.isImportSpecifier(declaration)) return importedBinding(declaration);
  if (ts.isVariableDeclaration(declaration) && declaration.initializer) return binding(declaration.initializer, seen);
  if (ts.isBindingElement(declaration)) return destructuredBinding(declaration, seen);
}
function importedBinding(declaration: ts.ImportSpecifier): string | undefined {
  const module = moduleName(declaration)?.replace(/^node:/, "");
  if (!module) return;
  const name = declaration.propertyName?.text ?? declaration.name.text;
  return name === "default" ? module : `${module}.${name}`;
}
function destructuredBinding(declaration: ts.BindingElement, seen: Set<ts.Node>): string | undefined {
  const container = declaration.parent.parent;
  if (!ts.isVariableDeclaration(container) || !container.initializer) return;
  const base = binding(container.initializer, seen);
  const member = declaration.propertyName ?? declaration.name;
  if (base && (ts.isIdentifier(member) || ts.isStringLiteral(member))) return `${base}.${member.text}`;
}
type Family = "filesystem" | "process" | "helpers" | "sqliteImports";
type Occurrence = { file: string; line: number; column: number; family: Family; operation: string; owner: string; context: string; typeOnly?: boolean };
const occurrences: Occurrence[] = [];
const counts: Record<string, Record<Family, Record<string, number>>> = {};
function owner(node: ts.Node): string {
  let current: ts.Node | undefined = node.parent;
  while (current) {
    if ((ts.isFunctionDeclaration(current) || ts.isMethodDeclaration(current)) && current.name) return current.name.getText();
    current = current.parent;
  }
  return "module/callback";
}
function sqlite(name: string) { return /^(?:bun:sqlite|node:sqlite|better-sqlite3|sqlite3|drizzle-orm\/(?:bun-sqlite|sqlite-core|better-sqlite3|sqlite-proxy))$/.test(name); }
for (const file of [...files.keys()].sort()) {
  const source = program.getSourceFile(absolute(file));
  if (!source) throw new Error(`Missing parsed source ${file}`);
  counts[file] = { filesystem: {}, process: {}, helpers: {}, sqliteImports: {} };
  function add(node: ts.Node, family: Family, operation: string, typeOnly?: boolean) {
    const position = source!.getLineAndCharacterOfPosition(node.getStart(source));
    const bucket = counts[file]![family];
    bucket[operation] = (bucket[operation] ?? 0) + 1;
    occurrences.push({ file, line: position.line + 1, column: position.character + 1, family, operation, owner: owner(node), context: executionContext(file), ...(typeOnly === undefined ? {} : { typeOnly }) });
  }
  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const name = literal(node.moduleSpecifier);
      if (name && sqlite(name)) {
        const typeOnly = typeOnlyDeclaration(node);
        add(node, "sqliteImports", `${name}:${typeOnly ? "type-only" : "value"}`, typeOnly);
      }
    }
    if (ts.isCallExpression(node)) {
      visitCall(node);
    }
    ts.forEachChild(node, visit);
  }
  function visitCall(node: ts.CallExpression): void {
    const target = binding(node.expression);
    if (target && /^fs\.[a-zA-Z]+Sync(?:\.native)?$/.test(target)) add(node, "filesystem", target);
    if (target && (/^child_process\.(?:execSync|execFileSync|spawnSync)$/.test(target)
      || /^(?:bun\.(?:spawnSync|sleepSync)|process\.(?:kill|chdir)|Atomics\.wait)$/.test(target))) add(node, "process", target);
    const helper = helperTarget(node);
    if (helper) add(node, "helpers", helper);
    if (moduleCall(node)) {
      const name = literal(node.arguments[0]);
      if (name && sqlite(name)) add(node, "sqliteImports", `${name}:value`, false);
    }
  }
  visit(source);
}
function calleeName(node: ts.Expression): string | undefined {
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node)) return literal(node.argumentExpression);
}
function helperTarget(node: ts.CallExpression): string | undefined {
  const name = calleeName(node.expression);
  if (name && helperNames.has(name)) {
    const target = registered(checker.getResolvedSignature(node)?.declaration);
    if (target) return target;
  }
  if (!ts.isIdentifier(node.expression)) return;
  let symbol = checker.getSymbolAtLocation(node.expression);
  if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  return symbol?.declarations?.map(registered).find(Boolean);
}
const totals = { filesystem: 0, process: 0, helpers: 0, sqliteImports: 0 };
for (const row of occurrences) totals[row.family]++;
const result = {
  compilerVersion: ts.version,
  method: "TypeScript AST invocation/declaration inventory; compiler symbols and local initializer bindings; no application execution; no execution exemptions subtracted",
  sourceUniverse: [...files.keys()].sort(),
  entries, reachedBy,
  edges: edges.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
  helperRegistry,
  counts, occurrences, totals,
  inspectionDiagnostics: [...new Set(diagnostics)].sort(),
};
if (process.argv.includes("--json")) console.log(JSON.stringify(result, null, 2));
else {
  console.log("File | Family | Operation | Count");
  for (const [file, families] of Object.entries(counts)) {
    for (const [family, operations] of Object.entries(families)) {
      for (const [operation, count] of Object.entries(operations)) console.log(`${file} | ${family} | ${operation} | ${count}`);
    }
  }
  for (const [family, total] of Object.entries(totals)) console.log(`TOTAL ${family}: ${total}`);
  console.log(`TOTAL scanned files: ${files.size}`);
  console.log(`TOTAL unresolved discovery diagnostics: ${result.inspectionDiagnostics.length}`);
}
