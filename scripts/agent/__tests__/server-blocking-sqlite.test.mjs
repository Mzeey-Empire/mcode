/** Production CLI proofs for SQLite import counts and the reviewed database boundary. */
import * as NodeAssertStrict from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

const cli = NodeURL.fileURLToPath(new URL("../check-server-blocking.mjs", import.meta.url));
const file = "apps/server/src/main.ts";
const boundary = [{ path: file, reason: "reviewed database entry" }];

function scan(source, policy = { allowances: {} }, json = true) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "server-blocking-sqlite-"));
  const write = (path, content) => {
    const destination = NodePath.join(root, path);
    NodeFS.mkdirSync(NodePath.dirname(destination), { recursive: true });
    NodeFS.writeFileSync(destination, content);
  };
  try {
    write("package.json", '{"type":"module"}');
    write("apps/server/tsconfig.build.json", '{"include":["src/**/*.ts"]}');
    write("scripts/agent/server-blocking/policy.json", JSON.stringify(policy));
    write(file, source);
    write("packages/unreachable/store.ts", "export {};");
    const args = [cli, "--root", root];
    if (json) args.push("--json");
    const result = NodeChildProcess.spawnSync(process.execPath, args, { encoding: "utf8", windowsHide: true });
    NodeAssertStrict.equal(result.error, undefined);
    return { status: result.status, report: json ? JSON.parse(result.stdout) : result.stdout };
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
}

for (const [name, declaration, operation] of [
  ["value import", "import { Database } from 'bun:sqlite';", "bun:sqlite:value"],
  ["type import", "import type { Database } from 'node:sqlite';", "node:sqlite:type-only"],
  ["all named types", "import { type A, type B } from 'better-sqlite3';", "better-sqlite3:type-only"],
  ["value re-export", "export { Database, Statement } from 'sqlite3';", "sqlite3:value"],
  ["type re-export", "export type { Database } from 'drizzle-orm/bun-sqlite';", "drizzle-orm/bun-sqlite:type-only"],
  ["dynamic import", "import('drizzle-orm/sqlite-core');", "drizzle-orm/sqlite-core:value"],
  ["literal require", "require('drizzle-orm/better-sqlite3');", "drizzle-orm/better-sqlite3:value"],
  ["three bindings", "import { A, B, C } from 'drizzle-orm/sqlite-proxy';", "drizzle-orm/sqlite-proxy:value"],
  ["import equals", "import sqlite = require('bun:sqlite');", "bun:sqlite:value"],
  ["type import equals", "import type sqlite = require('node:sqlite');", "node:sqlite:type-only"],
  ["mixed named import", "import { type A, B } from 'sqlite3';", "sqlite3:value"],
  ["default and named types", "import Database, { type A } from 'better-sqlite3';", "better-sqlite3:value"],
  ["side effect import", "import 'bun:sqlite';", "bun:sqlite:value"],
  ["star re-export", "export * from 'node:sqlite';", "node:sqlite:value"],
]) {
  NodeTest.test(`${name} counts one SQLite declaration or expression at its location`, () => {
    const { status, report } = scan(`// fixture must never execute\n  ${declaration}`);
    NodeAssertStrict.equal(status, 1);
    NodeAssertStrict.deepEqual(report.findings, [{ family: "sqliteImport", operation, file, line: 2, column: 3 }]);
    NodeAssertStrict.deepEqual(report.diagnostics, []);
    NodeAssertStrict.deepEqual(report.familyInvocationTotals, { filesystem: 0, process: 0, helper: 0, sqliteImport: 1 });
    NodeAssertStrict.deepEqual(report.violations, [{ category: "increase", family: "sqliteImport", file, operation, actual: 1, allowance: 0, reason: "No allowance", calls: [{ line: 2, column: 3 }] }]);
  });
}

NodeTest.test("SQLite allowances match exact counts separately for value and type-only imports", () => {
  const policy = { allowances: { sqliteImport: { [file]: { "bun:sqlite:value": { count: 1, reason: "reviewed import" } } } } };
  const matching = scan("import { Database } from 'bun:sqlite';", policy);
  NodeAssertStrict.equal(matching.status, 0);
  NodeAssertStrict.deepEqual(matching.report.diagnostics, []);
  NodeAssertStrict.deepEqual(matching.report.violations, []);
  const changed = scan("import type { Database } from 'bun:sqlite';", policy);
  NodeAssertStrict.equal(changed.status, 1);
  NodeAssertStrict.deepEqual(changed.report.violations.map(({ category, operation, actual, allowance }) => ({ category, operation, actual, allowance })), [
    { category: "increase", operation: "bun:sqlite:type-only", actual: 1, allowance: 0 },
    { category: "stale-allowance", operation: "bun:sqlite:value", actual: 0, allowance: 1 },
  ]);
});

NodeTest.test("the database boundary exempts SQLite imports while filesystem and process calls still fail", () => {
  const source = "import { Database } from 'bun:sqlite';\nimport { readFileSync } from 'node:fs';\nreadFileSync('never executed');\nprocess.kill(123);";
  const policy = { allowances: {}, databaseBoundary: boundary };
  const { status, report } = scan(source, policy);
  NodeAssertStrict.equal(status, 1);
  NodeAssertStrict.deepEqual(report.diagnostics, []);
  NodeAssertStrict.deepEqual(report.findings, [
    { family: "sqliteImport", operation: "bun:sqlite:value", file, line: 1, column: 1 },
    { family: "filesystem", operation: "readFileSync", file, line: 3, column: 1 },
    { family: "process", operation: "process.kill", file, line: 4, column: 1 },
  ]);
  NodeAssertStrict.deepEqual(report.violations, [
    { category: "increase", family: "process", file, operation: "process.kill", actual: 1, allowance: 0, reason: "No allowance", calls: [{ line: 4, column: 1 }] },
    { category: "increase", family: "filesystem", file, operation: "readFileSync", actual: 1, allowance: 0, reason: "No allowance", calls: [{ line: 3, column: 1 }] },
  ]);
  NodeAssertStrict.deepEqual(report.files[0].databaseBoundary, { reason: "reviewed database entry" });
  const allowed = scan("import type { Database } from 'bun:sqlite';", policy, false);
  NodeAssertStrict.equal(allowed.status, 0);
  NodeAssertStrict.match(allowed.report, /sqliteImport 1 \(bun:sqlite:type-only 1\) boundary \(reviewed database entry\)/);
});

NodeTest.test("an injected database handle has zero imports and reports the reader-pool audit limitation", () => {
  const source = "export function store(db: any) { return db.select().from('messages'); }";
  const { status, report } = scan(source);
  NodeAssertStrict.equal(status, 0);
  NodeAssertStrict.deepEqual(report.findings, []);
  NodeAssertStrict.equal(report.familyInvocationTotals.sqliteImport, 0);
  NodeAssertStrict.deepEqual(report.files[0].counts.sqliteImport, {});
  NodeAssertStrict.deepEqual(report.violations, []);
  NodeAssertStrict.deepEqual(report.diagnostics, []);
  const limitation = /Zero SQLite imports outside the boundary is not evidence that no serving SQL runs; injected database handles and Drizzle stores need the reader-pool audit, not this check/;
  NodeAssertStrict.match(report.auditLimitation, limitation);
  NodeAssertStrict.match(scan(source, { allowances: {} }, false).report, limitation);
  const help = NodeChildProcess.spawnSync(process.execPath, [cli, "--help"], { encoding: "utf8", windowsHide: true });
  NodeAssertStrict.equal(help.status, 0);
  NodeAssertStrict.match(help.stdout, limitation);
});

for (const [name, databaseBoundary, allowances, message] of [
  ["directory path", [{ path: "apps/server/src", reason: "directory" }], {}, /must name a scanned file/],
  ["unscanned path", [{ path: "packages/unreachable/store.ts", reason: "not reached" }], {}, /must name a scanned file/],
  ["blank reason", [{ path: file, reason: " " }], {}, /Invalid database boundary entry/],
  ["duplicate entry", [...boundary, ...boundary], {}, /Duplicate database boundary entry/],
  ["SQLite allowance inside boundary", boundary, { sqliteImport: { [file]: { "bun:sqlite:value": { count: 1, reason: "redundant" } } } }, /SQLite allowance for database boundary file/],
]) {
  NodeTest.test(`${name} is a policy diagnostic with exit 2`, () => {
    const { status, report } = scan("import { Database } from 'bun:sqlite';", { allowances, databaseBoundary });
    NodeAssertStrict.equal(status, 2);
    NodeAssertStrict.equal(report.diagnostics.length, 1);
    NodeAssertStrict.equal(report.diagnostics[0].category, "policy");
    NodeAssertStrict.equal(report.diagnostics[0].file, "scripts/agent/server-blocking/policy.json");
    NodeAssertStrict.match(report.diagnostics[0].message, message);
  });
}
