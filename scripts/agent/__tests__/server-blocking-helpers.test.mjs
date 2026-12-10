/** Production CLI proofs for audited helpers resolved by declaration across packages. */
import * as NodeAssertStrict from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

const cli = NodeURL.fileURLToPath(new URL("../check-server-blocking.mjs", import.meta.url));
const caller = "apps/server/src/main.ts";
const logFile = "packages/shared/src/log.ts";
const appendOperation = `${logFile}#appendLogSync`;
const flushOperation = `${logFile}#Sink.flushSync`;
const helperSource = [
  "import * as NodeFS from 'node:fs';",
  "export function appendLogSync() {",
  "  NodeFS.appendFileSync('never executed', 'log');",
  "}",
  "export class Sink {",
  "  flushSync() {}",
  "  flush() { this.flushSync(); }",
  "}",
  "export const appendConst = () => {};",
].join("\n");
const registrations = [
  { file: logFile, symbol: "appendLogSync", reason: "audited log write" },
  { file: logFile, symbol: "Sink.flushSync", reason: "audited log flush" },
  { file: logFile, symbol: "appendConst", reason: "audited const helper" },
];

function scan(source, options = {}) {
  const { helpers, helper, sources, callerAllowance, operation, json } = {
    helpers: registrations, helper: helperSource, sources: {}, callerAllowance: 1, operation: appendOperation, json: true,
    ...options,
  };
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "server-blocking-helpers-"));
  const write = (file, content) => {
    const destination = NodePath.join(root, file);
    NodeFS.mkdirSync(NodePath.dirname(destination), { recursive: true });
    NodeFS.writeFileSync(destination, content);
  };
  try {
    write("package.json", '{"type":"module"}');
    write("apps/server/tsconfig.build.json", JSON.stringify({
      compilerOptions: { module: "ESNext", moduleResolution: "bundler", paths: { "@local/*": ["../../packages/shared/src/*"] } },
      include: ["src/**/*.ts"],
    }));
    write("packages/shared/package.json", '{"name":"@mcode/shared","type":"module","exports":"./src/index.ts"}');
    write(logFile, helper);
    write("packages/shared/src/index.ts", "export { appendLogSync as writeLogNow, Sink, appendConst } from './log';");
    write("packages/shared/src/barrel.ts", "export * from './index';");
    const link = NodePath.join(root, "node_modules/@mcode/shared");
    NodeFS.mkdirSync(NodePath.dirname(link), { recursive: true });
    NodeFS.symlinkSync(NodePath.join(root, "packages/shared"), link, "junction");
    const helperAllowances = { [logFile]: { [flushOperation]: { count: 1, reason: "internal flush" } } };
    if (callerAllowance > 0) helperAllowances[caller] = { [operation]: { count: callerAllowance, reason: "reviewed caller" } };
    write("scripts/agent/server-blocking/policy.json", JSON.stringify({
      helpers,
      allowances: {
        filesystem: { [logFile]: { appendFileSync: { count: 1, reason: "helper implementation" } } },
        helper: helperAllowances,
      },
    }));
    write(caller, source);
    for (const [file, content] of Object.entries(sources)) write(file, content);
    const args = [cli, "--root", root];
    if (json) args.push("--json");
    const result = NodeChildProcess.spawnSync(process.execPath, args, { encoding: "utf8", windowsHide: true });
    NodeAssertStrict.equal(result.error, undefined);
    return { status: result.status, report: json ? JSON.parse(result.stdout) : result.stdout };
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
}

function findingsAt(file, operation, line, column = 1, family = "helper") {
  return { family, operation, file, line, column };
}

for (const [name, declaration, call] of [
  ["direct cross-package call", "import { appendLogSync } from '../../../packages/shared/src/log';", "appendLogSync();"],
  ["exported alias", "import { writeLogNow } from '@mcode/shared';", "writeLogNow();"],
  ["barrel re-export", "import { writeLogNow } from '../../../packages/shared/src/barrel';", "writeLogNow();"],
  ["namespace member", "import * as logs from '@mcode/shared';", "logs.writeLogNow();"],
  ["destructured binding", "import * as logs from '@mcode/shared'; const { writeLogNow: append } = logs;", "append();"],
  ["const aliases", "import { writeLogNow } from '@mcode/shared'; const append = writeLogNow; const again = append;", "again();"],
  ["tsconfig path", "import { appendLogSync } from '@local/log';", "appendLogSync();"],
]) {
  NodeTest.test(`${name} counts at the caller separately from the helper's primitive`, () => {
    const { status, report } = scan(`${declaration}\n${call}`);
    NodeAssertStrict.equal(status, 0, JSON.stringify(report));
    NodeAssertStrict.deepEqual(report.diagnostics, []);
    NodeAssertStrict.deepEqual(report.violations, []);
    NodeAssertStrict.deepEqual(report.findings, [
      findingsAt(caller, appendOperation, 2),
      findingsAt(logFile, "appendFileSync", 3, 3, "filesystem"),
      findingsAt(logFile, flushOperation, 7, 13),
    ]);
    NodeAssertStrict.deepEqual(report.familyInvocationTotals, { filesystem: 1, process: 0, helper: 2, sqliteImport: 0 });
    NodeAssertStrict.deepEqual(report.files.find(({ file }) => file === caller).counts, { filesystem: {}, process: {}, helper: { [appendOperation]: 1 }, sqliteImport: {} });
    NodeAssertStrict.deepEqual(report.files.find(({ file }) => file === logFile).counts, { filesystem: { appendFileSync: 1 }, process: {}, helper: { [flushOperation]: 1 }, sqliteImport: {} });
  });
}

NodeTest.test("this and class-typed receivers count while unrelated and interface members count zero", () => {
  const { status, report } = scan([
    "import { Sink } from '@mcode/shared';",
    "declare const sink: Sink;",
    "sink.flushSync();",
    "class Other { flushSync() {} } new Other().flushSync();",
    "const object = { appendLogSync() {} }; object.appendLogSync();",
    "class Checkout { async syncCheckoutFromHead() {} } new Checkout().syncCheckoutFromHead();",
    "interface Flushable { flushSync(): void } declare const abstractSink: Flushable; abstractSink.flushSync();",
  ].join("\n"), { operation: flushOperation });
  NodeAssertStrict.equal(status, 0, JSON.stringify(report));
  NodeAssertStrict.deepEqual(report.diagnostics, []);
  NodeAssertStrict.deepEqual(report.findings, [
    findingsAt(caller, flushOperation, 3),
    findingsAt(logFile, "appendFileSync", 3, 3, "filesystem"),
    findingsAt(logFile, flushOperation, 7, 13),
  ]);
  NodeAssertStrict.match(report.auditLimitation, /receivers typed only as an interface are not counted/);
});

NodeTest.test("registered top-level const helpers retain their declaration through exports", () => {
  const operation = `${logFile}#appendConst`;
  const { status, report } = scan("import { appendConst } from '@mcode/shared';\nappendConst();", { operation });
  NodeAssertStrict.equal(status, 0, JSON.stringify(report));
  NodeAssertStrict.deepEqual(report.findings, [
    findingsAt(caller, operation, 2),
    findingsAt(logFile, "appendFileSync", 3, 3, "filesystem"),
    findingsAt(logFile, flushOperation, 7, 13),
  ]);
});

NodeTest.test("a new caller without an allowance fails as an increase", () => {
  const extra = "apps/server/src/new.ts";
  const { status, report } = scan("import { writeLogNow } from '@mcode/shared';\nwriteLogNow();", {
    sources: { [extra]: "import { writeLogNow } from '@mcode/shared';\nwriteLogNow();" },
  });
  NodeAssertStrict.equal(status, 1);
  NodeAssertStrict.deepEqual(report.diagnostics, []);
  NodeAssertStrict.deepEqual(report.violations, [{ category: "increase", family: "helper", file: extra, operation: appendOperation, actual: 1, allowance: 0, reason: "No allowance", calls: [{ line: 2, column: 1 }] }]);
});

for (const [name, registration] of [
  ["renamed symbol", { file: logFile, symbol: "oldAppendLogSync", reason: "previous name" }],
  ["file outside the universe", { file: "packages/shared/src/unreachable.ts", symbol: "appendLogSync", reason: "unreachable helper" }],
]) {
  NodeTest.test(`${name} produces a stale helper registration diagnostic`, () => {
    const { status, report } = scan("import '@mcode/shared';", {
      helpers: [...registrations, registration], callerAllowance: 0,
      sources: { "packages/shared/src/unreachable.ts": "export function appendLogSync() {}" },
    });
    NodeAssertStrict.equal(status, 2);
    NodeAssertStrict.deepEqual(report.diagnostics, [{ category: "policy", file: "scripts/agent/server-blocking/policy.json", message: `Stale helper registration: ${registration.file}#${registration.symbol}` }]);
  });
}

for (const [name, helpers, message] of [
  ["blank reason", [...registrations, { file: logFile, symbol: "blank", reason: " " }], /Invalid helper registration/],
  ["duplicate entry", [...registrations, registrations[0]], /Duplicate helper registration/],
  ["wrong entry shape", [...registrations, { file: logFile, symbol: 12, reason: "invalid symbol" }], /Invalid helper registration/],
  ["wrong registry shape", {}, /Expected allowances/],
]) {
  NodeTest.test(`${name} is rejected as a policy diagnostic`, () => {
    const { status, report } = scan("import '@mcode/shared';", { helpers, callerAllowance: 0 });
    NodeAssertStrict.equal(status, 2);
    NodeAssertStrict.equal(report.diagnostics.length, 1);
    NodeAssertStrict.equal(report.diagnostics[0].category, "policy");
    NodeAssertStrict.match(report.diagnostics[0].message, message);
  });
}

NodeTest.test("text report and help expose the interface receiver limitation", () => {
  const { status, report } = scan("import '@mcode/shared';", { callerAllowance: 0, json: false });
  NodeAssertStrict.equal(status, 0);
  NodeAssertStrict.match(report, /receivers typed only as an interface are not counted/);
  NodeAssertStrict.match(report, /Per-family invocation totals \(not unique runtime operations\): filesystem 1, process 0, helper 1/);
  const help = NodeChildProcess.spawnSync(process.execPath, [cli, "--help"], { encoding: "utf8", windowsHide: true });
  NodeAssertStrict.equal(help.status, 0);
  NodeAssertStrict.match(help.stdout, /receivers typed only as an interface are not counted/);
});
