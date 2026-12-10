import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

function onlyTypeSpecifiers(elements) {
  return elements.length > 0 && elements.every((element) => element.isTypeOnly);
}

function isValueImport(ts, clause) {
  if (!clause) return true;
  if (clause.isTypeOnly) return false;
  if (clause.name || !clause.namedBindings) return true;
  return !ts.isNamedImports(clause.namedBindings) || !onlyTypeSpecifiers(clause.namedBindings.elements);
}

function isValueExport(ts, node) {
  if (node.isTypeOnly) return false;
  return !node.exportClause || !ts.isNamedExports(node.exportClause) || !onlyTypeSpecifiers(node.exportClause.elements);
}

function isModuleCall(ts, node) {
  return ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
    || (ts.isIdentifier(node.expression) && node.expression.text === "require"));
}

function runtimeSpecifier(ts, node) {
  if (ts.isImportDeclaration(node) && isValueImport(ts, node.importClause)) return node.moduleSpecifier;
  if (ts.isExportDeclaration(node) && isValueExport(ts, node)) return node.moduleSpecifier;
  if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)) {
    return node.moduleReference.expression;
  }
  if (isModuleCall(ts, node)) return node.arguments[0];
  return undefined;
}

function runtimeSpecifiers(ts, source) {
  const edges = [];
  const visit = (node) => {
    const edge = runtimeSpecifier(ts, node);
    if (edge && ts.isStringLiteral(edge)) edges.push(edge);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return edges;
}

function matchesPathAlias(specifier, pattern) {
  const star = pattern.indexOf("*");
  if (star === -1) return specifier === pattern;
  return specifier.startsWith(pattern.slice(0, star)) && specifier.endsWith(pattern.slice(star + 1));
}

function isFirstPartySpecifier(specifier, options) {
  return specifier.startsWith(".") || specifier.startsWith("@mcode/")
    || Object.keys(options.paths ?? {}).some((pattern) => matchesPathAlias(specifier, pattern));
}

function isInside(directory, file) {
  const relative = NodePath.relative(directory, file);
  return relative === "" || (!relative.startsWith(".." + NodePath.sep) && relative !== ".." && !NodePath.isAbsolute(relative));
}

function isFrontend(file) {
  return /^(apps\/web|apps\/desktop)(\/|$)/.test(file);
}

function readConfig(ts, configPath, diagnostics) {
  return ts.getParsedCommandLineOfConfigFile(configPath, {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
  });
}

function packageOutputs(ts, directory) {
  const outputs = [];
  for (const name of ["tsconfig.json", "tsconfig.build.json"]) {
    const configPath = NodePath.join(directory, name);
    if (!NodeFS.existsSync(configPath)) continue;
    const config = readConfig(ts, configPath, []);
    if (config?.options.outDir) outputs.push(config.options.outDir);
    if (config?.options.declarationDir) outputs.push(config.options.declarationDir);
  }
  return outputs;
}

function outputDirectories(context, file) {
  let directory = NodePath.dirname(file);
  while (isInside(context.root, directory)) {
    if (context.outputCache.has(directory)) return context.outputCache.get(directory);
    if (NodeFS.existsSync(NodePath.join(directory, "package.json"))) {
      const outputs = packageOutputs(context.ts, directory);
      context.outputCache.set(directory, outputs);
      return outputs;
    }
    if (directory === context.root) break;
    directory = NodePath.dirname(directory);
  }
  return [];
}

function isSourceFile(context, absoluteFile, file) {
  if (!isInside(context.root, absoluteFile) || !/\.[cm]?[jt]sx?$/.test(file) || /\.d\.[cm]?ts$/.test(file)) return false;
  // Build roots can include colocated tests, which also import excluded test fixtures.
  if (/\.(test|spec|bench)\.[cm]?[jt]sx?$/.test(file) || file.split("/").some((part) => ["__tests__", "__fixtures__"].includes(part))) return false;
  if (isFrontend(file) || file.split("/").some((part) => ["node_modules", "dist", "dist-tsc"].includes(part))) return false;
  return !outputDirectories(context, absoluteFile).some((output) => isInside(output, absoluteFile));
}

function diagnostic(context, file, message, location = {}) {
  context.diagnostics.push({ category: "inspection", file, ...location, message });
}

function readSource(context, absoluteFile, file) {
  let text;
  try {
    text = NodeFS.readFileSync(absoluteFile, "utf8");
  } catch (error) {
    diagnostic(context, file, "Cannot read source: " + error.message);
    return undefined;
  }
  const source = context.ts.createSourceFile(absoluteFile, text, context.ts.ScriptTarget.Latest, true);
  for (const error of source.parseDiagnostics) {
    diagnostic(context, file, "Cannot parse source: " + context.ts.flattenDiagnosticMessageText(error.messageText, "\n"));
  }
  return source;
}

function followEdge(context, source, file, edge) {
  const { ts, options, root } = context;
  const specifier = edge.text;
  const position = source.getLineAndCharacterOfPosition(edge.getStart(source));
  const location = { line: position.line + 1, column: position.character + 1 };
  const resolved = ts.resolveModuleName(specifier, source.fileName, options, ts.sys).resolvedModule;
  if (!resolved) {
    if (isFirstPartySpecifier(specifier, options)) diagnostic(context, file, "Unresolved first-party import: " + specifier, location);
    return;
  }
  // Workspace links may resolve through node_modules; identity belongs to the package source.
  const target = ts.sys.realpath(resolved.resolvedFileName);
  const targetFile = relativeFile(root, target);
  context.graph.get(file).push({ target: targetFile, ...location });
  if (isFrontend(targetFile)) {
    diagnostic(context, file, "Server runtime import reaches frontend or Electron source: " + specifier + " (" + targetFile + ")", location);
    return;
  }
  context.pending.push(target);
}

function discoverFile(context, absoluteFile) {
  if (context.visited.has(absoluteFile)) return;
  context.visited.add(absoluteFile);
  const file = relativeFile(context.root, absoluteFile);
  if (!isSourceFile(context, absoluteFile, file)) return;
  const identity = context.windowsRoot ? file.toLowerCase() : file;
  if (context.identities.has(identity)) {
    diagnostic(context, file, "Duplicate source identity: " + file + " conflicts with " + context.identities.get(identity));
    return;
  }
  context.identities.set(identity, file);
  context.files.push(absoluteFile);
  context.graph.set(file, []);
  const source = readSource(context, absoluteFile, file);
  if (!source) return;
  context.sources.set(absoluteFile, source);
  if (source.parseDiagnostics.length > 0) return;
  for (const edge of runtimeSpecifiers(context.ts, source)) followEdge(context, source, file, edge);
}

function productionConfig(ts, root) {
  const configPath = NodePath.join(root, "apps/server/tsconfig.build.json");
  const configErrors = [];
  const config = readConfig(ts, configPath, configErrors);
  configErrors.push(...(config?.errors ?? []));
  const diagnostics = configErrors.map((error) => ({
    category: "inspection",
    file: "apps/server/tsconfig.build.json",
    message: ts.flattenDiagnosticMessageText(error.messageText, "\n"),
  }));
  // TypeScript deduplicates explicit file names case-insensitively on Windows.
  // Preserve their spelling so duplicate identities remain a discovery error.
  const pending = [
    ...(config?.fileNames ?? []),
    ...(config?.raw.files ?? []).map((file) => NodePath.resolve(NodePath.dirname(configPath), file)),
  ];
  return { diagnostics, pending, options: config?.options ?? {} };
}

/** Discover production server roots and transitively reachable first-party runtime sources. */
export function discoverSources(ts, root) {
  const { diagnostics, pending, options } = productionConfig(ts, root);
  const context = {
    ts, root, diagnostics, pending, options,
    files: [], sources: new Map(), graph: new Map(), identities: new Map(), outputCache: new Map(), visited: new Set(),
    windowsRoot: process.platform === "win32" || /^[A-Za-z]:[\\/]/.test(root),
  };
  for (let index = 0; index < pending.length; index += 1) discoverFile(context, NodePath.resolve(pending[index]));
  context.files.sort((left, right) => relativeFile(root, left).localeCompare(relativeFile(root, right), "en"));
  if (context.files.length === 0) diagnostics.push({ category: "inspection", message: "Source discovery is empty" });
  return { files: context.files, sources: context.sources, graph: context.graph, options: context.options, diagnostics };
}

/** Normalize source identities to repository-relative forward-slash paths. */
export function relativeFile(root, file) {
  return NodePath.relative(root, file).split(NodePath.sep).join("/");
}

/** Build one checker over discovered sources, without loading libraries or dependency declarations. */
export function createInspectionProgram(ts, discovery) {
  const options = { ...discovery.options, noLib: true, types: [] };
  const sources = new Map([...discovery.sources].map(([file, source]) => [NodePath.resolve(file), source]));
  const host = ts.createCompilerHost(options);
  host.getSourceFile = (file) => sources.get(NodePath.resolve(file));
  host.resolveModuleNames = (specifiers, containingFile) => specifiers.map((specifier) => {
    if (!isFirstPartySpecifier(specifier, options)) return undefined;
    const resolved = ts.resolveModuleName(specifier, containingFile, options, ts.sys).resolvedModule;
    if (!resolved) return undefined;
    const target = ts.sys.realpath(resolved.resolvedFileName);
    if (!sources.has(NodePath.resolve(target))) return undefined;
    return { ...resolved, resolvedFileName: target, isExternalLibraryImport: false };
  });
  return ts.createProgram(discovery.files, options, host);
}
