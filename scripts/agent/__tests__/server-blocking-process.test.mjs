/** Production CLI proofs for process operations, bindings and family isolation. */
import * as NodeAssertStrict from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

const cli = NodeURL.fileURLToPath(new URL("../check-server-blocking.mjs", import.meta.url));
const file = "apps/server/src/main.ts";

function scan(source, allowances = {}, json = true) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "server-blocking-process-"));
  const write = (path, content) => {
    const destination = NodePath.join(root, path);
    NodeFS.mkdirSync(NodePath.dirname(destination), { recursive: true });
    NodeFS.writeFileSync(destination, content);
  };
  try {
    write("package.json", '{"type":"module"}');
    write("apps/server/tsconfig.build.json", '{"include":["src/**/*.ts"]}');
    write("scripts/agent/server-blocking/policy.json", JSON.stringify({ allowances }));
    write(file, source);
    const args = [cli, "--root", root];
    if (json) args.push("--json");
    const result = NodeChildProcess.spawnSync(process.execPath, args, { encoding: "utf8", windowsHide: true });
    NodeAssertStrict.equal(result.error, undefined);
    return { status: result.status, report: json ? JSON.parse(result.stdout) : result.stdout };
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
}

for (const [name, declaration, call, operation] of [
  ["bare import", "import { execSync } from 'child_process';", "execSync('a');", "execSync"],
  ["prefixed import", "import { execSync } from 'node:child_process';", "execSync('a');", "execSync"],
  ["aliased import", "import { execSync as run } from 'child_process';", "run('a');", "execSync"],
  ["default import", "import cp from 'child_process';", "cp.execSync('a');", "execSync"],
  ["namespace import", "import * as cp from 'node:child_process';", "cp.execSync('a');", "execSync"],
  ["destructuring", "import cp from 'child_process'; const { execSync: run } = cp;", "run('a');", "execSync"],
  ["const aliases", "import cp from 'child_process'; const other = cp; const run = other.execSync; const again = run;", "again('a');", "execSync"],
  ["literal access", "import cp from 'child_process';", "cp['execSync']('a');", "execSync"],
  ["import equals", "import cp = require('node:child_process');", "cp.execSync('a');", "execSync"],
  ["direct require", "", "require('child_process').execSync('a');", "execSync"],
  ["destructured require", "const { execSync: run } = require('node:child_process');", "run('a');", "execSync"],
  ["module require", "const cp = require('child_process');", "cp.execSync('a');", "execSync"],
  ["direct dynamic import", "", "(await import('child_process')).execSync('a');", "execSync"],
  ["destructured dynamic import", "const { execSync: run } = await import('node:child_process');", "run('a');", "execSync"],
  ["module dynamic import", "const cp = await import('child_process');", "cp.execSync('a');", "execSync"],
  ["execFileSync", "import { execFileSync } from 'child_process';", "execFileSync('a');", "execFileSync"],
  ["spawnSync", "import { spawnSync } from 'node:child_process';", "spawnSync('a');", "spawnSync"],
  ["global spawnSync", "", "Bun.spawnSync(['a']);", "Bun.spawnSync"],
  ["global sleepSync", "", "Bun.sleepSync(1);", "Bun.sleepSync"],
  ["global kill", "", "process.kill(123);", "process.kill"],
  ["global member const alias", "const stop = process.kill;", "stop(123);", "process.kill"],
  ["global wait", "", "Atomics.wait(array, 0, 0);", "Atomics.wait"],
  ["Bun named import", "import { spawnSync } from 'bun';", "spawnSync(['a']);", "Bun.spawnSync"],
  ["Bun namespace import", "import * as runtime from 'bun';", "runtime.sleepSync(1);", "Bun.sleepSync"],
  ["Bun require", "const { spawnSync: run } = require('bun');", "run(['a']);", "Bun.spawnSync"],
  ["Bun dynamic import", "const runtime = await import('bun');", "runtime.sleepSync(1);", "Bun.sleepSync"],
  ["process default import", "import proc from 'process';", "proc.kill(123);", "process.kill"],
  ["process namespace import", "import * as proc from 'node:process';", "proc.kill(123);", "process.kill"],
  ["process named import", "import { kill as stop } from 'process';", "stop(123);", "process.kill"],
  ["global destructuring", "const { kill: stop } = process;", "stop(123);", "process.kill"],
]) {
  NodeTest.test(`${name} counts one process invocation at its exact location`, () => {
    const { status, report } = scan(`${declaration}\n  ${call}`);
    NodeAssertStrict.equal(status, 1);
    NodeAssertStrict.deepEqual(report.findings, [{ family: "process", operation, file, line: 2, column: 3 }]);
    NodeAssertStrict.deepEqual(report.diagnostics, []);
    NodeAssertStrict.deepEqual(report.familyInvocationTotals, { filesystem: 0, process: 1, helper: 0, sqliteImport: 0 });
  });
}

for (const runtime of ["process", "Bun", "Atomics"]) {
  for (const [name, source] of [
    ["default parameter", `function sample(runtime = ${runtime}) {}`],
    ["dependency object", `deps({ ${runtime} });`],
  ]) {
    NodeTest.test(`${runtime} as a whole runtime ${name} produces no finding or diagnostic`, () => {
      const { status, report } = scan(source);
      NodeAssertStrict.equal(status, 0);
      NodeAssertStrict.deepEqual(report.findings, []);
      NodeAssertStrict.deepEqual(report.diagnostics, []);
    });
  }
}

NodeTest.test("locals and parameters shadow all global process objects", () => {
  const { status, report } = scan([
    "function local() { const process = { kill() {} }; process.kill(); }",
    "function nested(process: any, Bun: any, Atomics: any) { process.kill(); Bun.spawnSync(); Bun.sleepSync(); Atomics.wait(); }",
    "function runtime() { const Bun = { spawnSync() {} }; Bun.spawnSync(); }",
    "function atomics() { const Atomics = { wait() {} }; Atomics.wait(); }",
  ].join("\n"));
  NodeAssertStrict.equal(status, 0);
  NodeAssertStrict.deepEqual(report.findings, []);
  NodeAssertStrict.deepEqual(report.diagnostics, []);
});

NodeTest.test("asynchronous child-process, Bun and Atomics APIs count zero", () => {
  const { status, report } = scan([
    "import cp, { exec, execFile, spawn, fork } from 'node:child_process';",
    "import { spawn as bunSpawn, sleep } from 'bun';",
    "exec('a'); execFile('a'); spawn('a'); fork('a');",
    "cp.exec('a'); cp.execFile('a'); cp.spawn('a'); cp.fork('a');",
    "Bun.spawn(['a']); Bun.sleep(1); Atomics.waitAsync(array, 0, 0);",
    "bunSpawn(['a']); sleep(1);",
  ].join("\n"));
  NodeAssertStrict.equal(status, 0);
  NodeAssertStrict.deepEqual(report.findings, []);
  NodeAssertStrict.deepEqual(report.diagnostics, []);
  NodeAssertStrict.deepEqual(report.files, [{ file, counts: { filesystem: {}, process: {}, helper: {}, sqliteImport: {} } }]);
});

for (const [name, source, message] of [
  ["escaping reference", "consume(Bun.spawnSync);", /^Escaping reference:/],
  ["escaping process member argument", "register(process.kill);", /^Escaping reference:/],
  ["escaping process member property", "deps({ kill: process.kill });", /^Escaping reference:/],
  ["escaping required process module", 'const NodeProcess = require("node:process"); use(NodeProcess);', /^Escaping reference:/],
  ["nonliteral property", "Bun[key]();", /^Nonliteral computed binding:/],
  ["prefixed re-export", "export { spawnSync } from 'bun';", /^Unsupported re-export:/],
]) {
  NodeTest.test(`${name} produces an inspection diagnostic for process bindings`, () => {
    const { status, report } = scan(source);
    NodeAssertStrict.equal(status, 2);
    NodeAssertStrict.deepEqual(report.findings, []);
    NodeAssertStrict.equal(report.diagnostics.length, 1);
    NodeAssertStrict.equal(report.diagnostics[0].category, "inspection");
    NodeAssertStrict.equal(report.diagnostics[0].file, file);
    NodeAssertStrict.equal(report.diagnostics[0].line, 1);
    NodeAssertStrict.match(report.diagnostics[0].message, message);
  });
}

NodeTest.test("filesystem allowances cannot absorb process invocations", () => {
  const { status, report } = scan("process.kill(123);", { filesystem: { [file]: { readFileSync: { count: 1, reason: "reviewed read" } } } });
  NodeAssertStrict.equal(status, 1);
  NodeAssertStrict.deepEqual(report.diagnostics, []);
  NodeAssertStrict.deepEqual(report.violations, [
    { category: "increase", family: "process", file, operation: "process.kill", actual: 1, allowance: 0, reason: "No allowance", calls: [{ line: 1, column: 1 }] },
    { category: "stale-allowance", family: "filesystem", file, operation: "readFileSync", actual: 0, allowance: 1, reason: "reviewed read", calls: [] },
  ]);
});

NodeTest.test("a filesystem operation in a process allowance is malformed policy", () => {
  const { status, report } = scan("export {};", { process: { [file]: { readFileSync: { count: 1, reason: "wrong family" } } } });
  NodeAssertStrict.equal(status, 2);
  NodeAssertStrict.deepEqual(report.diagnostics, [{ category: "policy", file: "scripts/agent/server-blocking/policy.json", message: `Invalid allowance: process ${file} readFileSync` }]);
});

NodeTest.test("process allowances match exact invocation counts and text shows both families", () => {
  const allowances = { process: { [file]: { "Bun.spawnSync": { count: 2, reason: "reviewed spawns" } } } };
  const source = "Bun.spawnSync(['a']);\nBun.spawnSync(['b']);";
  const json = scan(source, allowances);
  NodeAssertStrict.equal(json.status, 0);
  NodeAssertStrict.deepEqual(json.report.findings, [
    { family: "process", operation: "Bun.spawnSync", file, line: 1, column: 1 },
    { family: "process", operation: "Bun.spawnSync", file, line: 2, column: 1 },
  ]);
  NodeAssertStrict.deepEqual(json.report.violations, []);
  NodeAssertStrict.deepEqual(json.report.diagnostics, []);
  const text = scan(source, allowances, false);
  NodeAssertStrict.equal(text.status, 0);
  NodeAssertStrict.match(text.report, /main.ts  filesystem 0  process 2 \(Bun.spawnSync 2\)/);
  NodeAssertStrict.match(text.report, /Per-family invocation totals \(not unique runtime operations\): filesystem 0, process 2/);
});
