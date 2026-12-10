/** End-to-end production source universe and discovery failure checks. */
import * as NodeAssertStrict from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

const cli = NodeURL.fileURLToPath(new URL("../check-server-blocking.mjs", import.meta.url));
const blocking = "import { readFileSync } from 'node:fs';\nreadFileSync('never executed');";

function fixture(run, { sources = {}, packages = {}, config = {} } = {}) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "server-blocking-universe-"));
  const write = (file, content) => {
    const destination = NodePath.join(root, file);
    NodeFS.mkdirSync(NodePath.dirname(destination), { recursive: true });
    NodeFS.writeFileSync(destination, content);
  };
  try {
    write("package.json", JSON.stringify({ type: "module", workspaces: ["apps/*", "packages/*"] }));
    write("apps/server/package.json", '{"name":"@mcode/server","type":"module"}');
    write("apps/server/tsconfig.json", JSON.stringify({
      compilerOptions: { allowJs: true, module: "ESNext", moduleResolution: "bundler", ...config.compilerOptions },
      include: ["src/**/*"],
      ...config,
    }));
    write("apps/server/tsconfig.build.json", JSON.stringify({
      extends: "./tsconfig.json", exclude: ["src/**/__tests__/**", "src/fixtures/**"],
    }));
    write("scripts/agent/server-blocking/policy.json", '{"allowances":{}}');
    for (const [name, files] of Object.entries(packages)) {
      write(`packages/${name}/package.json`, JSON.stringify({ name: `@mcode/${name}`, type: "module", exports: "./src/index.ts" }));
      for (const [file, content] of Object.entries(files)) write(`packages/${name}/${file}`, content);
      const link = NodePath.join(root, "node_modules/@mcode", name);
      NodeFS.mkdirSync(NodePath.dirname(link), { recursive: true });
      NodeFS.symlinkSync(NodePath.join(root, "packages", name), link, "junction");
    }
    for (const [file, content] of Object.entries(sources)) write(file, content);
    const scan = (scanRoot = root) => {
      const result = NodeChildProcess.spawnSync(process.execPath, [cli, "--root", scanRoot, "--json"], { encoding: "utf8", windowsHide: true });
      NodeAssertStrict.equal(result.error, undefined);
      return { status: result.status, report: JSON.parse(result.stdout) };
    };
    run({ root, scan, write });
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
}

for (const [name, edge] of [
  ["package export", "import '@mcode/target';"],
  ["dynamic import", "void import('@mcode/target');"],
  ["CommonJS require", "const target = require('@mcode/target');"],
  ["import equals", "import target = require('@mcode/target');"],
]) {
  NodeTest.test(`${name} reaches a package and reports its own file and call location`, () => {
    fixture(({ scan }) => {
      const { status, report } = scan();
      NodeAssertStrict.equal(status, 1, JSON.stringify(report));
      NodeAssertStrict.deepEqual(report.diagnostics, []);
      NodeAssertStrict.deepEqual(report.files.map(({ file }) => file), ["apps/server/src/main.ts", "packages/target/src/index.ts"]);
      NodeAssertStrict.deepEqual(report.findings, [{ family: "filesystem", operation: "readFileSync", file: "packages/target/src/index.ts", line: 2, column: 1 }]);
    }, { sources: { "apps/server/src/main.ts": edge }, packages: { target: { "src/index.ts": blocking } } });
  });
}

NodeTest.test("re-export chains retain distinct package identities and terminate cycles", () => {
  fixture(({ scan }) => {
    const { status, report } = scan();
    NodeAssertStrict.equal(status, 1);
    NodeAssertStrict.deepEqual(report.diagnostics, []);
    NodeAssertStrict.deepEqual(report.findings, [
      { family: "filesystem", operation: "readFileSync", file: "packages/first/src/index.ts", line: 2, column: 1 },
      { family: "filesystem", operation: "readFileSync", file: "packages/second/src/index.ts", line: 2, column: 1 },
    ]);
    NodeAssertStrict.equal(report.scannedFileTotal, 3);
  }, {
    sources: { "apps/server/src/main.ts": "export * from '@mcode/first';" },
    packages: {
      first: { "src/index.ts": `${blocking}\nexport * from '@mcode/second';` },
      second: { "src/index.ts": `${blocking}\nexport * from '@mcode/first';` },
    },
  });
});

NodeTest.test("inherited paths aliases reach package source", () => {
  fixture(({ scan }) => {
    const { status, report } = scan();
    NodeAssertStrict.equal(status, 1);
    NodeAssertStrict.deepEqual(report.diagnostics, []);
    NodeAssertStrict.deepEqual(report.findings, [{ family: "filesystem", operation: "readFileSync", file: "packages/target/src/index.ts", line: 2, column: 1 }]);
  }, {
    config: { compilerOptions: { moduleResolution: "bundler", module: "ESNext", paths: { "@local/*": ["../../packages/*/src/index.ts"] } } },
    sources: { "apps/server/src/main.ts": "import '@local/target';" },
    packages: { target: { "src/index.ts": blocking } },
  });
});

NodeTest.test("type-only declarations and named specifiers do not reach package source", () => {
  fixture(({ scan }) => {
    const { status, report } = scan();
    NodeAssertStrict.equal(status, 0);
    NodeAssertStrict.deepEqual(report.diagnostics, []);
    NodeAssertStrict.deepEqual(report.files, [{ file: "apps/server/src/main.ts", counts: { filesystem: {}, process: {}, helper: {}, sqliteImport: {} } }]);
    NodeAssertStrict.deepEqual(report.findings, []);
  }, {
    sources: { "apps/server/src/main.ts": [
      "import type { Value } from '@mcode/target';",
      "import { type Other } from '@mcode/target';",
      "export type { Value } from '@mcode/target';",
      "export { type Other } from '@mcode/target';",
      "import type { Missing } from './missing';",
    ].join("\n") },
    packages: { target: { "src/index.ts": blocking } },
  });
});

NodeTest.test("production roots include unreachable JavaScript and exclude tests, fixtures, dependencies and generated or frontend source", () => {
  fixture(({ scan }) => {
    const { status, report } = scan();
    NodeAssertStrict.equal(status, 1);
    NodeAssertStrict.deepEqual(report.diagnostics, []);
    NodeAssertStrict.deepEqual(report.files.map(({ file }) => file), ["apps/server/src/main.ts", "apps/server/src/unreachable.js"]);
    NodeAssertStrict.deepEqual(report.findings, [{ family: "filesystem", operation: "readFileSync", file: "apps/server/src/unreachable.js", line: 2, column: 1 }]);
  }, { sources: {
    "apps/server/src/main.ts": "import './types'; import './dist/generated'; import './dist-tsc/generated'; import 'dependency'; import '../../../packages/target/output/generated';",
    "apps/server/src/unreachable.js": blocking,
    "apps/server/src/__tests__/ignored.ts": blocking,
    "apps/server/src/fixtures/ignored.ts": blocking,
    "apps/server/src/types.d.ts": "declare const value: string;",
    "apps/server/src/dist/generated.ts": blocking,
    "apps/server/src/dist-tsc/generated.ts": blocking,
    "node_modules/dependency/package.json": '{"main":"index.js"}',
    "node_modules/dependency/index.js": blocking,
    "packages/target/package.json": '{"name":"@mcode/target"}',
    "packages/target/tsconfig.json": '{"compilerOptions":{"outDir":"output"}}',
    "packages/target/output/generated.ts": blocking,
    "apps/web/src/ignored.ts": blocking,
    "apps/desktop/src/ignored.ts": blocking,
  } });
});

for (const [name, source, message] of [
  ["relative import", "import './missing';", /Unresolved first-party import: \.\/missing/],
  ["package import", "require('@mcode/missing');", /Unresolved first-party import: @mcode\/missing/],
  ["paths import", "void import('@local/missing');", /Unresolved first-party import: @local\/missing/],
  ["frontend import", "import '../../web/src/ignored';", /reaches frontend or Electron source/],
  ["Electron import", "import '../../desktop/src/ignored';", /reaches frontend or Electron source/],
  ["parse error", "const broken = ;", /Cannot parse source:.*Expression expected/],
]) {
  NodeTest.test(`${name} fails discovery with its own inspection diagnostic`, () => {
    fixture(({ scan }) => {
      const { status, report } = scan();
      NodeAssertStrict.equal(status, 2);
      NodeAssertStrict.equal(report.diagnostics.length, 1);
      NodeAssertStrict.equal(report.diagnostics[0].category, "inspection");
      NodeAssertStrict.equal(report.diagnostics[0].file, "apps/server/src/main.ts");
      NodeAssertStrict.match(report.diagnostics[0].message, message);
      if (name !== "parse error") NodeAssertStrict.equal(report.diagnostics[0].line, 1);
      NodeAssertStrict.deepEqual(report.findings, []);
    }, {
      config: { compilerOptions: { paths: { "@local/*": ["../../packages/*/src/index.ts"] } } },
      sources: { "apps/server/src/main.ts": source, "apps/web/src/ignored.ts": blocking, "apps/desktop/src/ignored.ts": blocking },
    });
  });
}

NodeTest.test("an unreadable configured source fails instead of silently shrinking discovery", () => {
  fixture(({ root, scan }) => {
    NodeFS.mkdirSync(NodePath.join(root, "apps/server/src/unreadable.ts"), { recursive: true });
    const { status, report } = scan();
    NodeAssertStrict.equal(status, 2);
    NodeAssertStrict.equal(report.diagnostics.length, 1);
    NodeAssertStrict.equal(report.diagnostics[0].category, "inspection");
    NodeAssertStrict.equal(report.diagnostics[0].file, "apps/server/src/unreadable.ts");
    NodeAssertStrict.match(report.diagnostics[0].message, /Cannot read source:/);
  }, { config: { files: ["src/unreadable.ts"], include: [] } });
});

NodeTest.test("empty production discovery has a distinct diagnostic", () => {
  fixture(({ scan }) => {
    const { status, report } = scan();
    NodeAssertStrict.equal(status, 2);
    NodeAssertStrict.equal(report.scannedFileTotal, 0);
    NodeAssertStrict.deepEqual(report.findings, []);
    NodeAssertStrict.ok(report.diagnostics.some(({ category, message }) => category === "inspection" && message === "Source discovery is empty"));
  });
});

NodeTest.test("Windows case variants cannot create duplicate source identities", { skip: process.platform !== "win32" }, () => {
  fixture(({ scan }) => {
    const { status, report } = scan();
    NodeAssertStrict.equal(status, 2);
    NodeAssertStrict.equal(report.scannedFileTotal, 1);
    NodeAssertStrict.equal(report.diagnostics.length, 1);
    NodeAssertStrict.equal(report.diagnostics[0].category, "inspection");
    NodeAssertStrict.match(report.diagnostics[0].message, /Duplicate source identity:/);
  }, { config: { files: ["src/main.ts", "Src/main.ts"], include: [] }, sources: { "apps/server/src/main.ts": "export {};" } });
});

NodeTest.test("backslash and forward-slash roots produce identical JSON reports", { skip: process.platform !== "win32" }, () => {
  fixture(({ root, scan }) => {
    const backslash = scan(root.replaceAll("/", "\\"));
    const forward = scan(root.replaceAll("\\", "/"));
    NodeAssertStrict.equal(backslash.status, 1);
    NodeAssertStrict.equal(forward.status, 1);
    NodeAssertStrict.deepEqual(backslash.report, forward.report);
    NodeAssertStrict.deepEqual(forward.report.findings, [{ family: "filesystem", operation: "readFileSync", file: "packages/target/src/index.ts", line: 2, column: 1 }]);
  }, { sources: { "apps/server/src/main.ts": "import '@mcode/target';" }, packages: { target: { "src/index.ts": blocking } } });
});
