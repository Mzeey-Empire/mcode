import { describe, expect, it } from "bun:test";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const root = process.cwd();
const message = "bun test runs Bun's own test runner";
function run(args, cwd = root) {
  return NodeChildProcess.spawnSync(process.execPath, ["test", ...args], { cwd, encoding: "utf8", windowsHide: true });
}
describe("Bun test guard", () => {
  it("refuses workspace cwd, workspace paths and root discovery", () => {
    for (const result of [run([], NodePath.join(root, "apps/web")), run(["apps/web/src/components/chat/__tests__/composer-overlay-layout.test.tsx"]), run([])]) {
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(message);
    }
  }, 30_000);
  it("allows maintained script tests", () => {
    expect(run(["./scripts/agent/__tests__/guard-agent-command.test.mjs"]).stderr).not.toContain(message);
  }, 30_000);
  it("loads the guard in every workspace", () => {
    const { workspaces } = JSON.parse(NodeFS.readFileSync("package.json", "utf8"));
    for (const pattern of workspaces) {
      const folders = pattern.endsWith("/*")
        ? NodeFS.readdirSync(pattern.slice(0, -2)).map((name) => `${pattern.slice(0, -1)}${name}`)
        : [pattern];
      for (const folder of folders) {
        const config = Bun.TOML.parse(NodeFS.readFileSync(`${folder}/bunfig.toml`, "utf8"));
        expect(config.test.preload.map((path) => NodePath.resolve(folder, path))).toContain(NodePath.join(root, "scripts/agent/refuse-bun-test.mjs"));
      }
    }
  });
});
