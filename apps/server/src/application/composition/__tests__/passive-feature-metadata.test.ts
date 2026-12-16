import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";
import { expect, it } from "vitest";

it("constructs settings, handoff and startup services without reflect metadata", () => {
  // A fresh process prevents another test's legacy container setup from supplying metadata.
  const result = NodeChildProcess.spawnSync(process.execPath, ["--eval", `
    import { strict as assert } from "node:assert";
    import { Database } from "bun:sqlite";
    assert.equal(Reflect.getMetadata, undefined);
    const { SettingsService } = await import("./src/features/settings/settings-service.ts").catch((cause) => { throw new Error("Settings composition import failed", { cause }); });
    const { createHandoffServices } = await import("./src/features/handoff/composition/create-handoff-services.ts").catch((cause) => { throw new Error("Handoff composition import failed", { cause }); });
    const { createThreadStartupServices } = await import("./src/features/thread-startup/composition/create-thread-startup-services.ts").catch((cause) => { throw new Error("Thread-startup composition import failed", { cause }); });
    const database = new Database(":memory:");
    const runner = {
      run() { throw new Error("Construction must not execute effects"); },
      start() { throw new Error("Construction must not start effects"); },
    };
    new SettingsService();
    createHandoffServices({ threads: {}, workspaces: {}, gitRepository: {}, gitWorktrees: {}, effectRunner: runner });
    createThreadStartupServices({ database, writer: {}, effectRunner: runner });
    assert.equal(Reflect.getMetadata, undefined);
    database.close();
    process.stdout.write("constructed without metadata");
  `], { cwd: NodeURL.fileURLToPath(new URL("../../../../", import.meta.url)), encoding: "utf8" });
  expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
  expect(result.stdout).toBe("constructed without metadata");
});
