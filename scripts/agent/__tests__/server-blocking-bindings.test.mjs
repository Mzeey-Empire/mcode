/** Production CLI proofs for bounded, symbol-based binding resolution. */
import * as NodeAssertStrict from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

const cli = NodeURL.fileURLToPath(new URL("../check-server-blocking.mjs", import.meta.url));

function scan(source, args = ["--json"]) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "server-blocking-bindings-"));
  const write = (file, content) => {
    const destination = NodePath.join(root, file);
    NodeFS.mkdirSync(NodePath.dirname(destination), { recursive: true });
    NodeFS.writeFileSync(destination, content);
  };
  try {
    write("package.json", '{"type":"module"}');
    write("apps/server/tsconfig.build.json", '{"include":["src/**/*.ts"]}');
    write("scripts/agent/server-blocking/policy.json", '{"allowances":{}}');
    write("apps/server/src/main.ts", source);
    const result = NodeChildProcess.spawnSync(process.execPath, [cli, "--root", root, ...args], { encoding: "utf8", windowsHide: true });
    NodeAssertStrict.equal(result.error, undefined);
    return { status: result.status, report: args.includes("--json") ? JSON.parse(result.stdout) : result.stdout };
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
}

for (const [name, declaration, call] of [
  ["named import", "import { readFileSync } from 'fs';", "readFileSync('a');"],
  ["renamed import", "import { readFileSync as renamed } from 'fs';", "renamed('a');"],
  ["default import", "import NodeFS from 'fs';", "NodeFS.readFileSync('a');"],
  ["namespace import", "import * as NodeFS from 'node:fs';", "NodeFS.readFileSync('a');"],
  ["literal property", "import * as NodeFS from 'fs';", 'NodeFS["readFileSync"](\'a\');'],
  ["import equals", "import NodeFS = require('fs');", "NodeFS.readFileSync('a');"],
  ["module destructuring", "import NodeFS from 'fs'; const { readFileSync: read } = NodeFS;", "read('a');"],
  ["API aliases", "import { readFileSync } from 'fs'; const read = readFileSync; const again = read;", "again('a');"],
  ["property alias", "import NodeFS from 'fs'; const read = NodeFS.readFileSync;", "read('a');"],
  ["module aliases", "import NodeFS from 'fs'; const fs2 = NodeFS; const fs3 = fs2;", "fs3.readFileSync('a');"],
  ["direct require", "", "require('fs').readFileSync('a');"],
  ["destructured require", "const { readFileSync: read } = require('node:fs');", "read('a');"],
  ["module require", "const NodeFS = require('fs');", "NodeFS.readFileSync('a');"],
  ["direct dynamic import", "", "(await import('fs')).readFileSync('a');"],
  ["destructured dynamic import", "const { readFileSync } = await import('node:fs');", "readFileSync('a');"],
  ["module dynamic import", "const NodeFS = await import('fs');", "NodeFS.readFileSync('a');"],
]) {
  NodeTest.test(`${name} counts exactly one invocation at its source location`, () => {
    const { status, report } = scan(`${declaration}\n  ${call}`);
    NodeAssertStrict.equal(status, 1);
    NodeAssertStrict.deepEqual(report.findings, [
      { family: "filesystem", operation: "readFileSync", file: "apps/server/src/main.ts", line: 2, column: 3 },
    ]);
    NodeAssertStrict.deepEqual(report.diagnostics, []);
  });
}

NodeTest.test("local functions and parameters shadow API and module imports", () => {
  const { status, report } = scan([
    "import { readFileSync } from 'fs'; import NodeFS from 'fs';",
    "function local() { function readFileSync() {} readFileSync(); }",
    "function nested(readFileSync: any, NodeFS: any) { readFileSync(); NodeFS.readFileSync(); }",
    "function commonjs(require: any) { const fs = require('fs'); fs.readFileSync(); }",
  ].join("\n"));
  NodeAssertStrict.equal(status, 0);
  NodeAssertStrict.deepEqual(report.findings, []);
  NodeAssertStrict.deepEqual(report.diagnostics, []);
});

NodeTest.test("nonblocking properties and type positions have no findings or diagnostics", () => {
  const { status, report } = scan("import * as NodeFS from 'fs';\nconst constants = NodeFS.constants; NodeFS.promises.readFile('a');\ntype Module = typeof NodeFS;");
  NodeAssertStrict.equal(status, 0);
  NodeAssertStrict.deepEqual(report.findings, []);
  NodeAssertStrict.deepEqual(report.diagnostics, []);
});

for (const expression of [
  "consume(readFileSync);", "const value = { readFileSync };", "const value = [readFileSync];",
  "function f() { return readFileSync; }", "let read = readFileSync;", "holder.read = readFileSync;",
  "const read = condition ? readFileSync : other;", "consume(NodeFS);", "readFileSync.call(null, 'a');",
]) {
  NodeTest.test(`escaping reference is diagnosed without inventing calls: ${expression}`, () => {
    const { status, report } = scan(`import NodeFS, { readFileSync } from 'fs';\n${expression}`);
    NodeAssertStrict.equal(status, 2);
    NodeAssertStrict.deepEqual(report.findings, []);
    NodeAssertStrict.deepEqual(report.violations, []);
    NodeAssertStrict.equal(report.diagnostics.length, 1);
    NodeAssertStrict.equal(report.diagnostics[0].category, "inspection");
    NodeAssertStrict.equal(report.diagnostics[0].file, "apps/server/src/main.ts");
    NodeAssertStrict.equal(report.diagnostics[0].line, 2);
    NodeAssertStrict.match(report.diagnostics[0].message, /^Escaping reference: (readFileSync|fs)$/);
  });
}

for (const source of [
  "export { readFileSync } from 'fs';", "export * from 'node:fs';",
  "import { readFileSync } from 'fs';\nexport { readFileSync };",
  "import NodeFS from 'fs'; const read = NodeFS.readFileSync;\nexport { read };",
]) {
  NodeTest.test(`re-export fails with its own diagnostic: ${source}`, () => {
    const { status, report } = scan(source);
    NodeAssertStrict.equal(status, 2);
    NodeAssertStrict.deepEqual(report.findings, []);
    NodeAssertStrict.deepEqual(report.violations, []);
    NodeAssertStrict.equal(report.diagnostics.length, 1);
    NodeAssertStrict.equal(report.diagnostics[0].category, "inspection");
    NodeAssertStrict.match(report.diagnostics[0].message, /^Unsupported re-export:/);
  });
}

NodeTest.test("nonliteral computed binding fails separately without guessing an operation", () => {
  const { status, report } = scan("import * as NodeFS from 'fs';\nNodeFS[name]('a');");
  NodeAssertStrict.equal(status, 2);
  NodeAssertStrict.deepEqual(report.findings, []);
  NodeAssertStrict.deepEqual(report.violations, []);
  NodeAssertStrict.deepEqual(report.diagnostics, [{ category: "inspection", file: "apps/server/src/main.ts", line: 2, column: 1, message: "Nonliteral computed binding: fs" }]);
});

NodeTest.test("help, text and JSON reports state the audit limitation", () => {
  for (const args of [["--help"], [], ["--json"]]) {
    const { status, report } = scan("export {};", args);
    NodeAssertStrict.equal(status, 0);
    const text = args.includes("--json") ? report.auditLimitation : report;
    NodeAssertStrict.match(text, /Audit limitation:.*inside one file/);
    NodeAssertStrict.match(text, /injected functions, callbacks, bind\/call\/apply and code in dependencies/);
  }
});
