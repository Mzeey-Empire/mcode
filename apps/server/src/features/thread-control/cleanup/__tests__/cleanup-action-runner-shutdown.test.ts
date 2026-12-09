import "reflect-metadata";
import * as NodeFSPromises from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Effect, Fiber, Layer } from "effect";
import { runWithLayer } from "../../../../../../../packages/shared/src/effect/testing.js";
import { WorkspaceEnvironmentService } from "../../../projects/index.js";
import type { WorkspaceEnvironmentTerminalCommandExecutor } from "../../../projects/environment/workspace-environment-service.js";
import type { TerminalCommandCompletion } from "../../../terminal/commands/terminal-command-service.js";
import { CleanupActionRunner } from "../cleanup-action-runner.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => NodeFSPromises.rm(root, { recursive: true, force: true })));
});

async function setup(prepare: WorkspaceEnvironmentTerminalCommandExecutor["prepare"]) {
  const root = await NodeFSPromises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "mcode-cleanup-shutdown-"));
  roots.push(root);
  const environment = new WorkspaceEnvironmentService({
    mcodeDir: root,
    platform: "linux",
    threads: { findById: () => ({ id: "thread", workspace_id: "workspace", mode: "worktree", worktree_path: root }) },
    terminalCommands: { prepare },
  });
  await environment.save({ workspaceId: "workspace", sourceRevision: null, document: {
    version: "0.1.0",
    actions: ["paused", "later"].map((id) => ({ id, name: id, command: { default: id }, runOnCleanup: true })),
  } });
  return new CleanupActionRunner(environment);
}

describe("cleanup action interruption", () => {
  // Removing the scoped release leaks the active and not-yet-started handles;
  // swallowing interruption as an ordinary command failure starts the next action.
  it("closes active and queued commands and admits no next action", async () => {
    const started = Promise.withResolvers<void>();
    const completion = Promise.withResolvers<TerminalCommandCompletion>();
    const starts: string[] = [];
    const closes: string[] = [];
    const runner = await setup(async ({ script }) => ({
      kind: "ready",
      command: {
        snapshot: { checkoutPath: "/checkout", terminal: { executable: "sh", arguments: [script] } },
        start: () => {
          starts.push(script);
          started.resolve();
          return completion.promise;
        },
        close: async () => {
          closes.push(script);
          completion.resolve({ kind: "exited", exitCode: 0, output: "", outputTruncated: false });
          return { kind: "contained" };
        },
        waitForRelease: async () => undefined,
      },
    }));

    await runWithLayer(Effect.scoped(Effect.gen(function* () {
      const running = yield* Effect.forkScoped(runner.runEffect("thread"));
      yield* Effect.promise(() => started.promise);
      yield* Fiber.interrupt(running);
    })), Layer.empty);

    expect(starts).toEqual(["paused"]);
    expect(closes).toEqual(["paused", "later"]);
  });

  // Making preparation interruptible can discard handles returned after cancellation.
  it("owns commands prepared while interruption is pending", async () => {
    const preparing = Promise.withResolvers<void>();
    const finishPreparation = Promise.withResolvers<void>();
    const starts: string[] = [];
    const closes: string[] = [];
    const runner = await setup(async ({ script }) => {
      if (script === "later") {
        preparing.resolve();
        await finishPreparation.promise;
      }
      return {
        kind: "ready",
        command: {
          snapshot: { checkoutPath: "/checkout", terminal: { executable: "sh", arguments: [script] } },
          start: async () => {
            starts.push(script);
            return { kind: "exited", exitCode: 0, output: "", outputTruncated: false };
          },
          close: async () => { closes.push(script); return { kind: "contained" }; },
          waitForRelease: async () => undefined,
        },
      };
    });

    await runWithLayer(Effect.scoped(Effect.gen(function* () {
      const running = yield* Effect.forkScoped(runner.runEffect("thread"));
      yield* Effect.promise(() => preparing.promise);
      const interruption = yield* Effect.forkScoped(Fiber.interrupt(running), { startImmediately: true });
      finishPreparation.resolve();
      yield* Fiber.join(interruption);
    })), Layer.empty);

    expect(starts).toEqual([]);
    expect(closes).toEqual(["paused", "later"]);
  });
});
