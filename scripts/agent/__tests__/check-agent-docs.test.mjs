import * as NodeAssertStrict from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

import { inspectRepository } from "../check-agent-docs.mjs";

function fixture(files, run) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-agent-docs-"));
  try {
    for (const [path, content] of Object.entries(files)) {
      const target = NodePath.join(root, path);
      NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
      NodeFS.writeFileSync(target, content);
    }
    NodeChildProcess.execFileSync("git", ["init", "--quiet", root]);
    NodeChildProcess.execFileSync("git", ["add", "."], { cwd: root });
    run(root);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
}

const skill = "---\nname: sample\ndescription: Sample skill.\n---\n";
const cases = [
  ["missing local anchor", { "README.md": "[section](guide.md#missing)", "guide.md": "# Present" }, "README.md", 1, "Anchor does not exist: guide.md#missing"],
  ["missing same-file anchor", { "README.md": "[section](#missing)" }, "README.md", 1, "Anchor does not exist: #missing"],
  ["fenced heading is not an anchor", { "README.md": "[section](guide.md#hidden)", "guide.md": "```md\n# Hidden\n```" }, "README.md", 1, "Anchor does not exist: guide.md#hidden"],
  ["AGENTS link", { "AGENTS.md": "[missing](missing.md)" }, "AGENTS.md", 1, "Link does not exist: missing.md"],
  ["CLAUDE link", { "CLAUDE.md": "[missing](missing.md)" }, "CLAUDE.md", 1, "Link does not exist: missing.md"],
  ["missing relative link", { "README.md": "Heading\n[missing](docs/missing.md#section)" }, "README.md", 2, "Link does not exist: docs/missing.md#section"],
  ["missing reference link", { "README.md": "[guide]: docs/missing.md" }, "README.md", 1, "Link does not exist: docs/missing.md"],
  ["missing repo path", { "README.md": "`apps/missing.ts:23`" }, "README.md", 1, "Repo path does not exist: apps/missing.ts:23"],
  ["unknown root script", { "README.md": "`bun run --shell system missing`", "package.json": '{"scripts":{"valid":"true"}}' }, "README.md", 1, "Unknown bun script missing in package.json"],
  ["unknown workspace script", { "README.md": "`bun run --cwd apps/web missing`", "apps/web/package.json": '{"scripts":{"valid":"true"}}' }, "README.md", 1, "Unknown bun script missing in apps/web/package.json"],
  ["workspace script cannot use root scripts", { "README.md": "`bun run --cwd apps/web root-only`", "package.json": '{"scripts":{"root-only":"true"}}', "apps/web/package.json": '{"scripts":{}}' }, "README.md", 1, "Unknown bun script root-only in apps/web/package.json"],
  ["runnable file resolves against --cwd", { "README.md": "`bun run --cwd apps/web scripts/tool.mjs`", "scripts/tool.mjs": "", "apps/web/package.json": '{"scripts":{}}' }, "README.md", 1, "Unknown bun script scripts/tool.mjs in apps/web/package.json"],
  ["missing Claude registration", { ".agents/skills/sample/SKILL.md": skill }, ".agents/skills/sample/SKILL.md", 1, "Skill name and description must match .claude/skills/sample/SKILL.md"],
  ["missing agent registration", { ".claude/skills/sample/SKILL.md": skill }, ".claude/skills/sample/SKILL.md", 1, "Skill name and description must match .agents/skills/sample/SKILL.md"],
  ["mismatched skill description", { ".agents/skills/sample/SKILL.md": skill, ".claude/skills/sample/SKILL.md": skill.replace("Sample skill.", "Other skill.") }, ".agents/skills/sample/SKILL.md", 1, "Skill name and description must match .claude/skills/sample/SKILL.md"],
  ["mismatched skill name", { ".agents/skills/sample/SKILL.md": skill, ".claude/skills/sample/SKILL.md": skill.replace("name: sample", "name: other") }, ".agents/skills/sample/SKILL.md", 1, "Skill name and description must match .claude/skills/sample/SKILL.md"],
  ["unregistered skill location", { "SKILL.md": skill }, "SKILL.md", 1, "SKILL.md must live in .agents/skills or .claude/skills"],
  ["duplicate ADR number", { "docs/adr/0040-a.md": "", "docs/adr/0040-b.md": "", "docs/README.md": "[a](adr/0040-a.md) [b](adr/0040-b.md)" }, "docs/adr", 1, "Duplicate ADR number 0040: 0040-a.md, 0040-b.md"],
  ["missing ADR index entry", { "docs/adr/0040-a.md": "", "docs/README.md": "" }, "docs/README.md", 1, "Missing ADR link: adr/0040-a.md"],
  ["ADR number outside four digits", { "docs/adr/040-a.md": "" }, "docs/adr/040-a.md", 1, "ADR filename must start with a 4-digit number"],
  ["baseline number with different filenames", { "docs/adr/0018-a.md": "", "docs/adr/0018-b.md": "", "docs/README.md": "[a](adr/0018-a.md) [b](adr/0018-b.md)" }, "docs/adr", 1, "Duplicate ADR number 0018: 0018-a.md, 0018-b.md"],
];

for (const [name, files, path, line, message] of cases) {
  NodeTest.test(`reports ${name}`, () => {
    fixture(files, (root) => {
      NodeAssertStrict.default.ok(inspectRepository(root).some((problem) =>
        problem.path === path && problem.line === line && problem.message === message));
    });
  });
}

NodeTest.test("accepts valid links, source locations, scripts, registrations and excluded prose", () => {
  fixture({
    "README.md": "# Here\n[file](docs/guide.md#l12) [folder](docs/) [line](apps/web/index.ts:12) [web](https://example.com) [mail](mailto:a@example.com) [anchor](#here)\n`apps/web/index.ts:12` `apps/<name>` `packages/*` `scripts/{name}` `docs/...` `.agents/$name`\n`bun run --shell system valid` `bun run --cwd apps/web valid` `bun --cwd apps/web run valid`",
    "docs/guide.md": "# L12",
    "apps/web/index.ts": "",
    "package.json": '{"scripts":{"valid":"true"}}',
    "apps/web/package.json": '{"scripts":{"valid":"true"}}',
    ".agents/skills/sample/SKILL.md": skill,
    ".claude/skills/sample/SKILL.md": skill,
    "AGENTS.md": "[guide](docs/guide.md)",
    "docs/research/snapshot.md": "`apps/missing.ts`",
    "docs/README.md": "[one](adr/0018-codex-app-server-owns-capability-catalogs.md) [two](adr/0018-use-the-visible-preview-for-agent-browser-automation.md)",
    "docs/adr/0018-codex-app-server-owns-capability-catalogs.md": "",
    "docs/adr/0018-use-the-visible-preview-for-agent-browser-automation.md": "",
  }, (root) => {
    NodeFS.writeFileSync(NodePath.join(root, "untracked.md"), "[missing](missing.md)");
    NodeAssertStrict.default.deepEqual(inspectRepository(root), []);
  });
});

NodeTest.test("CLI prints path and line and exits one for a broken document", () => {
  fixture({ "README.md": "Heading\n[missing](missing.md)" }, (root) => {
    const script = NodeURL.fileURLToPath(new URL("../check-agent-docs.mjs", import.meta.url));
    const result = NodeChildProcess.spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8" });
    NodeAssertStrict.default.equal(result.status, 1);
    NodeAssertStrict.default.equal(result.stderr.trim(), "README.md:2: Link does not exist: missing.md");
  });
});

for (const [name, files] of [
  ["placeholder working directories", { "README.md": "`bun run --cwd <workspace> typecheck` `bun --cwd packages/* run typecheck` `bun run --cwd ${workspace} typecheck`" }],
  ["existing runnable file", { "README.md": "`bun run scripts/agent/check-agent-docs.mjs`", "scripts/agent/check-agent-docs.mjs": "" }],
  ["heading slugs and duplicate suffixes", { "README.md": "# Hello, `World`! _name-\n# Hello, `World`! _name-\n[one](#hello-world-_name-) [two](#hello-world-_name--1) [other](guide.md#another-heading)", "guide.md": "Another Heading\n===\n~~~md\n# Hidden\n~~~" }],
  ["historical ADR prose", { "docs/adr/0040-record.md": "[old](gone.md) `apps/gone.ts` `bun run retired`", "docs/README.md": "[record](adr/0040-record.md)" }],
  ["document and skill relative paths", { ".agents/skills/sample/SKILL.md": `${skill}\n\`scripts/local.mjs\``, ".claude/skills/sample/SKILL.md": skill, ".agents/skills/sample/references/guide.md": "`scripts/local.mjs`", ".agents/skills/sample/scripts/local.mjs": "", "docs/guide.md": "`scripts/example.mjs`", "docs/scripts/example.mjs": "" }],
  ["ignored and generated paths", { "README.md": "`apps/web/cache/data.json` `packages/shared/dist/index.js`", ".gitignore": "apps/web/cache/\n" }],
  ["workspace scripts", { "apps/web/README.md": "`bun run local`", "apps/web/package.json": '{"scripts":{"local":"true"}}', "package.json": '{"scripts":{}}' }],
]) {
  NodeTest.test(`accepts ${name}`, () => {
    fixture(files, (root) => NodeAssertStrict.default.deepEqual(inspectRepository(root), []));
  });
}

// Whole-repository inspection took 17–114 s under slow disk IO (5.7 s even when idle).
NodeTest.test("real repository guidance passes", { timeout: 180_000 }, () => {
  const root = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
  NodeAssertStrict.default.deepEqual(inspectRepository(root), []);
});
