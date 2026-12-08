import { afterEach, describe, expect, it } from "bun:test";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const root = NodePath.resolve(import.meta.dir, "../../..");
const script = NodePath.join(root, "scripts/agent/hooks/lint-before-stop.mjs");
// Untracked files count as changed, so the hook must lint this one with the repository's real rules.
const fixture = NodePath.join(root, "scripts/agent/__tests__", `lint-before-stop-fixture-${process.pid}.ts`);

function stop(input) {
  return NodeChildProcess.spawnSync(process.execPath, [script], {
    input: JSON.stringify(input), encoding: "utf8", windowsHide: true,
    env: { ...process.env, CLAUDE_PROJECT_DIR: root },
  });
}

describe("lint before stop hook", () => {
  afterEach(() => NodeFS.rmSync(fixture, { force: true }));

  it("blocks a stop while a changed file fails oxlint and names the file", () => {
    NodeFS.writeFileSync(fixture, "// @ts-ignore\nexport const value = 1;\n");
    const result = stop({ hook_event_name: "Stop", stop_hook_active: false });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("oxlint fails on files you changed");
    expect(result.stderr).toContain(NodePath.basename(fixture));
  }, 120_000);

  it("lets the agent stop after it has already been blocked once", () => {
    NodeFS.writeFileSync(fixture, "// @ts-ignore\nexport const value = 1;\n");
    expect(stop({ hook_event_name: "Stop", stop_hook_active: true }).status).toBe(0);
  });
});
