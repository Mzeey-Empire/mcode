import { describe, expect, it } from "bun:test";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { workspacePatterns } from "../check-changed.mjs";
import { BUN_OPTIONAL_INSPECT_OPTIONS, BUN_TEST_OPTIONAL_NUMERIC_OPTIONS, BUN_TEST_OPTIONAL_REF_OPTIONS, BUN_TEST_VALUE_OPTIONS } from "../bun-test-options.mjs";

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
    const manifest = JSON.parse(NodeFS.readFileSync("package.json", "utf8"));
    for (const pattern of workspacePatterns(manifest)) {
      const folders = pattern.endsWith("/*")
        ? NodeFS.readdirSync(pattern.slice(0, -2)).map((name) => `${pattern.slice(0, -1)}${name}`)
        : [pattern];
      for (const folder of folders) {
        const config = Bun.TOML.parse(NodeFS.readFileSync(`${folder}/bunfig.toml`, "utf8"));
        expect(config.test.preload.map((path) => NodePath.resolve(folder, path))).toContain(NodePath.join(root, "scripts/agent/refuse-bun-test.mjs"));
      }
    }
  });
  it("skips separate and inline option values while enforcing path scope", () => {
    const test = "./scripts/agent/__tests__/guard-agent-command.test.mjs";
    for (const options of [["--timeout", "30000"], ["-t", "allows background dev"], ["--test-name-pattern=allows background dev"], ["--timeout=30000", "--bail=1"]]) {
      const result = run([...options, test]);
      expect(result.status).toBe(0);
      expect(result.stderr).not.toContain(message);
    }
    expect(run(["--timeout", "30000", "apps/web/src/components/chat/__tests__/composer-overlay-layout.test.tsx"]).stderr).toContain(message);
    expect(run(["--conditions", "custom", test]).stderr).not.toContain(message);
    expect(run(["--env-file", ".env.example", test]).stderr).not.toContain(message);
    expect(run(["composer-overlay-layout"]).stderr).toContain(message);
    expect(run(["--conditions", "custom", test, "apps/web/src/components/chat/__tests__/composer-overlay-layout.test.tsx"]).stderr).toContain(message);
  }, 60_000);
  it("skips every value-taking option in both forms", () => {
    const guard = "scripts/agent/refuse-bun-test.mjs";
    const options = [...BUN_TEST_VALUE_OPTIONS];
    for (const inline of [false, true]) {
      const args = options.flatMap((option) => inline ? [`${option}=value`] : [option, "value"]);
      const result = NodeChildProcess.spawnSync(process.execPath, [guard, "test", ...args, "scripts/agent/__tests__/guard-agent-command.test.mjs"], { cwd: root, encoding: "utf8", windowsHide: true });
      expect(result.status).toBe(0);
    }
    const numeric = NodeChildProcess.spawnSync(process.execPath, [guard, "test", "--bail", "3", "--parallel", "2", "scripts/agent/__tests__/guard-agent-command.test.mjs"], { cwd: root, encoding: "utf8", windowsHide: true });
    expect(numeric.status).toBe(0);
  }, 30_000);
  it("knows every value-taking option the installed Bun lists", () => {
    const help = [["test", "--help"], ["--help"]]
      .map((args) => NodeChildProcess.spawnSync(process.execPath, args, { cwd: root, encoding: "utf8", windowsHide: true }).stdout)
      .join("\n");
    const listed = [...help.matchAll(/^\s+(?:(-\w), )?(--[\w-]+)=<val>/gm)].flatMap((match) => match.slice(1).filter(Boolean));
    expect(listed).toContain("--env-file");
    const known = new Set([...BUN_TEST_VALUE_OPTIONS, ...BUN_TEST_OPTIONAL_NUMERIC_OPTIONS, ...BUN_TEST_OPTIONAL_REF_OPTIONS, ...BUN_OPTIONAL_INSPECT_OPTIONS]);
    expect(listed.filter((option) => !known.has(option))).toEqual([]);
  });
});
