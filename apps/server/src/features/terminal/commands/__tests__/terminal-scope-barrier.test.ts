import "reflect-metadata";
import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";
import type { WebSocket } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDefaultSettings } from "@mcode/contracts/models/settings";
import type { TerminalResolvedProfile } from "@mcode/contracts/models/terminal";
import { routeMessage, type RouterDeps } from "../../../../application/transport/ws-router.js";
import { _resetForTest, addClient, broadcast, subscribeClientToThread } from "../../../../application/transport/push.js";
import { createThreadPersistenceTestRuntime } from "../../../thread-control/testing/thread-persistence-test-runtime.js";
import { ThreadRepo } from "../../../thread-control/persistence/thread-repo.js";
import { WorkspaceRepo } from "../../../projects/persistence/workspace-repo.js";
import { InMemoryPtyHostAdapter } from "../../testing/in-memory-pty-host-adapter.js";
import { actionTerminalTestFixture, ACTION_TEST_THREAD, ACTION_TEST_WORKSPACE } from "../../testing/action-terminal-test-fixture.js";
import { TerminalCommandService } from "../terminal-command-service.js";

// Delay the filesystem boundary while retaining real metadata reads after release.
const barrier = vi.hoisted(() => ({
  held: new Map<string, { gate: Promise<void>; reached: () => void }>(),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const stat = async (path: Parameters<typeof actual.stat>[0]) => {
    const held = barrier.held.get(String(path));
    if (held) {
      held.reached();
      await held.gate;
    }
    return actual.stat(path);
  };
  return { ...actual, stat, default: { ...actual, stat } };
});

const profile: TerminalResolvedProfile = {
  id: "certified:linux-bash",
  name: "Bash",
  executable: "bash",
  arguments: [],
  source: "certified",
  platform: "linux",
};
const workspaceId = "00000000-0000-4000-8000-0000000000a1";
const heldThreadId = "00000000-0000-4000-8000-0000000000b1";
const otherThreadId = "00000000-0000-4000-8000-0000000000b2";

let root = "";

beforeEach(async () => {
  const scratch = NodePath.resolve("../../.dev");
  await NodeFSPromises.mkdir(scratch, { recursive: true });
  root = await NodeFSPromises.mkdtemp(NodePath.join(scratch, "terminal-barrier-"));
  _resetForTest();
});

afterEach(async () => {
  barrier.held.clear();
  _resetForTest();
  await NodeFSPromises.rm(root, { recursive: true, force: true });
});

/** Holds the next metadata reads of one path until the returned release is called. */
function holdMetadataReads(path: string) {
  let release!: () => void;
  let reached = false;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  barrier.held.set(path, { gate, reached: () => { reached = true; } });
  return {
    reached: () => reached,
    release: () => {
      barrier.held.delete(path);
      release();
    },
  };
}

/** Lets every already-queued timer, I/O callback and microtask run. */
async function flushEventLoop(): Promise<void> {
  for (let turn = 0; turn < 5; turn++) await new Promise<void>((resolve) => setImmediate(resolve));
}

function openSocket(received: string[]): WebSocket {
  return {
    readyState: 1,
    OPEN: 1,
    bufferedAmount: 0,
    terminate: vi.fn(),
    send: ((data: string, ...rest: unknown[]) => {
      received.push(String(data));
      const complete = rest.find((value) => typeof value === "function") as (() => void) | undefined;
      complete?.();
    }) as WebSocket["send"],
  } as unknown as WebSocket;
}

describe("Terminal scope check behind an external I/O barrier", () => {
  it("lets an unrelated Thread's requests and push finish while a scope check is held", async () => {
    const heldCheckout = NodePath.join(root, "held-checkout");
    const otherCheckout = NodePath.join(root, "other-checkout");
    await NodeFSPromises.mkdir(heldCheckout);
    await NodeFSPromises.mkdir(otherCheckout);
    const checkouts = new Map([[heldThreadId, heldCheckout], [otherThreadId, otherCheckout]]);
    const settings = getDefaultSettings();
    const commands = new TerminalCommandService({
      platform: "linux",
      profiles: { resolveLaunchProfile: async () => ({ requestedProfileId: "automatic" as const, resolvedProfile: profile }) },
      env: { getEnv: () => ({}) },
      settings: { get: () => settings },
      workspaces: { findById: (id) => id === workspaceId ? { id, path: root } : null },
      threads: {
        findById: (id) => checkouts.has(id)
          ? { id, workspace_id: workspaceId, mode: "worktree", worktree_path: checkouts.get(id) ?? null }
          : null,
      },
      resolveWorkingDir: (_workspacePath, _mode, worktreePath) => worktreePath ?? root,
    });
    const runtime = createThreadPersistenceTestRuntime();
    const workspace = await new WorkspaceRepo(runtime.reader, runtime.writer).create("Fixture", root, true);
    const threadRepo = new ThreadRepo(runtime.reader, runtime.writer);
    const otherThread = await threadRepo.create(workspace.id, "Unrelated Thread", "worktree", "unrelated");
    const received: string[] = [];
    const socket = openSocket(received);
    addClient(socket);
    subscribeClientToThread(socket, otherThread.id);

    const hold = holdMetadataReads(heldCheckout);
    let heldSettled = false;
    const heldPreparation = commands.prepare({
      scope: { kind: "thread", workspaceId, threadId: heldThreadId },
      script: "bun run setup",
      timeoutMs: 1_000,
    }).finally(() => { heldSettled = true; });
    await vi.waitFor(() => expect(hold.reached()).toBe(true));

    const listed = await routeMessage(JSON.stringify({ id: "list", method: "thread.listAll", params: {} }), { threadRepo } as RouterDeps);
    expect(listed).toMatchObject({ id: "list", result: [expect.objectContaining({ id: otherThread.id, title: "Unrelated Thread" })] });
    const unrelated = await commands.prepare({
      scope: { kind: "thread", workspaceId, threadId: otherThreadId },
      script: "bun run setup",
      timeoutMs: 1_000,
    });
    expect(unrelated).toMatchObject({ kind: "ready", command: { snapshot: { checkoutPath: otherCheckout } } });
    broadcast("turn.savingStatus", {
      threadId: otherThread.id,
      executionId: "00000000-0000-4000-8000-000000000001",
      mode: "durable",
    });
    expect(received.map((frame) => JSON.parse(frame))).toEqual([{
      type: "push",
      channel: "turn.savingStatus",
      data: { threadId: otherThread.id, executionId: "00000000-0000-4000-8000-000000000001", mode: "durable" },
    }]);

    await flushEventLoop();
    expect(heldSettled).toBe(false);
    hold.release();
    const prepared = await heldPreparation;
    expect(prepared).toMatchObject({ kind: "ready", command: { snapshot: { checkoutPath: heldCheckout } } });
    if (unrelated.kind === "ready") await unrelated.command.close();
    if (prepared.kind === "ready") await prepared.command.close();
  }, 30_000);

  it("keeps an existing Shell session running while another scope check is held", async () => {
    const host = new InMemoryPtyHostAdapter("1", "linux");
    const fixture = actionTerminalTestFixture(host, root, profile);
    try {
      const close = vi.spyOn(host, "close");
      const shell = await fixture.terminals.create(ACTION_TEST_THREAD, {
        executable: "bash",
        arguments: [],
        requestedProfileId: "automatic",
        resolvedProfile: profile,
      });
      const before = fixture.terminals.listActiveSessions();
      expect(before).toMatchObject([{ ptyId: shell.ptyId, state: "running", kind: "shell", cwd: root }]);

      const hold = holdMetadataReads(root);
      let settled = false;
      const preparation = fixture.commands.prepare({
        scope: { kind: "thread", workspaceId: ACTION_TEST_WORKSPACE, threadId: ACTION_TEST_THREAD },
        script: "bun run setup",
        timeoutMs: 1_000,
      }).finally(() => { settled = true; });
      await vi.waitFor(() => expect(hold.reached()).toBe(true));

      await fixture.terminals.write(shell.ptyId, "echo alive\n");
      host.emitOutput(shell.ptyId, new TextEncoder().encode("alive\n"));
      await flushEventLoop();
      expect(settled).toBe(false);
      expect(fixture.terminals.listActiveSessions()).toEqual(before);
      expect(close).not.toHaveBeenCalled();

      hold.release();
      const prepared = await preparation;
      expect(prepared.kind).toBe("ready");
      expect(fixture.terminals.listActiveSessions()).toEqual(before);
      expect(close).not.toHaveBeenCalled();
      if (prepared.kind === "ready") await prepared.command.close();
    } finally {
      await fixture.terminals.shutdown();
    }
  }, 30_000);
});
