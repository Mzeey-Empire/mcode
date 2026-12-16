import * as NodeAssertStrict from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";
import { checkEffectCoverage } from "../check-effect-coverage.mjs";

// Shared-compiler cases reached 18.51s inside check:changed under load; 45s gives over 2x headroom.
const TEST_TIMEOUT_MS = 45_000;

const scanner = NodeURL.fileURLToPath(new URL("../check-effect-coverage.mjs", import.meta.url));
const path = "apps/server/plant.ts";
const allowlistPath = "scripts/agent/effect-coverage-allowlist.json";
const testOnlyPolicy = JSON.parse(NodeFS.readFileSync(new URL("../effect-coverage-allowlist.json", import.meta.url), "utf8")).testOnly;

function runScanner(files, allowlist = [], useCLI = false) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-effect-coverage-"));
  try {
    const policy = Array.isArray(allowlist) ? { entries: allowlist, testOnly: { reason: "test-only tooling", patterns: [] } } : allowlist;
    for (const [file, contents] of Object.entries({ ...files, [allowlistPath]: JSON.stringify(policy) })) {
      const target = NodePath.join(root, file);
      NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
      NodeFS.writeFileSync(target, contents);
    }
    if (!useCLI) return checkEffectCoverage(root);
    const result = NodeChildProcess.spawnSync("node", [scanner, "--root", root], { encoding: "utf8", windowsHide: true });
    if (result.error) throw result.error;
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
}

function diagnostics(result) {
  return result.stdout.split(/\r?\n/).filter((line) => line && !line.startsWith("SUMMARY ") && !line.startsWith("TOTAL "));
}

// Bypassing the CLI entry point or losing its exit status makes this fail.
NodeTest.test("runs the coverage scanner through the Node CLI", { timeout: TEST_TIMEOUT_MS }, () => {
  const result = runScanner({ [path]: "setTimeout(flush, 1);" }, [], true);
  NodeAssertStrict.equal(result.status, 1, result.stderr);
  NodeAssertStrict.deepEqual(diagnostics(result), [`${path}:1:timer <module>`]);
  NodeAssertStrict.match(result.stdout, /TOTAL files=1 acquisitions=1 allowlisted=0 unlisted=1 errors=0/);
});

const plants = [
  ["raw timer", "timer", "", "setTimeout(() => {}, 1)"],
  ["direct Effect run", "run", 'import { Effect } from "effect";', "Effect.runPromise(task)"],
  ["net socket server", "socket", 'import { createServer } from "node:net";', "createServer()"],
  ["filesystem watcher", "watcher", 'import { watch } from "node:fs";', 'watch(".", () => {})'],
  ["aliased timer", "timer", 'import { setTimeout as delay } from "node:timers";', "delay(() => {}, 1)"],
  ["aliased Effect", "run", 'import { Effect as Fx } from "effect";', "Fx.runPromise(task)"],
  ["aliased net server", "socket", 'import { createServer as listen } from "node:net";', "listen()"],
  ["aliased fs watcher", "watcher", 'import { watch as observe } from "node:fs";', 'observe(".", () => {})'],
  ["namespace timer", "timer", 'import * as clock from "node:timers";', "clock.setTimeout(() => {}, 1)"],
  ["namespace Effect", "run", 'import * as Fx from "effect";', "Fx.Effect.runPromise(task)"],
  ["namespace net server", "socket", 'import * as network from "node:net";', "network.createServer()"],
  ["namespace fs watcher", "watcher", 'import * as files from "node:fs";', 'files.watch(".", () => {})'],
];

// Restoring any synchronous method to CALL_KINDS makes its namespace, alias and injected calls fail.
for (const method of ["execFileSync", "execSync", "spawnSync"]) {
  NodeTest.test(`ignores resolved synchronous ${method} calls`, { timeout: TEST_TIMEOUT_MS }, () => {
    const result = runScanner({ [path]: [
      'import * as processes from "node:child_process";',
      `import { ${method} as launch } from "child_process";`,
      `export function main(injected: typeof processes.${method}) {`,
      `  processes.${method}("node"); launch("node"); injected("node");`,
      '}',
    ].join("\n") });
    NodeAssertStrict.equal(result.status, 0, result.stderr + result.stdout);
    NodeAssertStrict.deepEqual(diagnostics(result), []);
    NodeAssertStrict.match(result.stdout, /TOTAL files=1 acquisitions=0 /);
  });
}

const processHandoffs = [
  ["local child", 'const child = launch("editor", [], { detached: true }); child.unref();'],
  ["computed unref", 'const child = launch("editor", { detached: true }); child["unref"]();'],
  ["chained child", 'launch("editor", [], { detached: true }).unref();'],
  ["injected spawn", 'const child = injected("editor", [], { detached: true }); child.unref();'],
];

// Removing hand-off detection, symbol resolution, or either unref form makes the corresponding case fail.
for (const [name, body] of processHandoffs) {
  NodeTest.test(`ignores a detached process hand-off: ${name}`, { timeout: TEST_TIMEOUT_MS }, () => {
    const result = runScanner({ [path]: `import { spawn as launch } from "node:child_process";\nexport function main(injected: typeof launch) {\n${body}\n}` });
    NodeAssertStrict.equal(result.status, 0, result.stderr + result.stdout);
    NodeAssertStrict.deepEqual(diagnostics(result), []);
    NodeAssertStrict.match(result.stdout, /TOTAL files=1 acquisitions=0 /);
  });
}

const retainedProcesses = [
  ["without detached", 'const child = launch("editor"); child.unref();'],
  ["without unref", 'const child = launch("editor", [], { detached: true });'],
  ["returned child", 'const child = launch("editor", [], { detached: true }); child.unref(); return child;'],
  ["stored child", 'const child = launch("editor", [], { detached: true }); child.unref(); holder.child = child;'],
  ["aliased child", 'const child = launch("editor", [], { detached: true }); child.unref(); const saved = child;'],
  ["shorthand child", 'const child = launch("editor", [], { detached: true }); child.unref(); return { child };'],
  ["captured child", 'const child = launch("editor", [], { detached: true }); child.unref(); save(() => child);'],
  ["nested unref", 'const child = launch("editor", [], { detached: true }); function detach() { child.unref(); } detach();'],
  ["conditional unref", 'const child = launch("editor", [], { detached: true }); if (ready) child.unref();'],
  ["shadowed child", 'const child = launch("editor", [], { detached: true }); { const child = other; child.unref(); }'],
  ["overridden detached", 'const child = launch("editor", [], { detached: true, ...options }); child.unref();'],
];

// Dropping detached validation, same-function unref, or symbol-based escape checks exposes these regressions.
for (const [name, body] of retainedProcesses) {
  NodeTest.test(`still reports a process with ${name}`, { timeout: TEST_TIMEOUT_MS }, () => {
    const result = runScanner({ [path]: `import { spawn as launch } from "node:child_process";\nexport function main() {\n${body}\n}` });
    NodeAssertStrict.equal(result.status, 1, result.stderr);
    NodeAssertStrict.deepEqual(diagnostics(result), [`${path}:3:process main`]);
  });
}

// Broadly exempting child_process instead of its synchronous operations loses these four acquisitions.
NodeTest.test("keeps every asynchronous child process operation counted", { timeout: TEST_TIMEOUT_MS }, () => {
  const result = runScanner({ [path]: 'import * as processes from "node:child_process";\nexport function main() {\nprocesses.spawn("node");\nprocesses.exec("node");\nprocesses.execFile("node");\nprocesses.fork("node");\n}' });
  NodeAssertStrict.equal(result.status, 1, result.stderr);
  NodeAssertStrict.deepEqual(diagnostics(result), [3, 4, 5, 6].map((line) => `${path}:${line}:process main`));
});

// Each case regresses if its primitive/module/alias stops resolving to the expected acquisition kind.
for (const [name, kind, imports, call] of plants) {
  NodeTest.test(`rejects an unlisted ${name}`, { timeout: TEST_TIMEOUT_MS }, () => {
    const result = runScanner({ [path]: `${imports}\nexport function main() {\n  ${call};\n}\n` });
    NodeAssertStrict.equal(result.status, 1, result.stderr);
    NodeAssertStrict.deepEqual(diagnostics(result), [`${path}:3:${kind} main`]);
  });
}

NodeTest.test("reports every remaining acquisition family and ManagedRuntime instances", { timeout: TEST_TIMEOUT_MS }, () => {
  const result = runScanner({ [path]: [
    'import { spawn as launch } from "node:child_process";',
    'import * as threads from "node:worker_threads";',
    'import { ManagedRuntime as MR } from "effect";',
    'import { container } from "tsyringe";',
    'export function main() {',
    '  launch("node");',
    '  new threads.Worker("worker.js");',
    '  new AbortController();',
    '  const runtime = MR.make(layer);',
    '  runtime.runSync(task);',
    '}',
  ].join("\n") });
  NodeAssertStrict.equal(result.status, 1, result.stderr);
  NodeAssertStrict.deepEqual(diagnostics(result), [
    `${path}:4:tsyringe <module>`, `${path}:6:process main`, `${path}:7:worker main`, `${path}:8:abort main`, `${path}:10:run main`,
  ]);
});

NodeTest.test("resolves globals, local aliases, computed optional calls, require, dynamic imports and bound timers", { timeout: TEST_TIMEOUT_MS }, () => {
  const result = runScanner({ [path]: [
    'const { watch: observe } = require("node:fs");',
    'const network = await import("node:net");',
    'const retry = globalThis.setTimeout.bind(globalThis);',
    'export function main() {',
    '  observe(".", () => {});',
    '  network["createServer"]?.();',
    '  retry(() => {}, 1);',
    '  window.setInterval(() => {}, 1);',
    '}',
  ].join("\n") });
  NodeAssertStrict.equal(result.status, 1, result.stderr);
  NodeAssertStrict.deepEqual(diagnostics(result), [`${path}:5:watcher main`, `${path}:6:socket main`, `${path}:7:timer main`, `${path}:8:timer main`]);
});

NodeTest.test("ignores comments, strings, types, type-only imports and shadowed or unrelated names", { timeout: TEST_TIMEOUT_MS }, () => {
  const result = runScanner({ [path]: [
    'import type { Effect } from "effect";',
    'import { type watch } from "node:fs";',
    'import type { container } from "tsyringe";',
    '// setTimeout(); Effect.runPromise(); net.createServer(); fs.watch();',
    'const text = "new Worker(); new AbortController(); spawn();";',
    'type Timers = { setTimeout(): void; runPromise(): void };',
    'export function main(setTimeout: () => void, AbortController: new () => object) {',
    '  setTimeout(); new AbortController(); Effect.runPromise(task); watch(".");',
    '  const service = { runPromise() {}, watch() {} };',
    '  service.runPromise(); service.watch();',
    '}',
  ].join("\n") });
  NodeAssertStrict.equal(result.status, 0, result.stderr);
  NodeAssertStrict.deepEqual(diagnostics(result), []);
  NodeAssertStrict.match(result.stdout, /TOTAL files=1 acquisitions=0 allowlisted=0 unlisted=0 errors=0/);
});

NodeTest.test("resolves destructured globals and injected primitive capability types", { timeout: TEST_TIMEOUT_MS }, () => {
  const result = runScanner({ [path]: [
    'import * as child from "node:child_process";',
    'import { ManagedRuntime } from "effect";',
    'const { setTimeout: retry } = globalThis;',
    'type Ports = { spawnProcess: typeof child.spawn; setTimeout: typeof setTimeout };',
    'export function main(deps: Ports, runtime: ManagedRuntime.ManagedRuntime<never, never>) {',
    '  retry(() => {}, 1);',
    '  deps.spawnProcess("node");',
    '  deps.setTimeout(() => {}, 1);',
    '  runtime.runPromise(task);',
    '}',
  ].join("\n") });
  NodeAssertStrict.equal(result.status, 1, result.stderr);
  NodeAssertStrict.deepEqual(diagnostics(result), [`${path}:6:timer main`, `${path}:7:process main`, `${path}:8:timer main`, `${path}:9:run main`]);
});

NodeTest.test("reports side-effect tsyringe loading, including empty imports and re-exports", { timeout: TEST_TIMEOUT_MS }, () => {
  const result = runScanner({ [path]: 'import {} from "tsyringe";\nexport {} from "tsyringe";\nrequire("tsyringe");\nawait import("tsyringe");' });
  NodeAssertStrict.equal(result.status, 1, result.stderr);
  NodeAssertStrict.deepEqual(diagnostics(result), [1, 2, 3, 4].map((line) => `${path}:${line}:tsyringe <module>`));
});

NodeTest.test("does not exempt Effect imports, scoped-looking callbacks or file names", { timeout: TEST_TIMEOUT_MS }, () => {
  const result = runScanner({ "apps/web/OwnedLayer.tsx": 'import { Effect } from "effect";\nexport const layer = Effect.gen(function* () { setTimeout(() => {}, 1); });' });
  NodeAssertStrict.equal(result.status, 1, result.stderr);
  NodeAssertStrict.deepEqual(diagnostics(result), ["apps/web/OwnedLayer.tsx:2:timer layer"]);
});

NodeTest.test("scans all seven areas and all five extensions, including desktop features", { timeout: TEST_TIMEOUT_MS }, () => {
  const paths = ["apps/server/a.ts", "packages/providers/a.tsx", "packages/shared/a.js", "packages/agent-model/a.mjs", "packages/browser-conformance/a.cjs", "apps/desktop/src/features/a.ts", "apps/web/a.tsx"];
  const result = runScanner(Object.fromEntries([...paths.map((file) => [file, "setTimeout(() => {}, 1);"]), ["packages/contracts/ignored.ts", "setTimeout(() => {}, 1);"]]));
  NodeAssertStrict.equal(result.status, 1, result.stderr);
  NodeAssertStrict.deepEqual(diagnostics(result), [...paths].sort().map((file) => `${file}:1:timer <module>`));
  NodeAssertStrict.match(result.stdout, /TOTAL files=7 acquisitions=7 allowlisted=0 unlisted=7 errors=0/);
});

const entry = { path, symbol: "main", kind: "timer", reason: "test-only tooling", rationale: "A planted CLI fixture owns no executed resources." };
const policyCases = [
  ["an unknown reason", [{ ...entry, reason: "provider adapter" }], "allowlist-invalid"],
  ["a stale site", [{ ...entry, symbol: "removed" }], "allowlist-stale"],
  ["duplicate entries", [entry, entry], "allowlist-duplicate"],
  ["an unexplained entry", [{ ...entry, rationale: " " }], "allowlist-invalid"],
  ["a broad path", [{ ...entry, path: "apps/server/*.ts" }], "allowlist-invalid"],
  ["path traversal", [{ ...entry, path: "apps/server/../plant.ts" }], "allowlist-invalid"],
  ["a tsyringe exemption", [{ ...entry, kind: "tsyringe" }], "allowlist-forbidden"],
];

// Each case regresses if the corresponding invalid policy is accepted, even when all hits are otherwise exempt.
for (const [name, entries, code] of policyCases) {
  NodeTest.test(`rejects ${name}`, { timeout: TEST_TIMEOUT_MS }, () => {
    const result = runScanner({ [path]: "export function main() { setTimeout(() => {}, 1); }" }, entries);
    NodeAssertStrict.equal(result.status, 1);
    NodeAssertStrict.match(result.stderr, new RegExp(`${allowlistPath}:1:${code} entry `));
  });
}

NodeTest.test("a valid entry exempts only its exact path, symbol and kind", { timeout: TEST_TIMEOUT_MS }, () => {
  const result = runScanner({
    [path]: "export function main() { setTimeout(() => {}, 1); new AbortController(); }\nexport function other() { setTimeout(() => {}, 1); }",
    "apps/server/second.ts": "export function main() { setTimeout(() => {}, 1); }",
  }, [entry]);
  NodeAssertStrict.equal(result.status, 1, result.stderr);
  NodeAssertStrict.deepEqual(diagnostics(result), [`${path}:1:abort main`, `${path}:2:timer other`, "apps/server/second.ts:1:timer main"]);
  NodeAssertStrict.match(result.stdout, /TOTAL files=2 acquisitions=4 allowlisted=1 unlisted=3 errors=0/);
  const allowed = runScanner({ [path]: "export function main() { setTimeout(() => {}, 1); }" }, [entry]);
  NodeAssertStrict.equal(allowed.status, 0, allowed.stderr);
  NodeAssertStrict.deepEqual(diagnostics(allowed), []);
});

// Removing policy classification exposes these acquisitions, including helpers without a test suffix.
NodeTest.test("classifies acquisitions using the reviewed test file and helper conventions", { timeout: TEST_TIMEOUT_MS }, () => {
  const paths = [
    "apps/server/plant.test.ts", "apps/web/plant.spec.tsx", "apps/desktop/src/plant.test.mjs",
    "packages/providers/src/__tests__/helper.ts", "packages/shared/src/effect/__typetests__/plant.ts",
    "apps/server/src/features/projects/testing/owner.ts", "apps/server/src/features/projects/environment/testing/fixture.ts",
    "apps/server/src/features/terminal/testing/fixture.ts", "apps/server/src/features/thread-control/testing/runtime.ts",
    "apps/server/src/runtime/persistence/sqlite/testing/database.ts", "packages/providers/src/conformance/fixtures/plant.ts",
  ];
  const result = runScanner(Object.fromEntries(paths.map((file) => [file, "setTimeout(flush, 1);"])), { entries: [], testOnly: testOnlyPolicy });
  NodeAssertStrict.equal(result.status, 0, result.stderr + result.stdout);
  NodeAssertStrict.deepEqual(diagnostics(result), []);
  NodeAssertStrict.match(result.stdout, /acquisitions=11 allowlisted=11 unlisted=0 errors=0/);
});

// Extending test classification to nearby production names would hide these same acquisitions.
NodeTest.test("keeps acquisitions in production files unlisted under the test policy", { timeout: TEST_TIMEOUT_MS }, () => {
  const files = [path, "apps/server/plant.test-helper.ts", "apps/web/speculation.ts", "apps/server/src/features/agents/testing/owner.ts"];
  const result = runScanner(Object.fromEntries(files.map((file) => [file, "setTimeout(flush, 1);"])), { entries: [], testOnly: testOnlyPolicy });
  NodeAssertStrict.equal(result.status, 1, result.stderr);
  NodeAssertStrict.deepEqual(diagnostics(result), [...files].sort().map((file) => `${file}:1:timer <module>`));
});

// Removing the import boundary, or checking only files with acquisitions, would let production use this helper.
for (const source of [
    'import { open } from "./src/features/projects/testing/owner.js";',
    'export { open } from "./src/features/projects/testing/owner.js";',
    'const helper = require("./src/features/projects/testing/owner.js");',
    'const helper = import("./src/features/projects/testing/owner.js");',
    'import type { Owner } from "./src/features/projects/testing/owner.js";',
]) {
  NodeTest.test(`rejects production imports of test-only helpers while allowing test callers: ${source}`, { timeout: TEST_TIMEOUT_MS }, () => {
    const helper = "apps/server/src/features/projects/testing/owner.ts";
    const files = { [helper]: "export function open() { return new AbortController(); }" };
    const rejected = runScanner({ ...files, [path]: source }, { entries: [], testOnly: testOnlyPolicy });
    NodeAssertStrict.equal(rejected.status, 1, rejected.stderr + rejected.stdout);
    NodeAssertStrict.deepEqual(diagnostics(rejected), []);
    NodeAssertStrict.match(rejected.stderr, /apps\/server\/plant.ts:1:test-only-import/);
    const allowed = runScanner({ ...files, "apps/server/plant.test.ts": source }, { entries: [], testOnly: testOnlyPolicy });
    NodeAssertStrict.equal(allowed.status, 0, allowed.stderr + allowed.stdout);
  });
}

// Losing exact fixture classification rejects test callers; losing the import boundary admits production callers.
for (const helper of [
  "apps/server/src/features/projects/composition/project-composition-test-support.ts",
  "apps/server/src/features/projects/composition/project-root-test-support.ts",
  "apps/server/src/features/thread-control/composition/thread-control-composition-test-support.ts",
]) {
  NodeTest.test(`permits test callers of the reviewed composition fixture and rejects production callers: ${helper}`, { timeout: TEST_TIMEOUT_MS }, () => {
    const files = {
      [helper]: 'import { open } from "../../../__tests__/owner.js"; export function fixture() { open(); setTimeout(flush, 1); }',
      "apps/server/src/__tests__/owner.ts": "export function open() { return new AbortController(); }",
    };
    const source = `import { fixture } from "${helper.replace("apps/server/", "./").replace(".ts", ".js")}"; fixture();`;
    const policy = { entries: [], testOnly: testOnlyPolicy };
    const allowed = runScanner({ ...files, "apps/server/plant.test.ts": source }, policy);
    NodeAssertStrict.equal(allowed.status, 0, allowed.stderr + allowed.stdout);
    NodeAssertStrict.deepEqual(diagnostics(allowed), []);
    NodeAssertStrict.match(allowed.stdout, /acquisitions=2 allowlisted=2 unlisted=0 errors=0/);
    const rejected = runScanner({ ...files, [path]: source }, policy);
    NodeAssertStrict.equal(rejected.status, 1, rejected.stderr + rejected.stdout);
    NodeAssertStrict.deepEqual(diagnostics(rejected), []);
    NodeAssertStrict.match(rejected.stderr, /apps\/server\/plant.ts:1:test-only-import/);
  });
}

// Trusting a pattern to define its own safety would exempt the production timer.
NodeTest.test("rejects a test policy pattern that also matches production files", { timeout: TEST_TIMEOUT_MS }, () => {
  const result = runScanner({ [path]: "setTimeout(flush, 1);", "apps/server/plant.test.ts": "setTimeout(flush, 1);" }, {
    entries: [], testOnly: { reason: "test-only tooling", patterns: [{ pattern: "**/*.ts", rationale: "Too broad." }] },
  });
  NodeAssertStrict.equal(result.status, 1, result.stderr);
  NodeAssertStrict.match(result.stderr, /test-only-pattern.*apps\/server\/plant.ts/);
  NodeAssertStrict.deepEqual(diagnostics(result), ["apps/server/plant.test.ts:1:timer <module>", `${path}:1:timer <module>`]);
});

// Applying the test exemption before excluding tsyringe would suppress this forbidden import.
NodeTest.test("never exempts tsyringe imports in test files", { timeout: TEST_TIMEOUT_MS }, () => {
  const file = "apps/server/plant.test.ts";
  const result = runScanner({ [file]: 'import { container } from "tsyringe";\nsetTimeout(flush, 1);' }, { entries: [], testOnly: testOnlyPolicy });
  NodeAssertStrict.equal(result.status, 1, result.stderr);
  NodeAssertStrict.deepEqual(diagnostics(result), [`${file}:1:tsyringe <module>`]);
  NodeAssertStrict.match(result.stdout, /acquisitions=2 allowlisted=1 unlisted=1 errors=0/);
});

// Removing returned-member release tracing rejects the facade; ignoring either symbol admits a leak.
const facadeHelper = "apps/server/facade.ts";
const facadeSource = [
    'export function create() {',
    '  let socket;',
    '  function connect() { socket = new WebSocket(url); }',
    '  register(() => connect());',
    '  connect();',
    '  function stop() { socket.close(); }',
    '  return { stop };',
    '}',
].join("\n");
const facadeCaller = 'import { Effect as Fx } from "effect"; import { create as build } from "./facade.js";\nexport const service = Fx.acquireRelease(Fx.sync(() => build()), value => Fx.sync(() => value.stop()));';
for (const [name, body, consumer, status] of [
  ["owned across imported aliases", facadeSource, facadeCaller, 0],
  ["wrong captured socket", facadeSource.replace("socket.close()", "other.close()"), facadeCaller, 1],
  ["non-release socket operation", facadeSource.replace("socket.close()", "socket.send(data)"), facadeCaller, 1],
  ["wrong acquired facade", facadeSource, facadeCaller.replace("value.stop()", "other.stop()"), 1],
  ["wrong returned member", facadeSource, facadeCaller.replace("value.stop()", "value.unrelated()"), 1],
  ["removed owner", facadeSource, facadeCaller.replace("Fx.acquireRelease(Fx.sync(() => build()), value => Fx.sync(() => value.stop()))", "Fx.sync(() => build())"), 1],
  ["plain additional caller", facadeSource, `${facadeCaller}\nbuild();`, 1],
]) {
  NodeTest.test(`traces a returned facade release: ${name}`, { timeout: TEST_TIMEOUT_MS }, () => {
    const result = runScanner({ [facadeHelper]: body, [path]: consumer });
    NodeAssertStrict.equal(result.status, status, result.stderr + result.stdout);
    NodeAssertStrict.deepEqual(diagnostics(result), status === 0 ? [] : [`${facadeHelper}:3:socket create.connect`]);
  });
}

// Removing factory argument tracing rejects the owner; ignoring another consumer hides an escape.
for (const inline of [true, false]) {
  const helper = "apps/server/factory.ts";
  const factory = inline ? '() => new Worker("job.js")' : "build";
  const imports = inline ? "" : 'import { create as build } from "./factory.js";';
  const files = inline ? {} : { [helper]: 'export function create() { return new Worker("job.js"); }' };
  const source = `import { Effect as Fx } from "effect"; ${imports}\nexport const service = Fx.acquireRelease(Fx.sync(() => new Manager({ factory: ${factory} })), owner => Fx.sync(() => owner.dispose()));`;
  const leak = inline ? `${path}:2:worker service` : `${helper}:1:worker create`;
  for (const [name, body, expected] of [
    ["owned", source, []],
    ["missing release", source.replace(", owner => Fx.sync(() => owner.dispose())", ""), [leak]],
    ["wrong owner released", source.replace("owner.dispose()", "other.dispose()"), [leak]],
    ["unowned consumer", inline ? `${source}\nnew Worker("job.js");` : `${source}\nregister(build);`, [inline ? `${path}:3:worker <module>` : leak]],
  ]) {
    NodeTest.test(`traces an ${inline ? "inline" : "imported"} deferred factory: ${name}`, { timeout: TEST_TIMEOUT_MS }, () => {
      const result = runScanner({ ...files, [path]: body });
      NodeAssertStrict.equal(result.status, expected.length === 0 ? 0 : 1, result.stderr + result.stdout);
      NodeAssertStrict.deepEqual(diagnostics(result), expected);
    });
  }
}

// Dropping the reviewed scripts pattern rejects tooling; broadening it admits a production import.
NodeTest.test("permits server developer scripts to import test fixtures while rejecting production callers", { timeout: TEST_TIMEOUT_MS }, () => {
  const helper = "apps/server/src/features/terminal/testing/corpus.ts";
  const files = {
    [helper]: "export const corpus = new AbortController();",
    "apps/server/scripts/replay.ts": 'import { corpus } from "../src/features/terminal/testing/corpus.js"; new AbortController();',
  };
  const policy = { entries: [], testOnly: testOnlyPolicy };
  const tooling = runScanner(files, policy);
  NodeAssertStrict.equal(tooling.status, 0, tooling.stderr + tooling.stdout);
  NodeAssertStrict.deepEqual(diagnostics(tooling), []);
  const production = runScanner({ ...files, "apps/server/src/replay.ts": 'import { corpus } from "./features/terminal/testing/corpus.js";' }, policy);
  NodeAssertStrict.equal(production.status, 1, production.stderr + production.stdout);
  NodeAssertStrict.match(production.stderr, /apps\/server\/src\/replay.ts:1:test-only-import production imports test-only module apps\/server\/src\/features\/terminal\/testing\/corpus.ts/);
});

// Removing configuration classification rejects tooling; weakening the import boundary admits production.
for (const runner of ["vitest", "vite"]) {
  NodeTest.test(`permits ${runner} configuration tooling while rejecting production imports`, { timeout: TEST_TIMEOUT_MS }, () => {
    const config = `apps/server/${runner}.config.ts`;
    const helper = "apps/server/src/features/terminal/testing/corpus.ts";
    const files = {
      [helper]: "export const corpus = new AbortController();",
      [config]: 'import { corpus } from "./src/features/terminal/testing/corpus.js"; new AbortController();',
    };
    const policy = { entries: [], testOnly: testOnlyPolicy };
    const tooling = runScanner(files, policy);
    NodeAssertStrict.equal(tooling.status, 0, tooling.stderr + tooling.stdout);
    NodeAssertStrict.deepEqual(diagnostics(tooling), []);
    NodeAssertStrict.match(tooling.stdout, /acquisitions=2 allowlisted=2 unlisted=0 errors=0/);
    const production = runScanner({ ...files, [path]: `import "./${runner}.config.js";` }, policy);
    NodeAssertStrict.equal(production.status, 1, production.stderr + production.stdout);
    NodeAssertStrict.equal(production.stderr, `${path}:1:test-only-import production imports test-only module ${config}\n`);
  });
}

const scopedBodies = [
  ["acquireRelease", "Effect.acquireRelease(Effect.sync(() => new WebSocket(url)), socket => Effect.sync(() => socket.close()))"],
  ["acquireUseRelease", "Effect.acquireUseRelease(Effect.sync(() => new WebSocket(url)), use, socket => Effect.sync(() => socket.close()))"],
  ["addFinalizer", "Effect.addFinalizer(() => Effect.sync(() => setTimeout(flush, 1)))"],
  ["Layer.effect", "Layer.effect(Service, Effect.gen(function* () { const timer = setTimeout(paint, 1); yield* Effect.addFinalizer(() => Effect.sync(() => clearTimeout(timer))); }))"],
  ["Effect.scoped", "Effect.scoped(Effect.gen(function* () { const timer = setTimeout(paint, 1); yield* Effect.addFinalizer(() => Effect.sync(() => clearTimeout(timer))); }))"],
  ["Effect.scopedWith", "Effect.scopedWith(scope => Effect.gen(function* () { const timer = setTimeout(paint, 1); yield* Scope.addFinalizer(scope, Effect.sync(() => clearTimeout(timer))); }))"],
  ["Scope.provide in a pipe", "Effect.gen(function* () { const timer = setTimeout(paint, 1); yield* Effect.addFinalizer(() => Effect.sync(() => clearTimeout(timer))); }).pipe(Scope.provide(scope))"],
  ["curried Layer.effect", "Layer.effect(Service)(Effect.acquireRelease(Effect.sync(() => new WebSocket(url)), socket => Effect.sync(() => socket.close())))"],
  ["callback interruption cleanup", "Effect.callback(resume => { const timer = setTimeout(resume, 1); return Effect.sync(() => clearTimeout(timer)); })"],
];

// Removing any supported owner form makes its real CLI fixture fail instead of suppressing its acquisition.
for (const [name, body] of scopedBodies) {
  NodeTest.test(`recognizes ownership through ${name}`, { timeout: TEST_TIMEOUT_MS }, () => {
    const result = runScanner({ [path]: `import { Effect, Layer, Scope } from "effect";\nexport const resource = ${body};` });
    NodeAssertStrict.equal(result.status, 0, result.stderr + result.stdout);
    NodeAssertStrict.deepEqual(diagnostics(result), []);
    NodeAssertStrict.match(result.stdout, /owned=1 unresolved=0 excluded=0/);
  });
}

// A file-level Effect exemption, or accepting eager acquisition, would hide one of these independent failures.
NodeTest.test("rejects plain, eager and cleanup-free constructions", { timeout: TEST_TIMEOUT_MS }, () => {
  const result = runScanner({ [path]: [
    'import { Effect, Layer } from "effect";',
    'export function plain() { return new WebSocket(url); }',
    'export const eager = Effect.acquireRelease(new WebSocket(url), release);',
    'export const noRelease = Effect.acquireRelease(Effect.sync(() => new WebSocket(url)));',
    'export const noFinalizer = Layer.effect(Service, Effect.sync(() => new WebSocket(url)));',
    'export const noCleanup = Effect.callback(resume => { setTimeout(resume, 1); });',
  ].join("\n") });
  NodeAssertStrict.equal(result.status, 1, result.stderr);
  NodeAssertStrict.deepEqual(diagnostics(result), [
    `${path}:2:socket plain`, `${path}:3:socket eager`, `${path}:4:socket noRelease`,
    `${path}:5:socket noFinalizer`, `${path}:6:timer noCleanup`,
  ]);
});

// Ignoring a second plain caller would incorrectly promote the helper to an owned acquisition.
NodeTest.test("requires every direct helper caller to have an owner", { timeout: TEST_TIMEOUT_MS }, () => {
  const source = [
    'import { Effect } from "effect";',
    'function open() { return new WebSocket(url); }',
    'export const resource = Effect.acquireRelease(Effect.sync(() => open()), close);',
  ].join("\n");
  const owned = runScanner({ [path]: source });
  NodeAssertStrict.equal(owned.status, 0, owned.stderr + owned.stdout);
  NodeAssertStrict.deepEqual(diagnostics(owned), []);
  const mixed = runScanner({ [path]: `${source}\nexport function plain() { return open(); }` });
  NodeAssertStrict.equal(mixed.status, 1, mixed.stderr);
  NodeAssertStrict.deepEqual(diagnostics(mixed), [`${path}:2:socket open`]);
});

// Dropping imported references or accepting an exported helper without callers breaks one half of this proof.
NodeTest.test("traces imported helper aliases and reports an uncalled export as unresolved", { timeout: TEST_TIMEOUT_MS }, () => {
  const helper = "apps/server/open.ts";
  const files = {
    [helper]: 'export function open() { return new WebSocket(url); }',
    [path]: 'import { Effect as Fx } from "effect"; import { open as connect } from "./open.js";\nexport const resource = Fx.acquireRelease(Fx.sync(connect), close);',
  };
  const owned = runScanner(files);
  NodeAssertStrict.equal(owned.status, 0, owned.stderr + owned.stdout);
  NodeAssertStrict.deepEqual(diagnostics(owned), []);
  const unresolved = runScanner({ [helper]: files[helper] });
  NodeAssertStrict.equal(unresolved.status, 1, unresolved.stderr);
  NodeAssertStrict.deepEqual(diagnostics(unresolved), [`${helper}:1:socket open`]);
  NodeAssertStrict.match(unresolved.stdout, /SUMMARY unresolved apps\/server\/open.ts:1:socket open/);
});

// Walking through arbitrary nested callbacks would launder the second timer through acquireRelease.
NodeTest.test("reports delayed acquisition and escaped helper callbacks as unresolved", { timeout: TEST_TIMEOUT_MS }, () => {
  const result = runScanner({ [path]: [
    'import { Effect } from "effect";',
    'function open() { return new WebSocket(url); }',
    'export const resource = Effect.acquireRelease(Effect.sync(() => {',
    '  const timer = setTimeout(() => { setInterval(poll, 1); open(); }, 1);',
    '  return timer;',
    '}), timer => Effect.sync(() => clearTimeout(timer)));',
    'register(open);',
  ].join("\n") });
  NodeAssertStrict.equal(result.status, 1, result.stderr);
  NodeAssertStrict.deepEqual(diagnostics(result), [`${path}:2:socket open`, `${path}:4:timer timer`]);
  NodeAssertStrict.match(result.stdout, /SUMMARY unresolved apps\/server\/plant.ts:4:timer timer/);
  NodeAssertStrict.match(result.stdout, /owned=1 unresolved=2 excluded=0/);
});

// Broadening a runner exclusion by file, name alone, operation or acquisition kind makes this fail.
NodeTest.test("restricts direct runners to the boundary and exact runtime service extraction", { timeout: TEST_TIMEOUT_MS }, () => {
  const runtimePath = "apps/web/src/transport/ws-transport.ts";
  const setup = 'import { ManagedRuntime, Effect } from "effect";\nexport function createWsTransport() { const runtime = ManagedRuntime.make(layer); return runtime.runSync(WsTransportService); }';
  const accepted = runScanner({
    "packages/shared/src/effect/boundary.ts": 'import { Effect } from "effect"; export function runBoundary() { return Effect.runPromise(task); }',
    [runtimePath]: setup,
  });
  NodeAssertStrict.equal(accepted.status, 0, accepted.stderr + accepted.stdout);
  NodeAssertStrict.deepEqual(diagnostics(accepted), []);
  NodeAssertStrict.match(accepted.stdout, /owned=0 unresolved=0 excluded=2/);
  const rejected = runScanner({
    [path]: setup,
    [runtimePath]: `${setup.replace("WsTransportService", "command")}\nexport function ordinary() { return Effect.runPromise(task); }\nexport function socket() { return new WebSocket(url); }`,
    "packages/shared/src/effect/boundary.ts": "export function socket() { return new WebSocket(url); }",
  });
  NodeAssertStrict.equal(rejected.status, 1, rejected.stderr);
  NodeAssertStrict.deepEqual(diagnostics(rejected), [
    `${path}:2:run createWsTransport`, `${runtimePath}:2:run createWsTransport`, `${runtimePath}:3:run ordinary`,
    `${runtimePath}:4:socket socket`, "packages/shared/src/effect/boundary.ts:1:socket socket",
  ]);
});

// Treating a TSX module as wholly React-owned would hide the exported socket helper.
NodeTest.test("recognizes a React paint timer without exempting its mixed module", { timeout: TEST_TIMEOUT_MS }, () => {
  const file = "apps/web/paint.tsx";
  const result = runScanner({ [file]: [
    'import { useEffect as afterPaint } from "react";',
    'export function usePaint() { afterPaint(() => { const timer = setTimeout(paint, 1); return () => clearTimeout(timer); }, []); }',
    'export function openSocket() { return new WebSocket(url); }',
  ].join("\n") });
  NodeAssertStrict.equal(result.status, 1, result.stderr);
  NodeAssertStrict.deepEqual(diagnostics(result), [`${file}:3:socket openSocket`]);
});

// Ignoring property receivers or shorthand values would hide escaped helpers with a separate scoped caller.
NodeTest.test("reports bound and shorthand helper escapes despite a scoped caller", { timeout: TEST_TIMEOUT_MS }, () => {
  const result = runScanner({ [path]: [
    'import { Effect } from "effect";',
    'function bound() { return new WebSocket(url); }',
    'function shorthand() { return new WebSocket(url); }',
    'export const first = Effect.acquireRelease(Effect.sync(bound), close);',
    'export const second = Effect.acquireRelease(Effect.sync(shorthand), close);',
    'export const later = bound.bind(undefined);',
    'export const api = { shorthand };',
  ].join("\n") });
  NodeAssertStrict.equal(result.status, 1, result.stderr);
  NodeAssertStrict.deepEqual(diagnostics(result), [`${path}:2:socket bound`, `${path}:3:socket shorthand`]);
  NodeAssertStrict.match(result.stdout, /owned=0 unresolved=2 excluded=0/);
});

// Losing either synchronous Promise executors or the tryPromise try callback reports a released timer.
for (const acquire of ["Effect.sync(() =>", "Effect.tryPromise({ try: () =>"]) {
  NodeTest.test(`traces a Promise timer into its matching release through ${acquire}`, { timeout: TEST_TIMEOUT_MS }, () => {
    const source = [
      'import { Effect } from "effect";',
      'export const resource = Effect.acquireRelease(',
      `  ${acquire} {`,
      '    let timer;',
      '    const pending = new Promise(resolve => { timer = setTimeout(resolve, 1); });',
      '    return { timer, pending };',
      acquire.includes("tryPromise") ? '  }, catch: error => error }),' : '  }),',
    ].join("\n");
    const owned = runScanner({ [path]: `${source}\n  ({ timer }) => Effect.sync(() => clearTimeout(timer)));` });
    NodeAssertStrict.equal(owned.status, 0, owned.stderr + owned.stdout);
    NodeAssertStrict.deepEqual(diagnostics(owned), []);
    NodeAssertStrict.match(owned.stdout, /owned=1 unresolved=0 excluded=0/);
    const leaking = runScanner({ [path]: `${source}\n);` });
    NodeAssertStrict.equal(leaking.status, 1, leaking.stderr);
    NodeAssertStrict.deepEqual(diagnostics(leaking), [`${path}:5:timer pending`]);
  });
}

// Ignoring registered finalizers rejects the owner; accepting an unrelated finalizer hides the leak.
for (const finalizer of ["Effect.addFinalizer(() =>", "Scope.addFinalizer(scope,"]) {
  NodeTest.test(`requires the acquired timer in the registered ${finalizer} cleanup`, { timeout: TEST_TIMEOUT_MS }, () => {
    const source = [
      'import { Effect, Scope } from "effect";',
      'export const resource = Effect.gen(function* () {',
      '  const timer = setTimeout(flush, 1);',
    ].join("\n");
    const owned = runScanner({ [path]: `${source}\n  yield* ${finalizer} Effect.sync(() => clearTimeout(timer)));\n});` });
    NodeAssertStrict.equal(owned.status, 0, owned.stderr + owned.stdout);
    NodeAssertStrict.deepEqual(diagnostics(owned), []);
    const leaking = runScanner({ [path]: `${source}\n  yield* ${finalizer} Effect.sync(() => clearTimeout(other)));\n});` });
    NodeAssertStrict.equal(leaking.status, 1, leaking.stderr);
    NodeAssertStrict.deepEqual(diagnostics(leaking), [`${path}:3:timer timer`]);
  });
}

// Name matching, dropping a re-export, or ignoring a plain/escaped caller breaks this ownership proof.
NodeTest.test("resolves cross-file helper symbols through re-exports and keeps every production caller", { timeout: TEST_TIMEOUT_MS }, () => {
  const helper = "apps/server/open.ts";
  const files = {
    [helper]: 'export default function open() { return new WebSocket(url); }',
    "apps/server/barrel.ts": 'export { default as connect } from "./open.js";',
    [path]: 'import { Effect } from "effect"; import * as sockets from "./barrel.js";\nexport const resource = Effect.acquireRelease(Effect.tryPromise({ try: () => sockets.connect(), catch: error => error }), close);',
    "apps/server/unrelated.ts": 'function open() {}\nopen();',
    "apps/server/open.test.ts": 'import open from "./open.js"; open();',
  };
  const owned = runScanner(files, { entries: [], testOnly: testOnlyPolicy });
  NodeAssertStrict.equal(owned.status, 0, owned.stderr + owned.stdout);
  NodeAssertStrict.deepEqual(diagnostics(owned), []);
  const plain = runScanner({ ...files, "apps/server/plain.ts": 'import { connect as plain } from "./barrel.js"; plain();' });
  NodeAssertStrict.equal(plain.status, 1, plain.stderr);
  NodeAssertStrict.deepEqual(diagnostics(plain), [`${helper}:1:socket open`]);
  const computed = runScanner({ ...files, "apps/server/plain.ts": 'import * as sockets from "./barrel.js"; sockets["connect"]();' });
  NodeAssertStrict.equal(computed.status, 1, computed.stderr);
  NodeAssertStrict.deepEqual(diagnostics(computed), [`${helper}:1:socket open`]);
  const escaped = runScanner({ ...files, "apps/server/plain.ts": 'import { connect } from "./barrel.js"; register(connect);' });
  NodeAssertStrict.equal(escaped.status, 1, escaped.stderr);
  NodeAssertStrict.deepEqual(diagnostics(escaped), [`${helper}:1:socket open`]);
});

// A path-only or symbol-only exclusion would admit an ordinary boundary in one of these positions.
NodeTest.test("permits only named runtime setup service extraction and rejects ordinary boundaries", { timeout: TEST_TIMEOUT_MS }, () => {
  const runtimePath = "apps/web/src/transport/index.ts";
  const setup = 'import { ManagedRuntime, Effect } from "effect";\nexport function initTransport() { const runtime = ManagedRuntime.make(layer); return runtime.runSync(DesktopPower); }';
  const accepted = runScanner({ [runtimePath]: setup });
  NodeAssertStrict.equal(accepted.status, 0, accepted.stderr + accepted.stdout);
  NodeAssertStrict.deepEqual(diagnostics(accepted), []);
  const rejected = runScanner({ [runtimePath]: `${setup.replace("initTransport", "onMessage")}\nexport function initTransport() { return Effect.runPromise(task); }` });
  NodeAssertStrict.equal(rejected.status, 1, rejected.stderr);
  NodeAssertStrict.deepEqual(diagnostics(rejected), [`${runtimePath}:2:run onMessage`, `${runtimePath}:3:run initTransport`]);
});
