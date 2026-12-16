import "reflect-metadata";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { ConfigService } from "../config-service.js";

vi.mock("node:os", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:os")>(),
  homedir: vi.fn(),
}));

describe("ConfigService discovery", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it.each(["CLAUDE.md", ".claude/CLAUDE.md"])("finds configuration and %s with an available CLI", async (instructions) => {
    const root = await NodeFS.promises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "config-discovery-"));
    const home = NodePath.join(root, "home");
    const workspace = NodePath.join(root, "workspace");
    try {
      await NodeFS.promises.mkdir(NodePath.join(home, ".claude"), { recursive: true });
      await NodeFS.promises.mkdir(NodePath.join(workspace, ".claude"), { recursive: true });
      await NodeFS.promises.writeFile(NodePath.join(home, ".claude", "CLAUDE.md"), "user guidance");
      await NodeFS.promises.writeFile(NodePath.join(workspace, instructions), "project guidance");
      vi.mocked(NodeOS.homedir).mockReturnValue(home);
      vi.stubEnv("MCODE_CLAUDE_PATH", process.execPath);
      await expect(new ConfigService().discover(workspace)).resolves.toEqual({
        has_user_config: true, has_project_config: true, has_user_claude_md: true,
        has_project_claude_md: true, cli_path: process.execPath, cli_available: true,
      });
    } finally {
      await NodeFS.promises.rm(root, { recursive: true, force: true });
    }
  });

  it("reports missing configuration and a missing CLI without rejecting discovery", async () => {
    const root = await NodeFS.promises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "config-missing-"));
    try {
      const cli = NodePath.join(root, "missing-cli");
      vi.mocked(NodeOS.homedir).mockReturnValue(root);
      vi.stubEnv("MCODE_CLAUDE_PATH", cli);
      await expect(new ConfigService().discover(root)).resolves.toEqual({
        has_user_config: false, has_project_config: false, has_user_claude_md: false,
        has_project_claude_md: false, cli_path: cli, cli_available: false,
      });
    } finally {
      await NodeFS.promises.rm(root, { recursive: true, force: true });
    }
  });
});
