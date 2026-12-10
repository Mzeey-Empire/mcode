/** Production CLI proofs that execution and database boundaries do not leak across families. */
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
const caller = "apps/server/src/caller.ts";
const helper = "apps/server/src/helper.ts";

function scan(sources, policy) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "server-blocking-cross-family-"));
  const write = (file, content) => {
    const destination = NodePath.join(root, file);
    NodeFS.mkdirSync(NodePath.dirname(destination), { recursive: true });
    NodeFS.writeFileSync(destination, content);
  };
  try {
    write("package.json", '{"type":"module"}');
    write("apps/server/tsconfig.build.json", '{"compilerOptions":{"moduleResolution":"bundler","module":"ESNext"},"include":["src/**/*.ts"]}');
    write("scripts/agent/server-blocking/policy.json", JSON.stringify(policy));
    for (const [file, content] of Object.entries(sources)) write(file, content);
    const result = NodeChildProcess.spawnSync(process.execPath, [cli, "--root", root, "--json"], { encoding: "utf8", windowsHide: true });
    NodeAssertStrict.equal(result.error, undefined);
    return { status: result.status, report: JSON.parse(result.stdout) };
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
}

NodeTest.test("worker helper registration counts unlisted callers and rejects a serving import of its exempt implementation", () => {
  const sources = {
    [main]: "export {};",
    [worker]: "import './caller';",
    [caller]: "import { load } from './helper';\nload();",
    [helper]: "import { readFileSync } from 'node:fs';\nexport function load() { readFileSync('never executed'); }",
  };
  const policy = {
    allowances: { helper: { [caller]: { [`${helper}#load`]: { count: 1, reason: "reviewed worker caller" } } } },
    helpers: [{ file: helper, symbol: "load", reason: "synchronous read" }],
    servingEntries: [{ path: main, reason: "serving entry" }],
    workerEntries: [{ path: worker, kind: "worker", reason: "separate worker entry" }],
    exemptions: [{ path: helper, class: "worker", reason: "worker-owned implementation", evidence: "only worker imports it" }],
  };
  const isolated = scan(sources, policy);
  NodeAssertStrict.equal(isolated.status, 0);
  NodeAssertStrict.equal(isolated.report.scannedFileTotal, 3);
  NodeAssertStrict.deepEqual(isolated.report.exemptFiles, [helper]);
  NodeAssertStrict.deepEqual(isolated.report.findings, [
    { family: "helper", operation: `${helper}#load`, file: caller, line: 2, column: 1 },
  ]);
  NodeAssertStrict.deepEqual(isolated.report.diagnostics, []);
  NodeAssertStrict.deepEqual(isolated.report.violations, []);

  const shared = scan({ ...sources, [main]: "import './helper';" }, policy);
  NodeAssertStrict.equal(shared.status, 2);
  NodeAssertStrict.deepEqual(shared.report.exemptFiles, []);
  NodeAssertStrict.deepEqual(shared.report.findings, [
    { family: "helper", operation: `${helper}#load`, file: caller, line: 2, column: 1 },
    { family: "filesystem", operation: "readFileSync", file: helper, line: 2, column: 26 },
  ]);
  NodeAssertStrict.deepEqual(shared.report.diagnostics.map(({ category, file, line, message }) => ({ category, file, line, message })), [
    { category: "inspection", file: main, line: 1, message: `Serving dependency imports exempt worker file: ${helper}` },
  ]);
  NodeAssertStrict.deepEqual(shared.report.violations.map(({ category, family, actual, allowance }) => ({ category, family, actual, allowance })), [
    { category: "increase", family: "filesystem", actual: 1, allowance: 0 },
  ]);
});

NodeTest.test("database boundary exempts SQLite imports while its process calls remain counted", () => {
  const result = scan({ [main]: "import 'bun:sqlite';\nprocess.kill(123);" }, {
    allowances: {},
    databaseBoundary: [{ path: main, reason: "connection factory" }],
  });
  NodeAssertStrict.equal(result.status, 1);
  NodeAssertStrict.deepEqual(result.report.findings, [
    { family: "sqliteImport", operation: "bun:sqlite:value", file: main, line: 1, column: 1 },
    { family: "process", operation: "process.kill", file: main, line: 2, column: 1 },
  ]);
  NodeAssertStrict.deepEqual(result.report.violations.map(({ category, family, operation, actual, allowance }) => ({ category, family, operation, actual, allowance })), [
    { category: "increase", family: "process", operation: "process.kill", actual: 1, allowance: 0 },
  ]);
  NodeAssertStrict.deepEqual(result.report.diagnostics, []);
});
