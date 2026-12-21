#!/usr/bin/env node
/** Check acquisition ownership through supported scopes and directly traceable callers. */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";
import * as NodeURL from "node:url";

const require = NodeModule.createRequire(new URL("../../packages/oxlint-plugin/package.json", import.meta.url));
const ts = require("typescript");
const AREAS = ["apps/server", "packages/providers", "packages/shared", "packages/agent-model", "packages/browser-conformance", "apps/desktop/src", "apps/web"];
const KINDS = ["process", "worker", "socket", "watcher", "timer", "abort", "tsyringe", "run"];
const ALLOWLIST = "scripts/agent/effect-coverage-allowlist.json";
// These reviewed tooling directories constrain policy patterns independently of the exemptions they grant.
const TEST_HELPER_DIRECTORIES = [
  "apps/server/scripts/",
  "apps/server/src/features/projects/testing/", "apps/server/src/features/projects/environment/testing/",
  "apps/server/src/features/terminal/testing/", "apps/server/src/features/thread-control/testing/",
  "apps/server/src/runtime/persistence/sqlite/testing/", "packages/providers/src/conformance/fixtures/",
  // A single reviewed helper file; the prefix match covers exactly this path.
  "packages/shared/src/effect/testing.ts",
];
const TEST_HELPER_FILES = new Set([
  "apps/server/src/features/projects/composition/project-composition-test-support.ts",
  "apps/server/src/features/projects/composition/project-root-test-support.ts",
  "apps/server/src/features/thread-control/composition/thread-control-composition-test-support.ts",
]);
const REASONS = new Set([
  "wire schemas and plain data",
  "pure functions",
  "test-only tooling",
  "the React rendering layer, including paint and animation timing",
  "a preload with no effect beyond its page",
]);
const TIMERS = new Set(["setTimeout", "setInterval", "setImmediate"]);
const RUNNERS = new Set(["runPromise", "runPromiseExit", "runSync", "runSyncExit", "runFork", "runCallback"]);
const GLOBALS = new Set(["globalThis", "global", "window", "self", "Bun", "Worker", "SharedWorker", "WebSocket", "AbortController", "clearTimeout", "clearInterval", "clearImmediate", ...TIMERS]);
const CALL_KINDS = new Map();
const CONSTRUCTOR_KINDS = new Map();
const EFFECT_CALLBACKS = new Set(["sync", "suspend", "gen", "map", "flatMap", "tap", "try", "tryPromise", "promise", "scopedWith", "callback", "addFinalizer"]
  .map((name) => `effect.Effect.${name}`));
const RELEASE_FORMS = new Map([["effect.Effect.acquireRelease", 2], ["effect.Effect.acquireUseRelease", 3],
  ["effect.Effect.addFinalizer", 1], ["effect.Scope.addFinalizer", 2]]);
// Ticket #2854 exclusions are operations, not plain-code allowlist entries. Neither permits ordinary commands.
// Feature finalizer registration and per-window Scope.close are ordinary boundaries, not ManagedRuntime setup.
const RUNTIME_SETUP = [
  // The web singleton constructs its runtime and extracts these layer services in initTransport.
  { path: "apps/web/src/transport/index.ts", symbol: "initTransport", services: new Set(["WsTransportService", "DesktopPower", "PreviewNoteSnapshots", "ThreadSubscriptions", "ConversationHydration", "PlanDraftSessions", "DraftSubmissions", "PullRequestSavedCopySync", "ShikiWorkers", "MaterialIcons", "TerminalClients", "BrowserAutomationHosts"]) },
  // Standalone transport construction extracts its facade once; subsequent work uses its boundary runner.
  { path: "apps/web/src/transport/ws-transport.ts", symbol: "createWsTransport", services: new Set(["WsTransportService"]) },
];

function registerMembers(kind, owners, methods) {
  for (const owner of owners) {
    for (const method of methods) CALL_KINDS.set(`${owner}.${method}`, kind);
  }
}

// Synchronous process calls return only after completion, so no live process remains to release.
registerMembers("process", ["child_process", "Bun", "electron.utilityProcess", "cluster"], ["spawn", "exec", "execFile", "fork"]);
registerMembers("socket", ["net", "http", "https", "http2", "tls", "dgram"], ["createServer", "createSecureServer", "createConnection", "connect", "createSocket", "request", "get"]);
registerMembers("socket", ["Bun"], ["serve", "connect", "listen", "udpSocket"]);
registerMembers("watcher", ["fs", "fs/promises", "chokidar"], ["watch", "watchFile"]);
registerMembers("timer", ["timers", "timers/promises"], TIMERS);
registerMembers("timer", ["Bun"], ["sleep", "sleepSync"]);
registerMembers("timer", ["timers/promises.scheduler"], ["wait"]);
registerMembers("run", ["effect.Effect", "effect.ManagedRuntime", "effect.Runtime", "managed-runtime"], RUNNERS);
for (const timer of TIMERS) CALL_KINDS.set(timer, "timer");
for (const worker of ["Worker", "SharedWorker", "worker_threads.Worker"]) CONSTRUCTOR_KINDS.set(worker, "worker");
for (const socket of ["WebSocket", "ws", "ws.WebSocket", "ws.WebSocketServer", "ws.Server", "net.Socket", "net.Server", "http.Server", "https.Server", "tls.TLSSocket", "tls.Server"]) CONSTRUCTOR_KINDS.set(socket, "socket");
for (const watcher of ["fs.FSWatcher", "chokidar.FSWatcher"]) CONSTRUCTOR_KINDS.set(watcher, "watcher");
CONSTRUCTOR_KINDS.set("AbortController", "abort");

function filesInScope(root) {
  const areas = AREAS.filter((area) => NodeFS.existsSync(NodePath.join(root, area)));
  if (areas.length === 0) return [];
  // Match the research universe exactly, including tests and shipped preload/worker sources.
  const result = NodeChildProcess.spawnSync("rg", ["--files", ...areas, "-g", "*.ts", "-g", "*.tsx", "-g", "*.js", "-g", "*.mjs", "-g", "*.cjs"], {
    cwd: root, encoding: "utf8", windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && result.status !== 1) throw new Error(result.stderr.trim());
  return result.stdout.split(/\r?\n/).filter(Boolean).map((path) => path.replaceAll("\\", "/")).sort();
}

function moduleValue(name) {
  const module = name.replace(/^node:/, "");
  if (module === "effect/Effect") return "effect.Effect";
  if (module === "effect/ManagedRuntime") return "effect.ManagedRuntime";
  if (module === "effect/Runtime") return "effect.Runtime";
  if (module === "effect/Layer") return "effect.Layer";
  if (module === "effect/Scope") return "effect.Scope";
  return module;
}

function memberName(node) {
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) return node.text;
  return undefined;
}

function memberValue(owner, member) {
  return ["globalThis", "global", "window", "self"].includes(owner) ? member : `${owner}.${member}`;
}

function acquisitionKind(value, construct) {
  return (construct ? CONSTRUCTOR_KINDS : CALL_KINDS).get(value);
}

function ownerName(node) {
  if ([ts.SyntaxKind.FunctionDeclaration, ts.SyntaxKind.MethodDeclaration, ts.SyntaxKind.ClassDeclaration,
    ts.SyntaxKind.GetAccessor, ts.SyntaxKind.SetAccessor].includes(node.kind)) return node.name?.getText();
  if (ts.isConstructorDeclaration(node)) return "constructor";
  if ([ts.SyntaxKind.ArrowFunction, ts.SyntaxKind.FunctionExpression].includes(node.kind)
    && ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)) return node.parent.name.text;
  return undefined;
}

function enclosingSymbol(node) {
  const names = [];
  let variable;
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) variable ??= parent.name.text;
    const name = ownerName(parent);
    if (name) names.unshift(name);
  }
  return names.join(".") || variable || "<module>";
}

function functionBody(node) {
  return ts.isFunctionLike(node) && node.body;
}

function someNode(node, predicate) {
  if (predicate(node)) return true;
  return ts.forEachChild(node, (child) => someNode(child, predicate)) === true;
}

function returnedValues(fn) {
  if (!ts.isBlock(fn.body)) return [fn.body];
  const values = [];
  function visit(node) {
    if (node !== fn.body && functionBody(node)) return;
    if (ts.isReturnStatement(node) && node.expression) values.push(node.expression);
    ts.forEachChild(node, visit);
  }
  visit(fn.body);
  return values;
}

function detachedOptions(acquisition) {
  const options = acquisition.arguments[2] ?? acquisition.arguments[1];
  if (!options || !ts.isObjectLiteralExpression(options)) return false;
  if (options.properties.some(ts.isSpreadAssignment)) return false;
  const detached = options.properties.filter((property) => memberName(property.name) === "detached");
  return detached.length === 1 && ts.isPropertyAssignment(detached[0])
    && detached[0].initializer.kind === ts.SyntaxKind.TrueKeyword;
}

function unrefReceiver(node) {
  if (!node || !ts.isCallExpression(node) || node.questionDotToken || node.arguments.length !== 0) return undefined;
  const member = node.expression;
  if (member.questionDotToken) return undefined;
  if (ts.isPropertyAccessExpression(member) && member.name.text === "unref") return member.expression;
  if (ts.isElementAccessExpression(member) && memberName(member.argumentExpression) === "unref") return member.expression;
  return undefined;
}

function directFunctionStatement(node) {
  const block = node.parent;
  return ts.isBlock(block) && functionBody(block.parent) === block;
}

function referenceSymbol(checker, node) {
  return ts.isShorthandPropertyAssignment(node.parent)
    ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
}

function localChildHandoff(acquisition, checker) {
  const binding = acquisition.parent;
  if (!ts.isVariableDeclaration(binding) || !ts.isIdentifier(binding.name)) return false;
  const statement = binding.parent.parent;
  if (!ts.isVariableStatement(statement) || !directFunctionStatement(statement)) return false;
  const block = statement.parent;
  const next = block.statements[block.statements.indexOf(statement) + 1];
  const receiver = next && ts.isExpressionStatement(next) ? unrefReceiver(next.expression) : undefined;
  if (!receiver) return false;
  const symbol = checker.getSymbolAtLocation(binding.name);
  if (!symbol || checker.getSymbolAtLocation(receiver) !== symbol) return false;
  // A retained alias or closure is still app ownership, even after unref().
  return !someNode(block, (node) => ts.isIdentifier(node) && node !== binding.name && node !== receiver
    && referenceSymbol(checker, node) === symbol);
}

function detachedHandoff(acquisition, checker) {
  if (!ts.isCallExpression(acquisition) || !detachedOptions(acquisition)) return false;
  const unref = acquisition.parent.parent;
  if (unrefReceiver(unref) === acquisition && ts.isExpressionStatement(unref.parent)
    && directFunctionStatement(unref.parent)) return true;
  return localChildHandoff(acquisition, checker);
}

function ownershipAnalysis(program, resolve) {
  const checker = program.getTypeChecker();
  const references = new Map();

  function operation(call) {
    const value = resolve(call.expression);
    if (value) return value;
    return ts.isCallExpression(call.expression) ? resolve(call.expression.expression) : undefined;
  }

  function callbackCall(node) {
    const property = node.parent;
    const argument = ts.isPropertyAssignment(property) && memberName(property.name) === "try"
      && ts.isObjectLiteralExpression(property.parent) ? property.parent : node;
    const parent = argument.parent;
    return ts.isCallExpression(parent) && parent.arguments.includes(argument) ? parent : undefined;
  }

  function effectCallback(node) {
    const call = callbackCall(node);
    if (!call) return false;
    const name = operation(call);
    if (name === "effect.Effect.gen") return call.arguments.at(-1) === node;
    if (EFFECT_CALLBACKS.has(name)) return call.arguments[0] === node
      || (["effect.Effect.try", "effect.Effect.tryPromise"].includes(name) && ts.isPropertyAssignment(node.parent));
    return RELEASE_FORMS.has(name) && call.arguments.slice(1).includes(node);
  }

  function releaseForm(node) {
    if (!ts.isCallExpression(node)) return false;
    const minimum = RELEASE_FORMS.get(operation(node));
    return minimum !== undefined && node.arguments.length >= minimum;
  }

  function promiseExecutor(fn) {
    const call = fn.parent;
    return ts.isNewExpression(call) && call.arguments?.[0] === fn && ts.isIdentifier(call.expression)
      && call.expression.text === "Promise" && !checker.getSymbolAtLocation(call.expression);
  }

  function acquisitionSymbol(acquisition) {
    const parent = acquisition.parent;
    const binding = ts.isVariableDeclaration(parent) ? parent.name
      : ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken ? parent.left : undefined;
    return binding && ts.isIdentifier(binding) ? checker.getSymbolAtLocation(binding) : undefined;
  }

  function registeredRelease(node, symbol) {
    if (ts.isCallExpression(node) && ["effect.Effect.addFinalizer", "effect.Scope.addFinalizer"].includes(operation(node))
      && releaseForm(node) && someNode(node, (child) => ts.isIdentifier(child) && checker.getSymbolAtLocation(child) === symbol)) return true;
    if (functionBody(node) && !effectCallback(node)) return false;
    return ts.forEachChild(node, (child) => registeredRelease(child, symbol)) === true;
  }

  function callbackCleanup(fn) {
    return returnedValues(fn).some((value) => ts.isCallExpression(value) && operation(value)?.startsWith("effect.Effect."));
  }

  function paintTimer(fn, acquisition) {
    const call = callbackCall(fn);
    if (!call || !["react.useEffect", "react.useLayoutEffect"].includes(operation(call))) return false;
    const variable = acquisition.parent;
    if (!ts.isVariableDeclaration(variable) || !ts.isIdentifier(variable.name)) return false;
    const clear = new Map([["setTimeout", "clearTimeout"], ["setInterval", "clearInterval"], ["setImmediate", "clearImmediate"]]).get(resolve(acquisition.expression));
    return clear !== undefined && returnedValues(fn).some((cleanup) => functionBody(cleanup) && someNode(cleanup.body, (node) => ts.isCallExpression(node)
      && resolve(node.expression) === clear && node.arguments[0]?.getText() === variable.name.text));
  }

  function declarationTarget(declaration, seen) {
    if (functionBody(declaration)) return declaration;
    if (ts.isClassDeclaration(declaration)) return declaration.members.find(ts.isConstructorDeclaration);
    if (ts.isVariableDeclaration(declaration)) return target(declaration.initializer, seen);
    return undefined;
  }

  function target(node, seen = new Set()) {
    if (!node || seen.has(node)) return undefined;
    seen.add(node);
    if (ts.isParenthesizedExpression(node)) return target(node.expression, seen);
    let symbol = ts.isShorthandPropertyAssignment(node.parent)
      ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
    if (symbol?.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    const declarations = symbol?.declarations ?? [node];
    return declarations.map((declaration) => declarationTarget(declaration, seen)).find(Boolean);
  }

  function referenceNode(node) {
    const parent = node.parent;
    // TypeScript attaches a computed member's symbol to its literal selector.
    if (ts.isStringLiteralLike(node) && ts.isElementAccessExpression(parent)) return true;
    if (!ts.isIdentifier(node) && !ts.isPropertyAccessExpression(node)) return false;
    if ((parent.name === node && !ts.isShorthandPropertyAssignment(parent)) || ts.isTypeNode(parent)) return false;
    return ![ts.SyntaxKind.ImportSpecifier, ts.SyntaxKind.ExportSpecifier, ts.SyntaxKind.ImportClause,
      ts.SyntaxKind.NamespaceImport].includes(parent.kind);
  }

  function collect(node) {
    if (referenceNode(node)) {
      const fn = target(node);
      if (fn) {
        if (!references.has(fn)) references.set(fn, []);
        references.get(fn).push(node);
      }
    }
    ts.forEachChild(node, collect);
  }
  for (const source of program.getSourceFiles()) {
    const file = NodePath.relative(program.getCurrentDirectory(), source.fileName).replaceAll("\\", "/");
    if (!testConvention(file)) collect(source);
  }

  function referenceStatus(reference, acquisition, seen, deferred) {
    if (ts.isElementAccessExpression(reference.parent)) reference = reference.parent;
    const parent = reference.parent;
    if ((ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.expression === reference) return context(parent, acquisition, seen, deferred);
    if (effectCallback(reference)) return context(parent, acquisition, seen, true);
    if (factoryOwner(reference)) return "owned";
    return "unresolved";
  }

  function callsMember(node, symbol, member) {
    return someNode(node, (child) => ts.isCallExpression(child) && ts.isPropertyAccessExpression(child.expression)
      && checker.getSymbolAtLocation(child.expression.expression) === symbol
      && (member === undefined || child.expression.name.text === member));
  }

  function releasedResult(node, member) {
    const fn = node.parent;
    if (!functionBody(fn) || !returnedValues(fn).includes(node)) return false;
    const effect = callbackCall(fn);
    if (!effect || operation(effect) !== "effect.Effect.sync") return false;
    const owner = effect.parent;
    if (!releaseForm(owner) || owner.arguments[0] !== effect
      || !["effect.Effect.acquireRelease", "effect.Effect.acquireUseRelease"].includes(operation(owner))) return false;
    return matchingRelease(owner, member);
  }

  function matchingRelease(owner, member) {
    const release = target(owner.arguments.at(-1));
    const parameter = release?.parameters[0]?.name;
    return parameter && ts.isIdentifier(parameter)
      && callsMember(release.body, checker.getSymbolAtLocation(parameter), member);
  }

  function factoryOwner(node) {
    // A factory relies on its receiver's release contract; escaped named references still fail callerStatus.
    let argument = node;
    while (ts.isPropertyAssignment(argument.parent) || ts.isShorthandPropertyAssignment(argument.parent)
      || ts.isObjectLiteralExpression(argument.parent)) argument = argument.parent;
    const call = argument.parent;
    return (ts.isCallExpression(call) || ts.isNewExpression(call)) && call.arguments?.includes(argument)
      && releasedResult(call);
  }

  function releasedFacade(fn, symbol, releaseMember) {
    const callers = references.get(fn) ?? [];
    if (callers.length === 0) return false;
    return returnedValues(fn).some((value) => ts.isObjectLiteralExpression(value) && value.properties.some((property) => {
      const method = target(ts.isPropertyAssignment(property) ? property.initializer : property.name);
      if (!method || !callsMember(method.body, symbol, releaseMember)) return false;
      return callers.every((reference) => ts.isCallExpression(reference.parent)
        && reference.parent.expression === reference && releasedResult(reference.parent, memberName(property.name)));
    }));
  }

  function facadeOwner(acquisition, kind) {
    const releaseMember = new Map([["socket", "close"], ["worker", "terminate"]]).get(kind);
    const symbol = acquisitionSymbol(acquisition);
    if (!symbol || !releaseMember) return false;
    for (let parent = acquisition.parent; parent; parent = parent.parent) {
      if (functionBody(parent) && releasedFacade(parent, symbol, releaseMember)) return true;
    }
    return false;
  }

  function callerStatus(fn, acquisition, seen, deferred) {
    if (seen.has(fn)) return "unresolved";
    const next = new Set(seen).add(fn);
    const callers = references.get(fn) ?? [];
    if (callers.length === 0) return "unresolved";
    const states = callers.map((reference) => referenceStatus(reference, acquisition, next, deferred));
    if (states.includes("unlisted")) return "unlisted";
    return states.every((state) => state === "owned") ? "owned" : "unresolved";
  }

  function functionContext(fn, acquisition) {
    const call = callbackCall(fn);
    if (call && operation(call) === "effect.Effect.callback" && callbackCleanup(fn)) return "owned";
    if (paintTimer(fn, acquisition)) return "owned";
    if (factoryOwner(fn)) return "owned";
    const symbol = acquisitionSymbol(acquisition);
    if (symbol && effectCallback(fn) && registeredRelease(fn.body, symbol)) return "owned";
    return undefined;
  }

  function context(node, acquisition, seen = new Set(), deferred = false) {
    for (let parent = node; parent; parent = parent.parent) {
      if (deferred && releaseForm(parent)) return "owned";
      if (!functionBody(parent)) continue;
      const owned = functionContext(parent, acquisition);
      if (owned) return owned;
      if (effectCallback(parent)) deferred = true;
      else if (promiseExecutor(parent)) continue;
      else return callerStatus(parent, acquisition, seen, deferred);
    }
    return "unlisted";
  }

  function runtimeSetup(node, hit) {
    if (hit.path === "packages/shared/src/effect/boundary.ts") return true;
    const entry = RUNTIME_SETUP.find((item) => item.path === hit.path && item.symbol === hit.symbol);
    if (!entry || !ts.isPropertyAccessExpression(node.expression)) return false;
    return resolve(node.expression.expression) === "managed-runtime" && node.expression.name.text === "runSync"
      && node.arguments.length === 1 && entry.services.has(node.arguments[0].getText());
  }

  return (node, hit) => {
    if (hit.kind === "run") return runtimeSetup(node, hit) ? "excluded" : "unlisted";
    if (hit.kind === "tsyringe") return "unlisted";
    if (facadeOwner(node, hit.kind)) return "owned";
    return context(node, node);
  };
}

function scanProgram(root, files) {
  const options = { allowJs: true, noLib: true, types: [], target: ts.ScriptTarget.Latest, jsx: ts.JsxEmit.Preserve,
    module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, baseUrl: root, paths: { "@/*": ["apps/web/src/*"] } };
  const roots = files.map((file) => NodePath.resolve(root, file));
  const universe = new Set(roots);
  const cache = ts.createModuleResolutionCache(root, (file) => file, options);
  const host = ts.createCompilerHost(options);
  host.getCurrentDirectory = () => root;
  // Resolve real module symbols, but never infer ownership from callers outside the scanned universe.
  host.resolveModuleNames = (names, containingFile) => names.map((name) => {
    const module = ts.resolveModuleName(name, containingFile, options, ts.sys, cache).resolvedModule;
    return module && universe.has(NodePath.resolve(module.resolvedFileName)) ? module : undefined;
  });
  return { program: ts.createProgram(roots, options, host), options, cache };
}

function scan(root, files) {
  const { program, options, cache } = scanProgram(root, files);
  const checker = program.getTypeChecker();

  function importedValue(declaration) {
    switch (declaration.kind) {
      case ts.SyntaxKind.ImportSpecifier: {
        const clause = declaration.parent.parent;
        if (declaration.isTypeOnly || clause.isTypeOnly) return undefined;
        return `${moduleValue(clause.parent.moduleSpecifier.text)}.${(declaration.propertyName ?? declaration.name).text}`;
      }
      case ts.SyntaxKind.NamespaceImport:
        return declaration.parent.isTypeOnly ? undefined : moduleValue(declaration.parent.parent.moduleSpecifier.text);
      case ts.SyntaxKind.ImportClause:
        return declaration.isTypeOnly ? undefined : moduleValue(declaration.parent.moduleSpecifier.text);
      case ts.SyntaxKind.ImportEqualsDeclaration:
        return importEqualsValue(declaration);
      default:
        return undefined;
    }
  }

  function importEqualsValue(node) {
    if (node.isTypeOnly || !ts.isExternalModuleReference(node.moduleReference)) return undefined;
    return node.moduleReference.expression ? moduleValue(node.moduleReference.expression.text) : undefined;
  }

  function typeAliasValue(symbol, seen) {
    for (const declaration of symbol?.declarations ?? []) {
      if (ts.isTypeAliasDeclaration(declaration) && !seen.has(declaration)) {
        seen.add(declaration);
        return fromType(declaration.type, seen);
      }
    }
    return undefined;
  }

  function referenceTypeValue(node, seen) {
    if (resolve(node.typeName, new Set(seen)) === "effect.ManagedRuntime.ManagedRuntime") return "managed-runtime";
    if (node.typeName.getText() === "ReturnType" && node.typeArguments?.length === 1) {
      const factory = fromType(node.typeArguments[0], seen);
      if (factory === "effect.ManagedRuntime.make") return "managed-runtime";
    }
    return typeAliasValue(checker.getSymbolAtLocation(node.typeName), seen);
  }

  function fromType(node, seen) {
    if (!node) return undefined;
    switch (node.kind) {
      case ts.SyntaxKind.TypeQuery: return resolve(node.exprName, seen);
      case ts.SyntaxKind.ParenthesizedType: return fromType(node.type, seen);
      case ts.SyntaxKind.TypeReference: return referenceTypeValue(node, seen);
      default: return undefined;
    }
  }

  function bindingValue(node, seen) {
    if (!ts.isObjectBindingPattern(node.parent)) return undefined;
    const owner = resolve(node.parent.parent.initializer, seen);
    const member = memberName(node.propertyName ?? node.name);
    return owner && member ? memberValue(owner, member) : undefined;
  }

  function declarationValue(node, seen) {
    const imported = importedValue(node);
    if (imported) return imported;
    switch (node.kind) {
      case ts.SyntaxKind.VariableDeclaration: return resolve(node.initializer, seen) ?? fromType(node.type, seen);
      case ts.SyntaxKind.BindingElement: return bindingValue(node, seen);
      case ts.SyntaxKind.Parameter:
      case ts.SyntaxKind.PropertySignature: return fromType(node.type, seen);
      case ts.SyntaxKind.PropertyAssignment: return resolve(node.initializer, seen);
      default: return undefined;
    }
  }

  function identifierValue(node, seen) {
    const declarations = checker.getSymbolAtLocation(node)?.declarations ?? [];
    for (const declaration of declarations) {
      const value = declarationValue(declaration, seen);
      if (value) return value;
    }
    if (declarations.length === 0 && GLOBALS.has(node.text)) return node.text;
    return undefined;
  }

  function typedMemberValue(node, seen) {
    const symbol = checker.getSymbolAtLocation(node);
    for (const declaration of symbol?.declarations ?? []) {
      const value = declarationValue(declaration, seen);
      if (value) return value;
    }
    return undefined;
  }

  function propertyValue(node, seen) {
    const qualified = ts.isQualifiedName(node);
    const base = qualified ? node.left : node.expression;
    const property = ts.isPropertyAccessExpression(node) ? node.name : qualified ? node.right : node.argumentExpression;
    const member = memberName(property);
    const owner = resolve(base, new Set(seen));
    if (owner && member) return memberValue(owner, member);
    return typedMemberValue(node, seen);
  }

  function literalModuleArgument(node) {
    return node.arguments.length === 1 && ts.isStringLiteralLike(node.arguments[0]) ? node.arguments[0].text : undefined;
  }

  function moduleLoad(node) {
    if (node.expression.kind === ts.SyntaxKind.ImportKeyword) return literalModuleArgument(node);
    if (ts.isIdentifier(node.expression) && node.expression.text === "require" && !checker.getSymbolAtLocation(node.expression)) return literalModuleArgument(node);
    return undefined;
  }

  function callValue(node, seen) {
    const module = moduleLoad(node);
    if (module) return moduleValue(module);
    if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "bind") return resolve(node.expression.expression, seen);
    if (resolve(node.expression, seen) === "effect.ManagedRuntime.make") return "managed-runtime";
    return undefined;
  }

  function resolve(node, seen = new Set()) {
    if (!node || seen.has(node)) return undefined;
    seen.add(node);
    if ([ts.SyntaxKind.ParenthesizedExpression, ts.SyntaxKind.AsExpression, ts.SyntaxKind.NonNullExpression,
      ts.SyntaxKind.SatisfiesExpression, ts.SyntaxKind.AwaitExpression].includes(node.kind)) return resolve(node.expression, seen);
    if (ts.isIdentifier(node)) return identifierValue(node, seen);
    if ([ts.SyntaxKind.PropertyAccessExpression, ts.SyntaxKind.ElementAccessExpression, ts.SyntaxKind.QualifiedName].includes(node.kind)) return propertyValue(node, seen);
    if (ts.isCallExpression(node)) return callValue(node, seen);
    return undefined;
  }

  function onlyTypeBindings(node) {
    if (!node) return false;
    return [ts.SyntaxKind.NamedImports, ts.SyntaxKind.NamedExports].includes(node.kind)
      && node.elements.length > 0 && node.elements.every((element) => element.isTypeOnly);
  }

  function importedModule(node) {
    const clause = node.importClause;
    if (clause?.isTypeOnly) return undefined;
    if (!clause?.name && onlyTypeBindings(clause?.namedBindings)) return undefined;
    return node.moduleSpecifier.text;
  }

  function loadedModule(node) {
    switch (node.kind) {
      case ts.SyntaxKind.ImportDeclaration: return importedModule(node);
      case ts.SyntaxKind.ExportDeclaration:
        return node.isTypeOnly || onlyTypeBindings(node.exportClause) ? undefined : node.moduleSpecifier?.text;
      case ts.SyntaxKind.ImportEqualsDeclaration: return importEqualsValue(node);
      case ts.SyntaxKind.CallExpression: return moduleLoad(node);
      default: return undefined;
    }
  }

  const ownership = ownershipAnalysis(program, resolve);
  const hits = [];
  const imports = [];

  function recordImport(node, source, file) {
    const module = node.moduleSpecifier?.text ?? loadedModule(node);
    if (!module) return;
    const target = ts.resolveModuleName(module, source.fileName, options, ts.sys, cache).resolvedModule?.resolvedFileName;
    if (target) imports.push({ path: file, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
      target: NodePath.relative(root, target).replaceAll("\\", "/") });
  }

  for (const file of files) {
    const source = program.getSourceFile(NodePath.join(root, file));
    function visit(node) {
      recordImport(node, source, file);
      let kind = loadedModule(node) === "tsyringe" ? "tsyringe" : undefined;
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const value = resolve(node.expression);
        if (value) kind = acquisitionKind(value, ts.isNewExpression(node));
        if (value === "child_process.spawn" && detachedHandoff(node, checker)) kind = undefined;
      }
      if (kind) {
        const hit = { path: file, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, kind, symbol: enclosingSymbol(node) };
        hit.ownership = ownership(node, hit);
        hits.push(hit);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  return { hits, imports };
}

function testConvention(file) {
  return /\.(test|spec)\.[cm]?[jt]sx?$/.test(file) || /(^|\/)vite(st)?\.config\.[cm]?[jt]s$/.test(file) || /(^|\/)__(tests|typetests)__\//.test(file)
    || TEST_HELPER_FILES.has(file) || TEST_HELPER_DIRECTORIES.some((directory) => file.startsWith(directory));
}

function testPattern(entry) {
  if (typeof entry?.rationale !== "string" || !entry.rationale.trim()) return undefined;
  const pattern = entry.pattern;
  if (typeof pattern !== "string" || !/^[\w./*-]+$/.test(pattern)) return undefined;
  if (pattern.split("/").some((part) => ["", ".", ".."].includes(part))) return undefined;
  const parts = pattern.split("/").map((part, index, all) => {
    if (part === "**") return index === all.length - 1 ? ".*" : "(?:[^/]+/)*";
    return `${part.replaceAll(".", "\\.").replaceAll("*", "[^/]*")}${index === all.length - 1 ? "" : "/"}`;
  });
  return new RegExp(`^${parts.join("")}$`);
}

function testOnlyFiles(policy, files, errors) {
  const selected = new Set();
  if (policy?.reason !== "test-only tooling" || !Array.isArray(policy.patterns)) {
    errors.push(`${ALLOWLIST}:1:test-only-invalid expected test-only tooling reason and patterns`);
    return selected;
  }
  for (const entry of policy.patterns) {
    const pattern = testPattern(entry);
    if (!pattern) {
      errors.push(`${ALLOWLIST}:1:test-only-invalid expected a pattern and nonempty rationale`);
      continue;
    }
    const matches = files.filter((file) => pattern.test(file));
    const production = matches.find((file) => !testConvention(file));
    if (production) {
      errors.push(`${ALLOWLIST}:1:test-only-pattern ${entry.pattern} also matches production file ${production}`);
      continue;
    }
    for (const file of matches) selected.add(file);
  }
  return selected;
}

function exactPath(path) {
  if (typeof path !== "string") return false;
  return AREAS.some((area) => path.startsWith(`${area}/`))
    && !path.split("/").some((part) => ["", ".", ".."].includes(part)) && !/[\\*?[\]{}:]/.test(path);
}

function exactSymbol(symbol) {
  return typeof symbol === "string" && symbol.trim().length > 0 && !/[*?]/.test(symbol);
}

function validEntry(entry) {
  if (!entry || typeof entry !== "object") return false;
  if (Object.keys(entry).sort().join(",") !== "kind,path,rationale,reason,symbol") return false;
  return [exactPath(entry.path), exactSymbol(entry.symbol), KINDS.includes(entry.kind), REASONS.has(entry.reason),
    typeof entry.rationale === "string" && entry.rationale.trim().length > 0].every(Boolean);
}

function applyAllowlist(root, files, hits, imports) {
  const policy = JSON.parse(NodeFS.readFileSync(NodePath.join(root, ALLOWLIST), "utf8"));
  const entries = policy.entries;
  if (!Array.isArray(entries)) throw new Error(`${ALLOWLIST} must contain an entries array`);
  const errors = [];
  const tests = testOnlyFiles(policy.testOnly, files, errors);
  const allowed = new Set(hits.filter((hit) => tests.has(hit.path) && hit.kind !== "tsyringe"));
  for (const dependency of imports.filter((item) => !tests.has(item.path) && tests.has(item.target))) {
    errors.push(`${dependency.path}:${dependency.line}:test-only-import production imports test-only module ${dependency.target}`);
  }
  const keys = new Set();
  for (const [index, entry] of entries.entries()) {
    const fail = (code, message) => errors.push(`${ALLOWLIST}:1:${code} entry ${index + 1}: ${message}`);
    if (!validEntry(entry)) {
      fail("allowlist-invalid", "expected exact path, symbol, kind, an epic reason and a nonempty rationale");
      continue;
    }
    if (entry.kind === "tsyringe") {
      fail("allowlist-forbidden", "tsyringe cannot be allowlisted");
      continue;
    }
    const key = JSON.stringify([entry.path, entry.symbol, entry.kind]);
    if (keys.has(key)) {
      fail("allowlist-duplicate", "path/symbol/kind already listed");
      continue;
    }
    keys.add(key);
    const matches = hits.filter((hit) => hit.path === entry.path && hit.symbol === entry.symbol && hit.kind === entry.kind);
    if (matches.length === 0) fail("allowlist-stale", "no acquisition matches path/symbol/kind");
    for (const match of matches) allowed.add(match);
  }
  return { allowed, errors };
}

function cliRoot(args) {
  if (args.length !== 0 && (args.length !== 2 || args[0] !== "--root")) throw new Error("Usage: node scripts/agent/check-effect-coverage.mjs [--root <directory>]");
  return NodePath.resolve(args[1] ?? process.cwd());
}

/** Returns CLI diagnostics while allowing planted-source tests to share the loaded TypeScript compiler. */
export function checkEffectCoverage(root) {
  const output = [];
  const files = filesInScope(root);
  const { hits, imports } = scan(root, files);
  const { allowed, errors } = applyAllowlist(root, files, hits, imports);
  const unlisted = hits.filter((hit) => !allowed.has(hit) && !["owned", "excluded"].includes(hit.ownership));
  const count = (items, state) => items.filter((hit) => hit.ownership === state).length;
  const ownershipSummary = (items) => `owned=${count(items, "owned")} unresolved=${count(items, "unresolved")} excluded=${count(items, "excluded")}`;
  for (const hit of hits) {
    if (unlisted.includes(hit)) output.push(`${hit.path}:${hit.line}:${hit.kind} ${hit.symbol}`);
    if (unlisted.includes(hit) && hit.ownership === "unresolved") output.push(`SUMMARY unresolved ${hit.path}:${hit.line}:${hit.kind} ${hit.symbol}`);
  }
  for (const area of AREAS) {
    const areaHits = hits.filter((hit) => hit.path.startsWith(`${area}/`));
    output.push(`SUMMARY ${area} files=${files.filter((file) => file.startsWith(`${area}/`)).length} ${KINDS.map((kind) => `${kind}=${areaHits.filter((hit) => hit.kind === kind).length}`).join(" ")} ${ownershipSummary(areaHits)} unlisted=${unlisted.filter((hit) => hit.path.startsWith(`${area}/`)).length}`);
  }
  for (const kind of KINDS) {
    const kindHits = hits.filter((hit) => hit.kind === kind);
    output.push(`SUMMARY kind=${kind} acquisitions=${kindHits.length} ${ownershipSummary(kindHits)} unlisted=${unlisted.filter((hit) => hit.kind === kind).length}`);
  }
  output.push(`TOTAL files=${files.length} acquisitions=${hits.length} allowlisted=${allowed.size} unlisted=${unlisted.length} errors=${errors.length} ${ownershipSummary(hits)}`);
  return {
    status: unlisted.length > 0 || errors.length > 0 ? 1 : 0,
    stdout: `${output.join("\n")}\n`,
    stderr: errors.length > 0 ? `${errors.join("\n")}\n` : "",
  };
}

if (process.argv[1] && NodePath.resolve(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url)) {
  try {
    const result = checkEffectCoverage(cliRoot(process.argv.slice(2)));
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    process.exitCode = result.status;
  } catch (error) {
    console.error(`effect-coverage: ${error.message}`);
    process.exitCode = 1;
  }
}
