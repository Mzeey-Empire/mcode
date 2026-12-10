/** End-to-end filesystem invocation and production discovery checks. */
import * as NodeAssertStrict from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

const cli = NodeURL.fileURLToPath(new URL("../check-server-blocking.mjs", import.meta.url));

function scan(sources, allowances = {}, config = {}) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "server-blocking-filesystem-"));
  const write = (file, content) => {
    const destination = NodePath.join(root, file);
    NodeFS.mkdirSync(NodePath.dirname(destination), { recursive: true });
    NodeFS.writeFileSync(destination, content);
  };
  try {
    write("package.json", '{"type":"module"}');
    write("apps/server/tsconfig.json", JSON.stringify({ compilerOptions: { allowJs: true }, include: ["src/**/*"], ...config }));
    write("apps/server/tsconfig.build.json", JSON.stringify({ extends: "./tsconfig.json", exclude: ["src/**/__tests__/**"] }));
    write("scripts/agent/server-blocking/policy.json", JSON.stringify({ allowances }));
    for (const [file, content] of Object.entries(sources)) write(`apps/server/src/${file}`, content);
    const result = NodeChildProcess.spawnSync(process.execPath, [cli, "--root", root, "--json"], { encoding: "utf8", windowsHide: true });
    NodeAssertStrict.equal(result.error, undefined);
    return { status: result.status, report: JSON.parse(result.stdout) };
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
}

NodeTest.test("each invocation counts once with exact call locations, without executing source", () => {
  const source = [
    "import { readFileSync } from 'node:fs';",
    "throw new Error('fixture must never execute');",
    "readFileSync('a'); readFileSync('b');",
    "readFileSync(",
    "  'c'",
    ");",
  ].join("\n");
  const { status, report } = scan({ "calls.ts": source }, { filesystem: { "apps/server/src/calls.ts": { readFileSync: { count: 3, reason: "fixture reads" } } } });
  NodeAssertStrict.equal(status, 0);
  NodeAssertStrict.deepEqual(report.findings, [
    { family: "filesystem", operation: "readFileSync", file: "apps/server/src/calls.ts", line: 3, column: 1 },
    { family: "filesystem", operation: "readFileSync", file: "apps/server/src/calls.ts", line: 3, column: 20 },
    { family: "filesystem", operation: "readFileSync", file: "apps/server/src/calls.ts", line: 4, column: 1 },
  ]);
  NodeAssertStrict.deepEqual(report.familyInvocationTotals, { filesystem: 3, process: 0, helper: 0, sqliteImport: 0 });
});

for (const prefix of ["fs", "node:fs"]) {
  for (const [form, declaration, expression] of [
    ["named", "{ readFileSync }", "readFileSync"],
    ["alias", "{ readFileSync as read }", "read"],
    ["default", "NodeFS", "NodeFS.readFileSync"],
    ["namespace", "* as NodeFS", "NodeFS.readFileSync"],
  ]) {
    NodeTest.test(`${prefix} ${form} imports count the imported API name`, () => {
      const { status, report } = scan({ "binding.ts": `import ${declaration} from '${prefix}';\n${expression}('a');` });
      NodeAssertStrict.equal(status, 1);
      NodeAssertStrict.deepEqual(report.findings, [{ family: "filesystem", operation: "readFileSync", file: "apps/server/src/binding.ts", line: 2, column: 1 }]);
      NodeAssertStrict.deepEqual(report.diagnostics, []);
    });
  }
}

NodeTest.test("native realpath counts once for named and object bindings", () => {
  const { status, report } = scan({ "native.ts": "import fs, { realpathSync as real } from 'fs';\nfs.realpathSync.native('a'); real.native('b');" });
  NodeAssertStrict.equal(status, 1);
  NodeAssertStrict.deepEqual(report.findings.map(({ operation, line, column }) => ({ operation, line, column })), [
    { operation: "realpathSync.native", line: 2, column: 1 },
    { operation: "realpathSync.native", line: 2, column: 30 },
  ]);
  NodeAssertStrict.deepEqual(report.files[0].counts, { filesystem: { "realpathSync.native": 2 }, process: {}, helper: {}, sqliteImport: {} });
});

NodeTest.test("noncalls, declarations, unrelated objects, shadowing and asynchronous APIs count zero", () => {
  const { status, report } = scan({ "zero.ts": [
    "import fs, { readFileSync as read } from 'node:fs';",
    "import * as promises from 'node:fs/promises';",
    "import { readFile } from 'fs/promises';",
    "// fs.readFileSync('comment');",
    "const text = \"readFileSync('string')\";",
    "function readFileSync() {}",
    "const cache = { readFileSync() {} }; cache.readFileSync();",
    "fs.readFile('async', () => {}); fs.promises.readFile('promise');",
    "promises.readFile('promise'); readFile('promise');",
    "const reference = fs.readFileSync; const incidental = read;",
    "function nested(read: () => void, fs: any) { read(); fs.readFileSync(); }",
  ].join("\n") });
  NodeAssertStrict.equal(status, 0);
  NodeAssertStrict.deepEqual(report.findings, []);
  NodeAssertStrict.deepEqual(report.diagnostics, []);
});

NodeTest.test("inherited production config sorts zero rows, includes JavaScript, and excludes tests", () => {
  const { status, report } = scan({
    "z.ts": "export const z = 1;",
    "a.js": "export const a = 1;",
    "__tests__/ignored.ts": "import fs from 'fs'; fs.readFileSync('a');",
    "outside/ignored.ts": "import fs from 'fs'; fs.readFileSync('a');",
  }, {}, { include: ["src/*.ts", "src/*.js", "src/__tests__/**/*"] });
  NodeAssertStrict.equal(status, 0);
  NodeAssertStrict.equal(report.scannedFileTotal, 2);
  NodeAssertStrict.equal(report.exemptFileTotal, 0);
  NodeAssertStrict.deepEqual(report.files, [
    { file: "apps/server/src/a.js", counts: { filesystem: {}, process: {}, helper: {}, sqliteImport: {} } },
    { file: "apps/server/src/z.ts", counts: { filesystem: {}, process: {}, helper: {}, sqliteImport: {} } },
  ]);
});

for (const [name, source, message] of [
  ["syntax errors", "const broken = ;", /Expression expected/],
  ["unresolved first-party imports", "import { missing } from './missing';", /Unresolved first-party import/],
  ["escaping filesystem bindings", "import fs from 'fs'; consume(fs);", /Escaping reference/],
]) {
  NodeTest.test(`${name} produce inspection diagnostics and exit 2`, () => {
    const { status, report } = scan({ "invalid.ts": source });
    NodeAssertStrict.equal(status, 2);
    NodeAssertStrict.equal(report.diagnostics[0].category, "inspection");
    NodeAssertStrict.match(report.diagnostics[0].message, message);
  });
}

NodeTest.test("empty production discovery exits 2", () => {
  const { status, report } = scan({ "__tests__/ignored.ts": "export {};" });
  NodeAssertStrict.equal(status, 2);
  NodeAssertStrict.equal(report.scannedFileTotal, 0);
  NodeAssertStrict.ok(report.diagnostics.some((diagnostic) => diagnostic.message === "Source discovery is empty"));
});
