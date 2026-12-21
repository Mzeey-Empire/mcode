import { disableReflectionMetadata, threadControlCompositionFixture } from "./thread-control-composition-test-support.js";
import * as NodeFSPromises from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkspaceEnvironmentService } from "../../projects/environment/workspace-environment-service.js";
import type { WorkspaceEnvironmentTerminalCommandExecutor } from "../../projects/environment/workspace-environment-service.js";
import { createCleanupActions } from "./cleanup-actions.js";

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => NodeFSPromises.rm(root, { recursive: true, force: true })));
});

async function dependencies() {
  const root = await NodeFSPromises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "mcode-cleanup-construction-"));
  roots.push(root);
  const prepared: string[] = [];
  const started: string[] = [];
  const prepare: WorkspaceEnvironmentTerminalCommandExecutor["prepare"] = async (input) => {
    prepared.push(input.script);
    return {
      kind: "ready",
      command: {
        snapshot: { checkoutPath: root, terminal: { executable: "sh", arguments: ["-c", input.script] } },
        start: async () => {
          started.push(input.script);
          return { kind: "exited", exitCode: 0, output: "", outputTruncated: false };
        },
        close: async () => ({ kind: "contained" }),
        waitForRelease: async () => undefined,
      },
    };
  };
  const environment = new WorkspaceEnvironmentService({
    mcodeDir: root,
    platform: "linux",
    threads: { findById: (id) => id === "thread-1"
      ? { id, workspace_id: "workspace-1", mode: "worktree", worktree_path: NodePath.join(root, "checkout") }
      : null },
    terminalCommands: { prepare },
  });
  await environment.save({ workspaceId: "workspace-1", sourceRevision: null, document: {
    version: "0.1.0",
    actions: [
      { id: "dev", name: "Development", command: { default: "run dev" } },
      { id: "cleanup", name: "Cleanup", command: { default: "run cleanup" }, runOnCleanup: true },
    ],
  } });
  return { environment, prepared, started };
}

describe("cleanup action construction", () => {
  it("bridges the built runner without preparing or starting commands", async () => {
    const inputs = await dependencies();
    const actions = createCleanupActions(inputs.environment);
    const fixture = await threadControlCompositionFixture();
    try {
      expect(fixture.construction.cleanup.mock.calls[0]?.[0].actions).toBe(fixture.root.cleanupActions);
    } finally { await fixture.close(); }
    expect(inputs.prepared).toEqual([]);
    expect(inputs.started).toEqual([]);
    await actions.run("thread-1");
    expect(inputs.prepared).toEqual(["run cleanup"]);
    expect(inputs.started).toEqual(["run cleanup"]);
  });

  it("constructs without metadata and leaves a missing thread's commands untouched", async () => {
    const inputs = await dependencies();
    disableReflectionMetadata();
    const actions = createCleanupActions(inputs.environment);

    await actions.run("missing-thread");
    expect(inputs.prepared).toEqual([]);
    expect(inputs.started).toEqual([]);
    await actions.run("thread-1");
    expect(inputs.started).toEqual(["run cleanup"]);
  });
});
