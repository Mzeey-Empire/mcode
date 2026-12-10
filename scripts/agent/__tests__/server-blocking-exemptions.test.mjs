/** Production CLI proofs for reviewed execution exemptions and exclusive ownership. */
import * as NodeAssertStrict from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

const cli = NodeURL.fileURLToPath(new URL("../check-server-blocking.mjs", import.meta.url));
const main = "apps/server/src/main.ts";
const worker = "apps/server/src/worker.ts";
const task = "apps/server/src/task.ts";
const blocking = "import { readFileSync } from 'node:fs';\nreadFileSync('never executed');";
const exemption = { path: task, class: "worker", reason: "off serving thread", evidence: "owned exclusively by worker entry" };
const policy = {
  allowances: {},
  servingEntries: [{ path: main, reason: "serves requests" }],
  workerEntries: [{ path: worker, kind: "worker", reason: "worker entry" }],
  exemptions: [exemption],
};
const sources = { [main]: "export {};", [worker]: "import './task';", [task]: blocking };

function scan(sourceFiles = sources, reviewedPolicy = policy, json = true) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "server-blocking-exemptions-"));
  const write = (path, content) => {
    const destination = NodePath.join(root, path);
    NodeFS.mkdirSync(NodePath.dirname(destination), { recursive: true });
    NodeFS.writeFileSync(destination, content);
  };
  try {
    write("package.json", '{"type":"module"}');
    write("apps/server/tsconfig.build.json", '{"compilerOptions":{"moduleResolution":"bundler","module":"ESNext"},"include":["src/**/*.ts"]}');
    write("scripts/agent/server-blocking/policy.json", JSON.stringify(reviewedPolicy));
    for (const [path, content] of Object.entries(sourceFiles)) write(path, content);
    const args = [cli, "--root", root];
    if (json) args.push("--json");
    const result = NodeChildProcess.spawnSync(process.execPath, args, { encoding: "utf8", windowsHide: true });
    NodeAssertStrict.equal(result.error, undefined);
    return { status: result.status, report: json ? JSON.parse(result.stdout) : result.stdout };
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
}

for (const kind of ["worker", "child"]) {
  NodeTest.test(`${kind}-only listed module is exempt while an unlisted module stays counted`, () => {
    const result = scan({ ...sources, [main]: blocking, [worker]: "import './task';\n" + blocking }, {
      ...policy,
      workerEntries: [{ path: worker, kind, reason: "separate execution entry" }],
      exemptions: [{ ...exemption, class: kind }],
      allowances: { filesystem: {
        [main]: { readFileSync: { count: 1, reason: "existing serving call" } },
        [worker]: { readFileSync: { count: 1, reason: "unlisted worker remains counted" } },
      } },
    });
    NodeAssertStrict.equal(result.status, 0);
    NodeAssertStrict.equal(result.report.scannedFileTotal, 2);
    NodeAssertStrict.equal(result.report.exemptFileTotal, 1);
    NodeAssertStrict.deepEqual(result.report.exemptFiles, [task]);
    NodeAssertStrict.deepEqual(result.report.files.map((row) => row.file), [main, worker]);
    NodeAssertStrict.deepEqual(result.report.findings, [
      { family: "filesystem", operation: "readFileSync", file: main, line: 2, column: 1 },
      { family: "filesystem", operation: "readFileSync", file: worker, line: 3, column: 1 },
    ]);
    NodeAssertStrict.deepEqual(result.report.diagnostics, []);
  });
}

NodeTest.test("each direct serving importer defeats a transitive worker exemption and names its location", () => {
  const bridge = "apps/server/src/bridge.ts";
  const result = scan({ ...sources, [main]: "import './bridge';\nimport './task';", [bridge]: "export * from './task';" });
  NodeAssertStrict.equal(result.status, 2);
  NodeAssertStrict.equal(result.report.exemptFileTotal, 0);
  NodeAssertStrict.deepEqual(result.report.findings, [
    { family: "filesystem", operation: "readFileSync", file: task, line: 2, column: 1 },
  ]);
  NodeAssertStrict.deepEqual(result.report.diagnostics.map(({ category, file, line }) => ({ category, file, line })), [
    { category: "inspection", file: bridge, line: 1 },
    { category: "inspection", file: main, line: 2 },
  ]);
  for (const diagnostic of result.report.diagnostics) NodeAssertStrict.match(diagnostic.message, /Serving dependency imports exempt worker file: apps\/server\/src\/task.ts/);
});

NodeTest.test("unreached worker evidence fails and leaves calls counted", () => {
  const result = scan({ ...sources, [worker]: "export {};" });
  NodeAssertStrict.equal(result.status, 2);
  NodeAssertStrict.equal(result.report.exemptFileTotal, 0);
  NodeAssertStrict.equal(result.report.findings.length, 1);
  NodeAssertStrict.equal(result.report.diagnostics.length, 1);
  NodeAssertStrict.equal(result.report.diagnostics[0].category, "inspection");
  NodeAssertStrict.match(result.report.diagnostics[0].message, /evidence does not hold/);
});

NodeTest.test("runtime import forms traverse worker graphs but type-only imports do not create serving edges", () => {
  const bridge = "apps/server/src/bridge.ts";
  const result = scan({ ...sources,
    [main]: "import type { T } from './task';\nexport { type T } from './task';",
    [worker]: "import('./bridge');",
    [bridge]: "const task = require('./task');",
    [task]: blocking + "\nexport type T = string;",
  });
  NodeAssertStrict.equal(result.status, 0);
  NodeAssertStrict.deepEqual(result.report.exemptFiles, [task]);
  NodeAssertStrict.deepEqual(result.report.findings, []);
  NodeAssertStrict.deepEqual(result.report.diagnostics, []);
});

for (const name of ["startup", "shutdown", "worker"]) {
  NodeTest.test(`${name} filename alone never exempts serving code`, () => {
    const named = `apps/server/src/${name}.ts`;
    const result = scan({ [main]: `import './${name}';`, [named]: blocking }, { allowances: {} });
    NodeAssertStrict.equal(result.status, 1);
    NodeAssertStrict.equal(result.report.exemptFileTotal, 0);
    NodeAssertStrict.deepEqual(result.report.findings, [
      { family: "filesystem", operation: "readFileSync", file: named, line: 2, column: 1 },
    ]);
  });
}

for (const executionClass of ["startup", "shutdown"]) {
  NodeTest.test(`${executionClass} reviewed evidence skips all families and makes allowances stale`, () => {
    const result = scan({ [main]: blocking, [task]: `${blocking}\nimport 'bun:sqlite';\nprocess.kill(123);\nexport function load() {}\nload();` }, {
      allowances: { filesystem: { [task]: { readFileSync: { count: 1, reason: "old call" } } } },
      helpers: [{ file: task, symbol: "load", reason: "audited helper" }],
      exemptions: [{ ...exemption, class: executionClass }],
    });
    NodeAssertStrict.equal(result.status, 1);
    NodeAssertStrict.equal(result.report.scannedFileTotal, 1);
    NodeAssertStrict.deepEqual(result.report.exemptFiles, [task]);
    NodeAssertStrict.deepEqual(result.report.familyInvocationTotals, { filesystem: 1, process: 0, helper: 0, sqliteImport: 0 });
    NodeAssertStrict.deepEqual(result.report.violations.map(({ category, file, actual }) => ({ category, file, actual })), [
      { category: "increase", file: main, actual: 1 },
      { category: "stale-allowance", file: task, actual: 0 },
    ]);
    NodeAssertStrict.deepEqual(result.report.diagnostics, []);
  });
}

const malformed = [];
for (const field of ["path", "class", "reason", "evidence"]) {
  const missing = { ...exemption };
  delete missing[field];
  malformed.push([`missing ${field}`, { ...policy, exemptions: [missing] }]);
  malformed.push([`blank ${field}`, { ...policy, exemptions: [{ ...exemption, [field]: " " }] }]);
}
for (const path of ["apps/server/src", "apps/server/src/*.ts", "packages/unscanned.ts"]) {
  malformed.push([`non-file exemption ${path}`, { ...policy, exemptions: [{ ...exemption, path }] }]);
}
malformed.push(["unknown execution class", { ...policy, exemptions: [{ ...exemption, class: "background" }] }]);
for (const list of ["servingEntries", "workerEntries"]) {
  malformed.push([`missing ${list}`, { ...policy, [list]: undefined }]);
  malformed.push([`unscanned ${list}`, { ...policy, [list]: [{ path: "missing.ts", reason: "entry", ...(list === "workerEntries" && { kind: "worker" }) }] }]);
}
for (const [name, reviewedPolicy] of malformed) {
  NodeTest.test(`${name} is a malformed-policy diagnostic`, () => {
    const result = scan(sources, reviewedPolicy);
    NodeAssertStrict.equal(result.status, 2);
    NodeAssertStrict.equal(result.report.exemptFileTotal, 0);
    NodeAssertStrict.equal(result.report.findings.length, 1);
    NodeAssertStrict.ok(result.report.diagnostics.length >= 1);
    for (const diagnostic of result.report.diagnostics) {
      NodeAssertStrict.equal(diagnostic.category, "policy");
      NodeAssertStrict.equal(diagnostic.file, "scripts/agent/server-blocking/policy.json");
    }
  });
}

NodeTest.test("text reports show exemption totals and help documents policy entry lists", () => {
  const result = scan(sources, policy, false);
  NodeAssertStrict.equal(result.status, 0);
  NodeAssertStrict.match(result.report, /Scanned files: 2\nExempt files: 1/);
  const help = NodeChildProcess.spawnSync(process.execPath, [cli, "--help"], { encoding: "utf8", windowsHide: true });
  NodeAssertStrict.equal(help.status, 0);
  for (const field of ["servingEntries", "workerEntries", "exemptions", "evidence"]) NodeAssertStrict.ok(help.stdout.includes(field));
});
