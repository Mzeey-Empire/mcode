/** End-to-end reviewed policy validation and exact budget comparison checks. */
import * as NodeAssertStrict from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

const cli = NodeURL.fileURLToPath(new URL("../check-server-blocking.mjs", import.meta.url));
const sourceFile = "apps/server/src/read.ts";
const readSource = "import { readFileSync } from 'fs';\nreadFileSync('a');";

function scan(policy, sources = { [sourceFile]: readSource }, json = true) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "server-blocking-policy-"));
  const write = (file, content) => {
    const destination = NodePath.join(root, file);
    NodeFS.mkdirSync(NodePath.dirname(destination), { recursive: true });
    NodeFS.writeFileSync(destination, content);
  };
  try {
    write("package.json", '{"type":"module"}');
    write("apps/server/tsconfig.json", '{"include":["src/**/*.ts"]}');
    write("apps/server/tsconfig.build.json", '{"extends":"./tsconfig.json"}');
    if (policy !== undefined) write("scripts/agent/server-blocking/policy.json", typeof policy === "string" ? policy : JSON.stringify(policy));
    for (const [file, source] of Object.entries(sources)) write(file, source);
    const args = [cli, "--root", root];
    if (json) args.push("--json");
    const result = NodeChildProcess.spawnSync(process.execPath, args, { encoding: "utf8", windowsHide: true });
    NodeAssertStrict.equal(result.error, undefined);
    return { status: result.status, report: json ? JSON.parse(result.stdout) : result.stdout };
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
}

function policyFor(count, file = sourceFile, operation = "readFileSync") {
  return { allowances: { filesystem: { [file]: { [operation]: { count, reason: "reviewed synchronous read" } } } } };
}

NodeTest.test("a missing operation allowance means zero", () => {
  const { status, report } = scan({ allowances: {} });
  NodeAssertStrict.equal(status, 1);
  NodeAssertStrict.deepEqual(report.violations, [{ category: "increase", family: "filesystem", file: sourceFile, operation: "readFileSync", actual: 1, allowance: 0, reason: "No allowance", calls: [{ line: 2, column: 1 }] }]);
});

for (const [name, policy] of [
  ["blank reason", { allowances: { filesystem: { [sourceFile]: { readFileSync: { count: 1, reason: "  " } } } } }],
  ["zero count", policyFor(0)],
  ["negative count", policyFor(-1)],
  ["fractional count", policyFor(1.5)],
  ["unknown top-level key", { allowances: {}, unknown: {} }],
  ["unknown family", { allowances: { unknown: {} } }],
  ["unknown operation", policyFor(1, sourceFile, "bogusSync")],
  ["unknown allowance key", { allowances: { filesystem: { [sourceFile]: { readFileSync: { count: 1, reason: "read", extra: true } } } } }],
  ["array shape", { allowances: [] }],
  ["unnormalized path", policyFor(1, "apps/server/src/../read.ts")],
  ["invalid JSON", "{"],
  ["missing policy", undefined],
]) {
  NodeTest.test(`${name} is a policy diagnostic with exit 2`, () => {
    const { status, report } = scan(policy);
    NodeAssertStrict.equal(status, 2);
    NodeAssertStrict.equal(report.diagnostics.length, 1);
    NodeAssertStrict.equal(report.diagnostics[0].category, "policy");
    NodeAssertStrict.equal(report.diagnostics[0].file, "scripts/agent/server-blocking/policy.json");
  });
}

for (const [name, count, source, category, actual, calls] of [
  ["above allowance", 1, `${readSource}\nreadFileSync('b');`, "increase", 2, [{ line: 2, column: 1 }, { line: 3, column: 1 }]],
  ["below allowance", 2, readSource, "stale-allowance", 1, [{ line: 2, column: 1 }]],
  ["unused positive allowance", 1, "export {};", "stale-allowance", 0, []],
]) {
  NodeTest.test(`${name} fails with counts, reason and all available locations`, () => {
    const { status, report } = scan(policyFor(count), { [sourceFile]: source });
    NodeAssertStrict.equal(status, 1);
    NodeAssertStrict.deepEqual(report.diagnostics, []);
    NodeAssertStrict.deepEqual(report.violations, [{ category, family: "filesystem", file: sourceFile, operation: "readFileSync", actual, allowance: count, reason: "reviewed synchronous read", calls }]);
  });
}

NodeTest.test("an allowance for a removed file fails even with other scanned files", () => {
  const { status, report } = scan(policyFor(1), { "apps/server/src/other.ts": "export {};" });
  NodeAssertStrict.equal(status, 1);
  NodeAssertStrict.deepEqual(report.violations, [{ category: "removed-file", family: "filesystem", file: sourceFile, operation: "readFileSync", actual: 0, allowance: 1, reason: "reviewed synchronous read", calls: [] }]);
});

NodeTest.test("renaming source passes only when its allowance moves unchanged", () => {
  const renamed = "apps/server/src/renamed.ts";
  const moved = scan(policyFor(1, renamed), { [renamed]: readSource });
  NodeAssertStrict.equal(moved.status, 0);
  NodeAssertStrict.deepEqual(moved.report.violations, []);
  const unmoved = scan(policyFor(1), { [renamed]: readSource });
  NodeAssertStrict.equal(unmoved.status, 1);
  NodeAssertStrict.deepEqual(unmoved.report.violations.map(({ category, file, operation, actual, allowance, reason }) => ({ category, file, operation, actual, allowance, reason })), [
    { category: "removed-file", file: sourceFile, operation: "readFileSync", actual: 0, allowance: 1, reason: "reviewed synchronous read" },
    { category: "increase", file: renamed, operation: "readFileSync", actual: 1, allowance: 0, reason: "No allowance" },
  ]);
});

NodeTest.test("allowances cannot transfer between operations", () => {
  const { status, report } = scan(policyFor(1, sourceFile, "writeFileSync"));
  NodeAssertStrict.equal(status, 1);
  NodeAssertStrict.deepEqual(report.violations.map(({ operation, actual, allowance }) => ({ operation, actual, allowance })), [
    { operation: "readFileSync", actual: 1, allowance: 0 },
    { operation: "writeFileSync", actual: 0, allowance: 1 },
  ]);
});

NodeTest.test("text report separates diagnostics and violations and labels invocation totals", () => {
  const { status, report } = scan(undefined, { [sourceFile]: readSource, "apps/server/src/zero.ts": "export {};" }, false);
  NodeAssertStrict.equal(status, 2);
  NodeAssertStrict.match(report, /^Scanned files: 2\nExempt files: 0\n/);
  NodeAssertStrict.match(report, /apps\/server\/src\/read.ts  filesystem 1 \(readFileSync 1\)  process 0  helper 0  sqliteImport 0\n/);
  NodeAssertStrict.match(report, /apps\/server\/src\/zero.ts  filesystem 0  process 0  helper 0  sqliteImport 0\n/);
  NodeAssertStrict.match(report, /Per-family invocation totals \(not unique runtime operations\): filesystem 1, process 0, helper 0, sqliteImport 0\n/);
  NodeAssertStrict.match(report, /Budget violations:\n.*read.ts:2:1 filesystem readFileSync: actual 1, allowance 0; No allowance/);
  NodeAssertStrict.match(report, /\nDiagnostics:\npolicy: scripts\/agent\/server-blocking\/policy.json Cannot read policy:/);
});
