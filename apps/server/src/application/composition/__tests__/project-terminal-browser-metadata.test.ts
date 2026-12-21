import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";
import { expect, it } from "vitest";

it("builds worktree persistence, terminal preferences and browser services without reflect metadata", () => {
  // A fresh process prevents legacy test setup from supplying metadata to these compositions.
  const result = NodeChildProcess.spawnSync(process.execPath, ["--eval", `
    import { strict as assert } from "node:assert";
    import { Database } from "bun:sqlite";
    assert.equal(Reflect.getMetadata, undefined);
    const { createWorktreeRepository } = await import("./src/features/projects/composition/create-worktree-repository.ts");
    const { createTerminalPreferences } = await import("./src/features/terminal/composition/create-terminal-preferences.ts");
    const { createBrowserAutomation } = await import("./src/features/browser-automation/composition/create-browser-automation.ts");
    const { SettingsService } = await import("./src/features/settings/settings-service.ts");
    const database = new Database(":memory:");
    try {
      const dependencies = { database, writer: {} };
      createWorktreeRepository(dependencies);
      createTerminalPreferences({ ...dependencies, settings: new SettingsService(), hostRuntime: {
        platform: "linux", architecture: "x64", nodeAbi: "test",
      } });
      const browser = createBrowserAutomation();
      assert.equal(browser.sessionLease.credentials, browser.credentials);
      browser.sessionLease.shutdown();
      assert.equal(Reflect.getMetadata, undefined);
      process.stdout.write("constructed without metadata");
    } finally {
      database.close();
    }
  `], { cwd: NodeURL.fileURLToPath(new URL("../../../../", import.meta.url)), encoding: "utf8" });
  expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
  expect(result.stdout).toBe("constructed without metadata");
});
