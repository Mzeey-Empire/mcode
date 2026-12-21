/** Tests for the changed-scope check runner. */
import * as NodeAssertStrict from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { agentTestFiles, gitChangedFiles, gitRemovedLines, lintJobs, parseCheckArgs, planChecks, selectVerificationSkills, summarize, workspacePatterns } from "../check-changed.mjs";

const WORKSPACES = [
  { dir: "packages/shared", name: "@mcode/shared", scripts: { test: "vitest run", typecheck: "tsc" }, dependsOn: [] },
  { dir: "packages/contracts", name: "@mcode/contracts", scripts: { test: "vitest run", typecheck: "tsc" }, dependsOn: ["@mcode/shared"] },
  { dir: "apps/web", name: "@mcode/web", scripts: { test: "vitest run", typecheck: "tsc" }, dependsOn: ["@mcode/contracts", "react"] },
  { dir: "apps/server", name: "@mcode/server", scripts: { test: "vitest run", typecheck: "tsc" }, dependsOn: [] },
];
const everyFileExists = () => true;

for (const { source, specifier, marker, expected } of [
  { source: "apps/web/src/helper.ts", specifier: "@/helper", marker: "if (isElectron) helper();", expected: ["verify-mcode-web", "verify-mcode-desktop", "verify-mcode"] },
  { source: "apps/web/src/helper.ts", specifier: "@/helper", marker: "helper();", expected: ["verify-mcode-web"] },
  { source: "packages/shared/src/index.ts", specifier: "@mcode/shared", marker: "window.desktopBridge.open(helper());", expected: ["verify-mcode-api", "verify-mcode-desktop", "verify-mcode"] },
]) {
  NodeTest.test(`direct importer ${specifier}: ${marker}`, { timeout: 60_000 }, () => {
    const repo = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "check-changed-importer-"));
    const git = (...args) => NodeChildProcess.execFileSync("git", args, { cwd: repo, encoding: "utf8" });
    const write = (file, content) => {
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(repo, file)), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(repo, file), content);
    };
    try {
      git("init", "--quiet");
      git("config", "user.email", "test@example.com");
      git("config", "user.name", "Test");
      write(source, "export const helper = () => true;\n");
      write("packages/shared/package.json", JSON.stringify({ name: "@mcode/shared", exports: { ".": "./src/index.ts" } }));
      write("apps/web/src/view.ts", `import { helper } from '${specifier}';\n${marker}\n`);
      git("add", ".");
      git("commit", "--quiet", "-m", "fixture");
      write(source, "export const helper = () => false;\n");
      NodeAssertStrict.deepEqual(selectVerificationSkills([source],
        (file) => NodeFS.readFileSync(NodePath.join(repo, file), "utf8"), () => "", repo), expected);
    } finally {
      NodeFS.rmSync(repo, { recursive: true, force: true });
    }
  });
}

for (const { after, expected } of [
  { after: "apps/web/src/after.ts", expected: ["verify-mcode-web", "verify-mcode-desktop", "verify-mcode"] },
  { after: "packages/shared/src/after.ts", expected: ["verify-mcode-api", "verify-mcode-web", "verify-mcode-desktop", "verify-mcode"] },
]) {
  NodeTest.test(`a rename to ${after} that removes an Electron branch still selects desktop verification`, { timeout: 60_000 }, () => {
    const repo = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "check-changed-rename-"));
    const git = (...args) => NodeChildProcess.execFileSync("git", args, { cwd: repo, encoding: "utf8" });
    const before = "apps/web/src/before.ts";
    const shared = "export const shared = true;\n".repeat(20);
    try {
      git("init", "--quiet");
      git("config", "user.email", "test@example.com");
      git("config", "user.name", "Test");
      NodeFS.mkdirSync(NodePath.join(repo, "apps/web/src"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(repo, before), shared + "export const native = isElectron;\n");
      git("add", ".");
      git("commit", "--quiet", "-m", "base");
      const base = git("rev-parse", "HEAD").trim();
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(repo, after)), { recursive: true });
      git("mv", before, after);
      NodeFS.writeFileSync(NodePath.join(repo, after), shared);
      git("add", ".");
      const selected = (since) => selectVerificationSkills(gitChangedFiles(repo, since),
        (file) => NodeFS.existsSync(NodePath.join(repo, file)) ? NodeFS.readFileSync(NodePath.join(repo, file), "utf8") : null,
        (file) => gitRemovedLines(repo, file, since));
      NodeAssertStrict.deepEqual(selected(null), expected);
      git("commit", "--quiet", "-m", "rename and remove native branch");
      NodeAssertStrict.deepEqual(selected(base), expected);
    } finally {
      NodeFS.rmSync(repo, { recursive: true, force: true });
    }
  });
}

function labels(plan) {
  return plan.jobs.map((job) => job.label);
}

function planWithFiles(files, contents) {
  return planChecks({
    files,
    workspaces: WORKSPACES,
    since: null,
    exists: everyFileExists,
    listFiles: (dir) => Object.keys(contents).filter((file) => file.startsWith(`${dir}/`)),
    readFile: (file) => contents[file],
  });
}

function selectedTests(plan) {
  return plan.jobs
    .filter((job) => job.label.startsWith("test "))
    .flatMap((job) => job.args.slice(3).filter((arg) => !arg.startsWith("-")));
}

NodeTest.test("changed product files select their app and integrated verification skills", () => {
  const cases = [
    { files: ["apps/server/src/route.ts"], expected: ["verify-mcode-api"] },
    { files: ["packages/contracts/src/event.ts"], expected: ["verify-mcode-api", "verify-mcode"] },
    { files: ["packages/providers/src/adapter.ts"], expected: ["verify-mcode-api", "verify-mcode"] },
    { files: ["packages/thread-orchestration/src/turn.ts"], expected: ["verify-mcode-api"] },
    { files: ["packages/agent-model/src/session.ts"], expected: ["verify-mcode-api"] },
    { files: ["packages/shared/src/id.ts"], expected: ["verify-mcode-api"] },
    { files: ["apps/web/src/view.tsx"], content: "export const view = 'web';", expected: ["verify-mcode-web"] },
    {
      files: ["apps/web/src/bridge.ts"], content: "export const native = false;", removed: "window.desktopBridge.open();",
      expected: ["verify-mcode-web", "verify-mcode-desktop", "verify-mcode"],
    },
    {
      files: ["apps/web/src/platform.ts"], content: "export const native = false;", removed: "export const native = isElectron;",
      expected: ["verify-mcode-web", "verify-mcode-desktop", "verify-mcode"],
    },
    {
      files: ["apps/web/src/deleted.ts"], content: null, removed: "window.desktopBridge.open();",
      expected: ["verify-mcode-web", "verify-mcode-desktop", "verify-mcode"],
    },
    { files: ["apps/web/src/view.tsx"], removed: "export const view = 'web';", expected: ["verify-mcode-web"] },
    { files: ["apps/desktop/src/main.ts"], expected: ["verify-mcode-desktop"] },
    {
      files: ["apps/web/src/bridge.ts"], content: "window.desktopBridge.open();",
      expected: ["verify-mcode-web", "verify-mcode-desktop", "verify-mcode"],
    },
    {
      files: ["apps/web/src/platform.ts"], content: "export const native = isElectron;",
      expected: ["verify-mcode-web", "verify-mcode-desktop", "verify-mcode"],
    },
    {
      files: ["apps/web/src/features/preview/Browser.tsx"],
      expected: ["verify-mcode-web", "verify-mcode-desktop", "verify-mcode"],
    },
    {
      files: ["apps/server/src/route.ts", "apps/web/src/view.tsx"],
      expected: ["verify-mcode-api", "verify-mcode-web", "verify-mcode"],
    },
    {
      files: ["apps/server/src/route.ts", "apps/desktop/src/main.ts"],
      expected: ["verify-mcode-api", "verify-mcode-desktop", "verify-mcode"],
    },
    {
      files: ["apps/desktop/src/main.ts", "apps/web/src/view.tsx", "apps/server/src/route.ts"],
      expected: ["verify-mcode-api", "verify-mcode-web", "verify-mcode-desktop", "verify-mcode"],
    },
    { files: ["apps/server/src/a.test.ts", "apps/web/src/view.test.tsx", "packages/contracts/src/event.test.mjs"], expected: [] },
    { files: ["packages/providers/src/__tests__/adapter.ts", "apps/desktop/__tests__/main.ts"], expected: [] },
    { files: ["apps/web/src/e2e/browser.ts", "apps/server/src/route.e2e.ts"], expected: [] },
    { files: ["docs/guide.md", "apps/server/docs/example.ts", "apps/desktop/README.md"], expected: [] },
    { files: [".agents/skills/verify-mcode/SKILL.md", "scripts/agent/check-changed.mjs"], expected: [] },
    { files: ["apps/web/vite.config.ts", "packages/unrelated/src/index.ts"], expected: [] },
    { files: ["apps/web/src/deleted.ts"], content: null, expected: ["verify-mcode-web"] },
    { files: ["apps/web/src/features/preview/deleted.tsx"], content: null, expected: ["verify-mcode-web", "verify-mcode-desktop", "verify-mcode"] },
    { files: ["packages/providers/src/deleted.ts"], content: null, expected: ["verify-mcode-api", "verify-mcode"] },
    { files: ["apps/web/src/a.ts", "apps/web/src/b.ts"], expected: ["verify-mcode-web"] },
    { files: [], expected: [] },
  ];
  for (const { files, content = null, removed = "", expected } of cases) {
    NodeAssertStrict.deepEqual(selectVerificationSkills(files, () => content, () => removed), expected, files.join(", "));
  }
});

NodeTest.test("a shared package change runs tests in its workspace and typechecks its dependents", () => {
  const plan = planWithFiles(["packages/shared/src/id.ts"], {
    "packages/shared/src/id.test.ts": "",
    "packages/contracts/src/id.test.ts": "import { id } from '@mcode/shared/id';",
    "apps/web/src/id.test.ts": "",
  });

  NodeAssertStrict.deepEqual(labels(plan), [
    "test packages/shared (1 file)",
    "typecheck packages/shared",
    "typecheck packages/contracts",
    "typecheck apps/web",
    "lint 1 file",
    "Effect coverage",
    "server blocking-call budget",
  ]);
  NodeAssertStrict.deepEqual(selectedTests(plan), ["src/id.test.ts"]);
  NodeAssertStrict.deepEqual(plan.notes, []);
});

NodeTest.test("a changed test runs itself when it still exists", () => {
  const plan = planChecks({
    files: ["apps/web/src/live.test.tsx", "apps/web/src/deleted.test.ts"],
    workspaces: WORKSPACES,
    exists: (file) => file !== "apps/web/src/deleted.test.ts",
  });

  NodeAssertStrict.deepEqual(selectedTests(plan), ["src/live.test.tsx"]);
});

NodeTest.test("a changed source runs its named tests in other folders", () => {
  const plan = planWithFiles(["apps/web/src/stores/threadStore.ts"], {
    "apps/web/src/__tests__/threadStore.test.ts": "",
    "apps/web/src/features/threadStore-reasoning.test.ts": "",
    "apps/web/src/features/threadStoreMore.test.ts": "",
  });

  NodeAssertStrict.deepEqual(selectedTests(plan), [
    "src/__tests__/threadStore.test.ts",
    "src/features/threadStore-reasoning.test.ts",
  ]);
});

NodeTest.test("a changed source runs its owner test and defers five other importing tests", () => {
  const plan = planWithFiles(["apps/web/src/stores/threadStore.ts"], {
    "apps/web/src/__tests__/comment.test.ts": "// import '../stores/threadStore';",
    "apps/web/src/__tests__/dynamic.test.ts": "await import('../stores/threadStore');",
    "apps/web/src/__tests__/mock.test.ts": "vi.mock(\"@/stores/threadStore.ts\", () => ({}));",
    "apps/web/src/__tests__/reexport.test.ts": "export { threadStore } from '../stores/threadStore.js';",
    "apps/web/src/__tests__/static.test.ts": "import {\n  threadStore,\n} from '../stores/threadStore';",
    "apps/web/src/__tests__/side-effect.test.ts": "import '../stores/threadStore';",
    "apps/web/src/__tests__/threadStore.test.ts": "",
  });

  NodeAssertStrict.deepEqual(selectedTests(plan), ["src/__tests__/threadStore.test.ts"]);
  NodeAssertStrict.deepEqual(plan.deferred, [{ source: "apps/web/src/stores/threadStore.ts", tests: 5 }]);
});

NodeTest.test("an unowned source runs two importing tests without deferring any", () => {
  const plan = planWithFiles(["apps/web/src/helper.ts"], {
    "apps/web/src/first.test.ts": "import './helper';",
    "apps/web/src/second.test.ts": "vi.mock('@/helper');",
  });

  NodeAssertStrict.deepEqual(selectedTests(plan), ["src/first.test.ts", "src/second.test.ts"]);
  NodeAssertStrict.deepEqual(plan.deferred, []);
});

NodeTest.test("an unowned source defers four importing tests and selects none", () => {
  const plan = planWithFiles(["apps/web/src/helper.ts"], {
    "apps/web/src/first.test.ts": "import './helper';",
    "apps/web/src/second.test.ts": "vi.mock('@/helper');",
    "apps/web/src/third.test.ts": "export { helper } from './helper';",
    "apps/web/src/fourth.test.ts": "await import('./helper');",
  });

  NodeAssertStrict.deepEqual(selectedTests(plan), []);
  NodeAssertStrict.deepEqual(plan.deferred, [{ source: "apps/web/src/helper.ts", tests: 4 }]);
  NodeAssertStrict.deepEqual(plan.notes, []);
});

NodeTest.test("an unowned source runs exactly three importing tests at the limit", () => {
  const plan = planWithFiles(["apps/web/src/helper.ts"], {
    "apps/web/src/first.test.ts": "import './helper';",
    "apps/web/src/second.test.ts": "vi.mock('@/helper');",
    "apps/web/src/third.test.ts": "export { helper } from './helper';",
  });

  NodeAssertStrict.deepEqual(selectedTests(plan), ["src/first.test.ts", "src/second.test.ts", "src/third.test.ts"]);
  NodeAssertStrict.deepEqual(plan.deferred, []);
});

NodeTest.test("an import of a different module with the same file name does not select the test", () => {
  const plan = planWithFiles(["apps/web/src/features/narrative/types.ts"], {
    "apps/web/src/__tests__/narrative.test.ts": "import type { Segment } from '@/features/narrative/types';",
    "apps/web/src/__tests__/transport.test.ts": "import type { Call } from '../transport/types';",
    "apps/web/src/features/narrative/__tests__/local.test.ts": "import type { Segment } from '../types.js';",
    "apps/web/src/__tests__/folder.test.ts": "import { Segment } from '@/features/narrative';",
  });

  NodeAssertStrict.deepEqual(selectedTests(plan), [
    "src/__tests__/narrative.test.ts",
    "src/features/narrative/__tests__/local.test.ts",
  ]);
});

NodeTest.test("a changed index module is reached through its folder", () => {
  const plan = planWithFiles(["apps/web/src/features/narrative/index.ts"], {
    "apps/web/src/__tests__/folder.test.ts": "import { Segment } from '@/features/narrative';",
    "apps/web/src/__tests__/other.test.ts": "import { Row } from '@/features/other';",
  });

  NodeAssertStrict.deepEqual(selectedTests(plan), ["src/__tests__/folder.test.ts"]);
});

NodeTest.test("a source imported only by a non-test file does not select that importer's named tests", () => {
  const plan = planWithFiles(["apps/web/src/internal/projection.ts"], {
    "apps/web/src/stores/threadStore.ts": "import { project } from '../internal/projection';",
    "apps/web/src/features/consumer.ts": "import { threadStore } from '../stores/threadStore';",
    "apps/web/src/__tests__/threadStore-reasoning.test.ts": "",
    "apps/web/src/__tests__/consumer.test.ts": "",
    "apps/web/src/__tests__/view.test.ts": "import { threadStore } from '../stores/threadStore';",
  });

  NodeAssertStrict.deepEqual(selectedTests(plan), []);
  NodeAssertStrict.deepEqual(plan.notes, ["no direct tests for apps/web/src/internal/projection.ts"]);
  NodeAssertStrict.deepEqual(plan.deferred, []);
});

NodeTest.test("a source without related tests reports the gap and starts no test job", () => {
  const plan = planWithFiles(["apps/web/src/internal/uncovered.ts"], {
    "apps/web/src/__tests__/unrelated.test.ts": "",
  });

  NodeAssertStrict.deepEqual(labels(plan), ["typecheck apps/web", "lint 1 file", "Effect coverage"]);
  NodeAssertStrict.deepEqual(plan.notes, ["no direct tests for apps/web/src/internal/uncovered.ts"]);
});

NodeTest.test("a deleted file still selects its workspace but never reaches the linter, and docs are not linted", () => {
  const plan = planChecks({
    files: ["apps/server/src/gone.ts", "apps/server/README.md"],
    workspaces: WORKSPACES,
    since: null,
    exists: (file) => file !== "apps/server/src/gone.ts",
    listFiles: () => [],
  });

  NodeAssertStrict.deepEqual(labels(plan), ["typecheck apps/server", "Effect coverage", "server blocking-call budget"]);
  NodeAssertStrict.deepEqual(plan.notes, ["no direct tests for apps/server/src/gone.ts"]);
});

NodeTest.test("a shared config change says the scoped run cannot vouch for it", () => {
  const plan = planChecks({ files: ["tsconfig.base.json"], workspaces: WORKSPACES, since: null, exists: everyFileExists });

  NodeAssertStrict.deepEqual(plan.jobs, [{ label: "server blocking-call budget", cwd: ".", args: ["run", "check:server-blocking"] }]);
  NodeAssertStrict.match(plan.notes[0], /tsconfig\.base\.json/);
  NodeAssertStrict.equal(plan.notes[0], "Shared config changed (tsconfig.base.json): scoped checks cannot vouch for it. CI runs the full lint, typecheck, and test suites for it.");
});

NodeTest.test("server source, checker policy, and tsconfig changes select one root blocking-call check", () => {
  const triggeringFiles = [
    "apps/server/src/route.ts",
    "apps/server/package.json",
    "packages/shared/src/id.ts",
    "packages/shared/package.json",
    "scripts/agent/server-blocking/policy.json",
    "scripts/agent/server-blocking/inspect.mjs",
    "scripts/agent/check-server-blocking.mjs",
    "tsconfig.json",
    "tsconfig.base.json",
    "apps/web/tsconfig.app.json",
  ];
  const blockingJob = { label: "server blocking-call budget", cwd: ".", args: ["run", "check:server-blocking"] };
  for (const { files, expected } of [
    ...triggeringFiles.map((file) => ({ files: [file], expected: [blockingJob] })),
    { files: triggeringFiles, expected: [blockingJob] },
    { files: ["docs/guide.md", "README.md", "apps/web/src/view.tsx", "scripts/agent/agent-up.mjs"], expected: [] },
    { files: [], expected: [] },
  ]) {
    const plan = planChecks({ files, workspaces: [], exists: () => false, listFiles: () => [] });
    NodeAssertStrict.deepEqual(plan.jobs.filter((job) => job.label === "server blocking-call budget"), expected, files.join(", "));
  }
});

NodeTest.test("a caller-only edit runs full Effect coverage to recheck unchanged helper owners", () => {
  const plan = planWithFiles(["apps/server/src/caller.ts"], {
    "apps/server/src/caller.ts": 'import { open } from "./helper.js"; open();',
    "apps/server/src/helper.ts": 'export function open() { return new WebSocket("ws://localhost"); }',
  });

  NodeAssertStrict.deepEqual(plan.jobs.filter((job) => job.label === "Effect coverage"), [
    { label: "Effect coverage", cwd: ".", args: ["run", "check:effect-coverage"] },
  ]);
});

NodeTest.test("Effect coverage runs for every scanned area and extension, including deleted sources", () => {
  for (const area of ["apps/server", "packages/providers", "packages/shared", "packages/agent-model", "packages/browser-conformance", "apps/desktop/src", "apps/web"]) {
    for (const extension of ["ts", "tsx", "js", "mjs", "cjs"]) {
      for (const present of [true, false]) {
        const file = `${area}/owner.${extension}`;
        const plan = planChecks({ files: [file], workspaces: [], exists: () => present });
        NodeAssertStrict.deepEqual(plan.jobs.filter((job) => job.label === "Effect coverage"), [
          { label: "Effect coverage", cwd: ".", args: ["run", "check:effect-coverage"] },
        ], `${file}, present=${present}`);
      }
    }
  }
});

NodeTest.test("Effect coverage policy or scanner changes select one full scan without source edits", () => {
  const policy = "scripts/agent/effect-coverage-allowlist.json";
  const scanner = "scripts/agent/check-effect-coverage.mjs";
  for (const files of [[policy], [scanner], [policy, scanner]]) {
    const plan = planChecks({ files, workspaces: [], exists: () => false });
    NodeAssertStrict.deepEqual(plan.jobs, [
      { label: "Effect coverage", cwd: ".", args: ["run", "check:effect-coverage"] },
    ], files.join(", "));
  }
});

NodeTest.test("Effect coverage policy edits select scanner tests once alongside the full scan", () => {
  const policy = "scripts/agent/effect-coverage-allowlist.json";
  const scanner = "scripts/agent/check-effect-coverage.mjs";
  const scannerTest = "scripts/agent/__tests__/check-effect-coverage.test.mjs";
  for (const files of [[policy], [policy, scanner], [policy, scannerTest]]) {
    const plan = planChecks({ files, workspaces: [], exists: (file) => file === scannerTest });
    NodeAssertStrict.deepEqual(plan.jobs.filter((job) => job.label !== "lint 1 file"), [
      { label: "Effect coverage", cwd: ".", args: ["run", "check:effect-coverage"] },
      { label: "agent script tests (1)", cwd: ".", args: ["scripts/agent/test-scripts.mjs", scannerTest] },
    ], files.join(", "));
  }
});

NodeTest.test("a deleted caller together with a policy edit selects one full scan and the scanner tests", () => {
  const caller = "apps/server/src/caller.ts";
  const policy = "scripts/agent/effect-coverage-allowlist.json";
  const scannerTest = "scripts/agent/__tests__/check-effect-coverage.test.mjs";
  const plan = planChecks({
    files: [caller, policy],
    workspaces: [],
    exists: (file) => file === scannerTest,
  });

  NodeAssertStrict.deepEqual(plan.jobs.filter((job) => job.label !== "server blocking-call budget"), [
    { label: "Effect coverage", cwd: ".", args: ["run", "check:effect-coverage"] },
    { label: "agent script tests (1)", cwd: ".", args: ["scripts/agent/test-scripts.mjs", scannerTest] },
  ]);
});

NodeTest.test("Effect coverage skips documentation and sources outside the scanner's areas", () => {
  const plan = planChecks({
    files: ["apps/server/README.md", "apps/web/package.json", "apps/desktop/scripts/build.ts", "packages/contracts/src/index.ts", "packages/shared-extra/src/index.ts", "scripts/agent/agent-up.mjs"],
    workspaces: [],
    exists: () => false,
  });
  NodeAssertStrict.deepEqual(plan.jobs, [
    { label: "server blocking-call budget", cwd: ".", args: ["run", "check:server-blocking"] },
  ]);
});
NodeTest.test("--full restores Vitest changed jobs for touched and dependent workspaces in either flag order", () => {
  for (const [argv, changed] of [
    [["--full"], "--changed"],
    [["--full", "--since", "origin/main"], "--changed=origin/main"],
    [["--since", "origin/main", "--full"], "--changed=origin/main"],
  ]) {
    const plan = planChecks({
      files: ["packages/shared/src/id.ts"],
      workspaces: WORKSPACES,
      exists: everyFileExists,
      ...parseCheckArgs(argv),
    });

    const jobs = plan.jobs.filter((job) => job.label.startsWith("test "));
    NodeAssertStrict.deepEqual(plan.deferred, []);
    NodeAssertStrict.deepEqual(jobs.map((job) => job.cwd), ["packages/shared", "packages/contracts", "apps/web"]);
    for (const job of jobs) {
      NodeAssertStrict.deepEqual(job.args, [
        "run", "test", "--", changed, "--passWithNoTests", "--reporter=dot", "--silent=passed-only",
      ]);
    }
  }
});

NodeTest.test("--since alone keeps direct selection and invalid arguments are refused", () => {
  const options = parseCheckArgs(["--since", "origin/main"]);
  NodeAssertStrict.deepEqual(options, { since: "origin/main", full: false, plan: false });
  NodeAssertStrict.throws(() => parseCheckArgs(["--since"]));
  NodeAssertStrict.throws(() => parseCheckArgs(["--full", "apps/web"]));

  const plan = planChecks({
    files: ["apps/server/src/a.test.ts"],
    workspaces: WORKSPACES,
    exists: everyFileExists,
    ...options,
  });
  NodeAssertStrict.deepEqual(selectedTests(plan), ["src/a.test.ts"]);
});

NodeTest.test("--plan combines with --since and --full in any order and refuses duplicates", () => {
  for (const argv of [
    ["--plan", "--since", "origin/main"],
    ["--since", "origin/main", "--plan"],
  ]) {
    NodeAssertStrict.deepEqual(parseCheckArgs(argv), { since: "origin/main", full: false, plan: true });
  }
  for (const argv of [
    ["--plan", "--full", "--since", "origin/main"],
    ["--since", "origin/main", "--plan", "--full"],
    ["--full", "--since", "origin/main", "--plan"],
  ]) {
    NodeAssertStrict.deepEqual(parseCheckArgs(argv), { since: "origin/main", full: true, plan: true });
  }
  NodeAssertStrict.throws(() => parseCheckArgs(["--plan", "--plan"]), /Usage:.*--plan/);
});

NodeTest.test("lint jobs batch long lists within the path limit without losing or duplicating files", () => {
  const files = Array.from({ length: 50 }, (_, index) => `apps/web/src/${index}-${"x".repeat(990)}.ts`);
  const jobs = lintJobs(files);

  NodeAssertStrict.equal(jobs.length, 3);
  NodeAssertStrict.deepEqual(jobs.flatMap((job) => job.args.slice(2)), files);
  for (const [index, job] of jobs.entries()) {
    NodeAssertStrict.deepEqual(job.args.slice(0, 2), ["x", "oxlint"]);
    NodeAssertStrict.ok(job.args.length > 2);
    NodeAssertStrict.ok(job.args.slice(2).join(" ").length <= 24_000);
    NodeAssertStrict.equal(job.label, `lint ${index < 2 ? 23 : 4} files (batch ${index + 1}/3)`);
  }
});

NodeTest.test("lint jobs isolate an oversized path and produce no job for an empty list", () => {
  const longPath = `${"x".repeat(24_001)}.ts`;
  const jobs = lintJobs(["before.ts", longPath, "after.ts"]);

  NodeAssertStrict.deepEqual(jobs.map((job) => job.args.slice(2)), [["before.ts"], [longPath], ["after.ts"]]);
  NodeAssertStrict.deepEqual(lintJobs([]), []);
  NodeAssertStrict.deepEqual(lintJobs(["single.ts"]), [{ label: "lint 1 file", cwd: ".", args: ["x", "oxlint", "single.ts"] }]);
});

NodeTest.test("an agent script change runs its own test file, and a changed test runs itself", () => {
  const present = new Set(["scripts/agent/__tests__/agent-up.test.mjs", "scripts/agent/__tests__/fixture-repo.test.mjs"]);
  const files = ["scripts/agent/agent-up.mjs", "scripts/agent/__tests__/fixture-repo.test.mjs", "scripts/agent/no-test.mjs"];

  NodeAssertStrict.deepEqual(agentTestFiles(files, (file) => present.has(file)), [
    "scripts/agent/__tests__/agent-up.test.mjs",
    "scripts/agent/__tests__/fixture-repo.test.mjs",
  ]);
});

NodeTest.test("changing process-tree runs every Electron harness test", () => {
  const directory = "scripts/agent/drive";
  const files = [`${directory}/process-tree.mjs`];
  const tests = [
    `${directory}/electron-session.test.mjs`,
    `${directory}/record-video.test.mjs`,
    `${directory}/stop-electron.test.mjs`,
  ];

  const plan = planChecks({
    files,
    workspaces: WORKSPACES,
    exists: (file) => files.includes(file) || tests.includes(file),
    listFiles: (dir) => dir === directory ? [...files, ...tests] : [],
  });

  const agentTests = plan.jobs.find((job) => job.args[0] === "scripts/agent/test-scripts.mjs");
  NodeAssertStrict.deepEqual(agentTests?.args.slice(1), tests);
});

NodeTest.test("a test summary line says when no test imports the change", () => {
  const job = { label: "test apps/web" };

  NodeAssertStrict.equal(
    summarize({ job, code: 0, output: " Test Files  2 passed (2)\n      Tests  34 passed (34)\n", seconds: 4.21 }),
    "PASS  test apps/web  (4.2s)  34 passed (34)",
  );
  NodeAssertStrict.equal(
    summarize({ job, code: 0, output: "No test files found, exiting with code 0\n", seconds: 1 }),
    "PASS  test apps/web  (1.0s)  no affected tests",
  );
});

// Each git call spawns a process. On a shared machine the dozen calls here can outlast Bun's 5 second default.
NodeTest.test("change detection reads staged, unstaged, untracked, and with --since the branch's commits", { timeout: 60_000 }, () => {
  const repo = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "check-changed-"));
  const git = (...args) => NodeChildProcess.execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  const write = (file, text) => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(repo, file)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(repo, file), text);
  };
  try {
    git("init", "--quiet", "--initial-branch=main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    write("base.ts", "1");
    write("edited.ts", "1");
    write("apps/web/src/platform.ts", "export const native = isElectron;\n");
    git("add", ".");
    git("commit", "--quiet", "-m", "base");
    git("switch", "--quiet", "-c", "feature");
    write("committed.ts", "1");
    git("add", ".");
    git("commit", "--quiet", "-m", "feature");
    write("apps/desktop/src/main.ts", "export const desktop = true;");
    write("apps/web/src/platform.ts", "export const native = false;\n");
    git("add", ".");
    git("commit", "--quiet", "-m", "desktop change");
    NodeAssertStrict.deepEqual(gitChangedFiles(repo, null), []);
    const committedFiles = gitChangedFiles(repo, "main");
    NodeAssertStrict.deepEqual(selectVerificationSkills(committedFiles.filter((file) => file.startsWith("apps/desktop/")), (file) => (
      NodeFS.readFileSync(NodePath.join(repo, file), "utf8")
    )), ["verify-mcode-desktop"]);
    NodeAssertStrict.deepEqual(selectVerificationSkills(committedFiles.filter((file) => file.startsWith("apps/web/")), (file) => (
      NodeFS.readFileSync(NodePath.join(repo, file), "utf8")
    ), (file) => gitRemovedLines(repo, file, "main")), ["verify-mcode-web", "verify-mcode-desktop", "verify-mcode"]);
    NodeAssertStrict.equal(gitRemovedLines(repo, "apps/web/src/platform.ts", null), "");
    write("apps/web/src/platform.ts", "window.desktopBridge.open();\n");
    git("add", "apps/web/src/platform.ts");
    git("commit", "--quiet", "-m", "bridge change");
    write("apps/web/src/platform.ts", "export const native = false;\n");
    NodeAssertStrict.equal(gitRemovedLines(repo, "apps/web/src/platform.ts", null), "-window.desktopBridge.open();");
    git("add", "apps/web/src/platform.ts");
    NodeAssertStrict.equal(gitRemovedLines(repo, "apps/web/src/platform.ts", null), "-window.desktopBridge.open();");
    write("edited.ts", "2");
    write("staged.ts", "1");
    git("add", "staged.ts");
    write("untracked.ts", "1");

    NodeAssertStrict.deepEqual(gitChangedFiles(repo, null), ["apps/web/src/platform.ts", "edited.ts", "staged.ts", "untracked.ts"]);
    NodeAssertStrict.deepEqual(gitChangedFiles(repo, "main"), ["apps/desktop/src/main.ts", "apps/web/src/platform.ts", "committed.ts", "edited.ts", "staged.ts", "untracked.ts"]);
  } finally {
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

for (const committed of [false, true]) {
  NodeTest.test(`${committed ? "committed" : "staged"} renames out of scanned areas still select Effect coverage`, { timeout: 60_000 }, () => {
    const repo = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "check-changed-rename-"));
    const git = (...args) => NodeChildProcess.execFileSync("git", args, { cwd: repo, encoding: "utf8" });
    const source = "apps/server/src/owner.ts";
    const destination = "docs/owner.ts";
    try {
      git("init", "--quiet", "--initial-branch=main");
      git("config", "user.email", "test@example.com");
      git("config", "user.name", "Test");
      git("config", "diff.renames", "true");
      NodeFS.mkdirSync(NodePath.join(repo, "apps/server/src"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(repo, source), "export const owner = 1;\n");
      git("add", ".");
      git("commit", "--quiet", "-m", "base");
      NodeFS.mkdirSync(NodePath.join(repo, "docs"));
      git("mv", source, destination);
      if (committed) git("commit", "--quiet", "-m", "move owner");

      const files = gitChangedFiles(repo, committed ? "HEAD~1" : null);
      const plan = planChecks({ files, workspaces: [], exists: () => false });
      NodeAssertStrict.deepEqual(plan.jobs, [
        { label: "Effect coverage", cwd: ".", args: ["run", "check:effect-coverage"] },
        { label: "server blocking-call budget", cwd: ".", args: ["run", "check:server-blocking"] },
      ]);
      NodeAssertStrict.deepEqual(files, [source, destination]);
    } finally {
      NodeFS.rmSync(repo, { recursive: true, force: true });
    }
  });
}

NodeTest.test("workspace patterns come from the array form and from the object form that carries a catalog", () => {
  NodeAssertStrict.deepEqual(workspacePatterns({ workspaces: ["packages/*", "apps/web"] }), ["packages/*", "apps/web"]);
  NodeAssertStrict.deepEqual(
    workspacePatterns({ workspaces: { packages: ["packages/*", "apps/web"], catalog: { effect: "~4.2.1" } } }),
    ["packages/*", "apps/web"],
  );
  NodeAssertStrict.deepEqual(workspacePatterns({}), []);
});
