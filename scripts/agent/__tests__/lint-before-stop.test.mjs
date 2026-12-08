import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const root = NodePath.resolve(import.meta.dir, "../../..");
let fixture;
function git(...args) {
  return NodeChildProcess.execFileSync("git", args, { cwd: fixture, encoding: "utf8", stdio: "pipe" });
}
function hook(name, input = {}) {
  return NodeChildProcess.spawnSync(process.execPath, [NodePath.join(root, `scripts/agent/hooks/${name}.mjs`)], {
    input: JSON.stringify({ session_id: "test-session", ...input }), encoding: "utf8", windowsHide: true,
    env: { ...process.env, CLAUDE_PROJECT_DIR: fixture },
  });
}
function writeError() {
  NodeFS.writeFileSync(NodePath.join(fixture, "broken.ts"), "// @ts-ignore\nexport const value = 1;\n");
}
function expectBlocked() {
  const result = hook("lint-before-stop");
  expect(result.status).toBe(2);
  expect(result.stderr).toContain("broken.ts");
  expect(result.stderr).toContain("oxlint fails on files you changed");
}
describe("lint before stop hook", () => {
  beforeEach(() => {
    fixture = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-stop-"));
    git("init", "--quiet");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "--quiet", "--allow-empty", "-m", "fixture");
    NodeFS.copyFileSync(NodePath.join(root, ".oxlintrc.json"), NodePath.join(fixture, ".oxlintrc.json"));
    NodeFS.writeFileSync(NodePath.join(fixture, ".gitignore"), "node_modules/\npackages/\n.dev/\n.oxlintrc.json\n.gitignore\n");
    NodeFS.symlinkSync(NodePath.join(root, "node_modules"), NodePath.join(fixture, "node_modules"), "junction");
    NodeFS.mkdirSync(NodePath.join(fixture, "packages"));
    NodeFS.symlinkSync(NodePath.join(root, "packages/oxlint-plugin"), NodePath.join(fixture, "packages/oxlint-plugin"), "junction");
  });
  afterEach(() => NodeFS.rmSync(fixture, { recursive: true, force: true }));
  it("ignores an unchanged pre-existing dirty file with lint errors", () => {
    writeError();
    expect(hook("record-session-baseline").status).toBe(0);
    expect(hook("lint-before-stop").status).toBe(0);
  }, 30_000);
  it("blocks a dirty file whose contents changed after the baseline", () => {
    NodeFS.writeFileSync(NodePath.join(fixture, "broken.ts"), "export const value = 1;\n");
    hook("record-session-baseline");
    writeError();
    expectBlocked();
  }, 30_000);
  it("blocks a new file added after the baseline", () => {
    hook("record-session-baseline");
    writeError();
    expectBlocked();
  }, 30_000);
  it("blocks a file committed after the baseline", () => {
    hook("record-session-baseline");
    writeError();
    git("add", "broken.ts");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "--quiet", "-m", "broken");
    expectBlocked();
  }, 30_000);
  it("lints uncommitted files without a baseline", () => {
    writeError();
    expectBlocked();
  }, 30_000);
  it("lets the agent stop after it has already been blocked once", () => {
    writeError();
    expect(hook("lint-before-stop", { stop_hook_active: true }).status).toBe(0);
  });
});
