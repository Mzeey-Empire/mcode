import { createMockApproval } from "@mcode/contracts/testing";
import { createAgentModelState } from "@mcode/contracts/compat/agent-model";
import type { ReplayStatus } from "@mcode/contracts/models/replay";
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useTerminalStore } from "@/features/terminal/state/terminalStore";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";

import { useApprovalStore } from "@/stores/approvalStore";
import * as transportRegistry from "@/transport";
import { WS_CHANNELS } from "@mcode/contracts/ws/channels";
import {
  createWsTransport,
  pushEmitter,
  parseLateTerminalCreateId,
  RpcTimeoutError,
} from "../ws-transport";

interface RpcRequest {
  readonly id: string;
  readonly method: string;
  readonly params: Record<string, unknown>;
}

function isRpcRequest(value: unknown): value is RpcRequest {
  return typeof value === "object" &&
    value !== null &&
    "id" in value &&
    typeof value.id === "string" &&
    "method" in value &&
    typeof value.method === "string" &&
    "params" in value &&
    typeof value.params === "object" &&
    value.params !== null &&
    !Array.isArray(value.params);
}

class TimeoutSocket {
  static readonly OPEN = 1;
  static instances: TimeoutSocket[] = [];

  onopen: (() => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string | ArrayBuffer }) => void) | null = null;
  readyState = 0;
  readonly requests: RpcRequest[] = [];
  respondToHeartbeats = true;

  constructor() {
    TimeoutSocket.instances.push(this);
  }

  close(): void {
    this.readyState = 3;
    this.onclose?.({ code: 1000, reason: "" });
  }

  send(raw: string | ArrayBuffer): void {
    if (typeof raw !== "string") return;
    const parsed: unknown = JSON.parse(raw);
    if (!isRpcRequest(parsed)) throw new Error("Expected an RPC request");
    this.requests.push(parsed);
    // A socket that stays silent is closed by the watchdog; these tests
    // exercise RPC timeouts on a live connection instead.
    if (parsed.method === "app.version" && this.respondToHeartbeats) {
      queueMicrotask(() => this.respond(parsed, "0.0.1"));
    }
  }

  open(): void {
    this.readyState = TimeoutSocket.OPEN;
    this.onopen?.();
  }

  respond(request: RpcRequest, result: unknown): void {
    this.onmessage?.({ data: JSON.stringify({ id: request.id, result }) });
  }

  /** Delivers an unsolicited server frame, which proves the socket is alive. */
  push(): void {
    this.onmessage?.({ data: JSON.stringify({ type: "push", channel: "liveness.fixture", data: {} }) });
  }
}

let clockSkewMs = 0;

/**
 * Moves the monotonic clock forward without running timers, as a sleeping
 * laptop or a blocked renderer does. Fake timers cannot do this: advancing
 * them fires every tick in between.
 */
function skipClientClock(ms: number): void {
  if (clockSkewMs === 0) {
    const fakeNow = performance.now.bind(performance);
    vi.spyOn(performance, "now").mockImplementation(() => fakeNow() + clockSkewMs);
  }
  clockSkewMs += ms;
}

const LEGACY_CAPABILITIES = {
  contractVersion: 0,
  backend: "legacy",
  publicFrameVersion: 0,
  recovery: { replay: true, checkpoint: true, gap: true },
};


function latestRequest(socket: TimeoutSocket, method: string): RpcRequest {
  const request = [...socket.requests].reverse().find((entry) => entry.method === method);
  if (!request) throw new Error(`Expected ${method} request`);
  return request;
}

describe("interactive RPC timeout recovery", () => {
  let transport: ReturnType<typeof createWsTransport>;
  let socket: TimeoutSocket;

  beforeEach(async () => {
    vi.useFakeTimers();
    clockSkewMs = 0;
    TimeoutSocket.instances = [];
    vi.stubGlobal("WebSocket", TimeoutSocket);
    transport = createWsTransport("ws://fixture.invalid");
    const initialSocket = TimeoutSocket.instances[0];
    if (!initialSocket) throw new Error("Expected initial WebSocket");
    socket = initialSocket;
    socket.open();
    await vi.advanceTimersByTimeAsync(0);
  });

  afterEach(() => {
    transport.close();
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("rejects an old subscription recovery after a seek and accepts the replacement", async () => {
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(0);
    const status: ReplayStatus = {
      fixtureId: "recovery-order", title: "Recording", rootThreadId: "replay-root", threadIds: ["replay-root"],
      generation: 1, cursor: 1, eventCount: 10, offsetMs: 1_000, durationMs: 60_000, playing: false,
      speed: 1, loop: null, error: null,
    };
    socket.respond(latestRequest(socket, "replay.list"), [status]);
    await vi.advanceTimersByTimeAsync(0);
    const pending = transport.setThreadSubscriptions!({ threadIds: status.threadIds });
    const outcome = pending.then(() => "applied", () => "rejected");
    await vi.advanceTimersByTimeAsync(0);
    const request = latestRequest(socket, "push.setThreadSubscriptions");
    socket.onmessage?.({ data: JSON.stringify({ type: "push", channel: "replay.status", data: { ...status, generation: 2 } }) });
    await vi.advanceTimersByTimeAsync(0);
    const recovery = (generation: number) => ({ phase: "recovery", threadId: "replay-root",
      replay: { fixtureId: status.fixtureId, generation }, epoch: `replay:${generation}`,
      acceptedThrough: 0, savedThrough: 0, retained: [], loss: "none",
      durable: { mode: "snapshot", threadId: "replay-root", snapshot: {
        revision: { conversationRevision: 1, rosterRevision: 0 }, state: createAgentModelState(),
      } },
    });
    socket.respond(request, { canonicalRecoveries: [recovery(1)] });
    await vi.advanceTimersByTimeAsync(0);
    expect(await outcome).toBe("rejected");

    const replacement = transport.setThreadSubscriptions!({ threadIds: status.threadIds });
    await vi.advanceTimersByTimeAsync(0);
    const result = { canonicalRecoveries: [recovery(2)] };
    socket.respond(latestRequest(socket, "push.setThreadSubscriptions"), result);
    await vi.advanceTimersByTimeAsync(0);
    expect(await replacement).toEqual(result);
  });

  it("applies a replay-tagged push on a strict channel and drops one from a stale generation", async () => {
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(0);
    const status: ReplayStatus = {
      fixtureId: "tagged-push", title: "Recording", rootThreadId: "replay-root", threadIds: ["replay-root"],
      generation: 1, cursor: 1, eventCount: 10, offsetMs: 1_000, durationMs: 60_000, playing: false,
      speed: 1, loop: null, error: null,
    };
    socket.respond(latestRequest(socket, "replay.list"), [status]);
    await vi.advanceTimersByTimeAsync(0);
    const delivered: unknown[] = [];
    const stop = [
      pushEmitter.on("backgroundCommand.changed", (data) => delivered.push(["backgroundCommand.changed", data])),
      pushEmitter.on("files.changed", (data) => delivered.push(["files.changed", data])),
    ];
    const push = (channel: string, data: unknown, generation: number) =>
      socket.onmessage?.({ data: JSON.stringify({ type: "push", channel, data, replay: { fixtureId: status.fixtureId, generation } }) });
    const files = { workspaceId: "workspace-1", threadId: "replay-root", wholeWorkspace: true };

    push("backgroundCommand.changed", { threadId: "replay-root" }, 1);
    push("files.changed", files, 1);
    // A seek moves the recording to generation 2; the old generation's pushes must no longer reach the stores.
    socket.onmessage?.({ data: JSON.stringify({ type: "push", channel: "replay.status", data: { ...status, generation: 2 } }) });
    await vi.advanceTimersByTimeAsync(0);
    push("backgroundCommand.changed", { threadId: "replay-root" }, 1);
    push("files.changed", files, 1);
    push("files.changed", { ...files, wholeWorkspace: false }, 2);
    stop.forEach((off) => off());

    expect(delivered).toEqual([
      ["backgroundCommand.changed", { threadId: "replay-root" }],
      ["files.changed", files],
      ["files.changed", { ...files, wholeWorkspace: false }],
    ]);
    // What the stores see still satisfies the strict contracts.
    for (const [channel, data] of delivered as Array<["backgroundCommand.changed" | "files.changed", unknown]>) {
      expect(WS_CHANNELS[channel].safeParse(data).success).toBe(true);
    }
  });

  it("reconciles the server workspace list on reconnect without listing twice on first connect", async () => {
    const reconcile = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(transportRegistry, "getTransport").mockReturnValue(transport);
    vi.stubGlobal("desktopBridge", { preview: { profiles: { reconcile } } });
    useWorkspaceStore.setState({ activeWorkspaceId: null, activeThreadId: null });
    expect(socket.requests.filter((request) => request.method === "workspace.list")).toEqual([]);
    const initialLoad = useWorkspaceStore.getState().loadWorkspaces();
    await vi.advanceTimersByTimeAsync(0);
    socket.respond(latestRequest(socket, "workspace.list"), [{ id: "11111111-1111-4111-8111-111111111111" }]);
    await initialLoad;
    expect(reconcile.mock.calls).toEqual([[["11111111-1111-4111-8111-111111111111"]]]);
    expect(socket.requests.filter((request) => request.method === "workspace.list")).toHaveLength(1);

    socket.close();
    await vi.advanceTimersByTimeAsync(1_000);
    const reconnected = TimeoutSocket.instances[1];
    if (!reconnected) throw new Error("Expected reconnect socket");
    reconnected.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(reconnected.requests.filter((request) => request.method === "workspace.list")).toHaveLength(1);
    reconnected.respond(latestRequest(reconnected, "workspace.list"), [{ id: "22222222-2222-4222-8222-222222222222" }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(reconcile.mock.calls).toEqual([
      [["11111111-1111-4111-8111-111111111111"]],
      [["22222222-2222-4222-8222-222222222222"]],
    ]);
  });

  it("restores server records on the first connection and refreshes them after reconnect", async () => {
    useTerminalStore.setState({ terminals: {}, ptyToThread: {}, activeTerminalByScope: {}, hasHydrated: false });
    useWorkspaceStore.setState({ activeWorkspaceId: null, activeThreadId: null });
    socket.respond(latestRequest(socket, "terminal.capabilities"), LEGACY_CAPABILITIES);
    await vi.advanceTimersByTimeAsync(0);
    socket.respond(latestRequest(socket, "terminal.listActive"), [
      { ptyId: "second", threadId: "thread", shell: "bash", createdAt: "2026-10-08T12:01:00.000Z" },
      { ptyId: "first", threadId: "thread", shell: "pwsh", state: "exited", exitCode: 7, createdAt: "2026-10-08T12:00:00.000Z" },
      { ptyId: "workspace-shell", threadId: "workspace", shell: "zsh" },
    ]);
    await vi.waitFor(() => expect(useTerminalStore.getState().hasHydrated).toBe(true));
    expect(useTerminalStore.getState().terminals.thread.map(({ id, label, state, exitCode }) =>
      [id, label, state, exitCode])).toEqual([
      ["first", "pwsh", "exited", 7], ["second", "bash", "running", undefined],
    ]);
    expect(useTerminalStore.getState().terminals.workspace.map(({ id, label }) => [id, label])).toEqual([["workspace-shell", "zsh"]]);

    socket.close();
    await vi.advanceTimersByTimeAsync(1_000);
    const reconnected = TimeoutSocket.instances[1];
    if (!reconnected) throw new Error("Expected reconnect socket");
    reconnected.open();
    await vi.advanceTimersByTimeAsync(0);
    reconnected.respond(latestRequest(reconnected, "terminal.capabilities"), LEGACY_CAPABILITIES);
    await vi.advanceTimersByTimeAsync(0);
    reconnected.respond(latestRequest(reconnected, "terminal.listActive"), [
      { ptyId: "second", threadId: "thread", shell: "bash", state: "exited", exitCode: 2 },
    ]);
    await vi.waitFor(() => expect(useTerminalStore.getState().ptyToThread).toEqual({ second: "thread" }));
    expect(useTerminalStore.getState().terminals.thread.map(({ id, state, exitCode }) => [id, state, exitCode])).toEqual([["second", "exited", 2]]);
    expect(useTerminalStore.getState().terminals.workspace).toBeUndefined();
  });

  it("hydrates app-wide pending approvals on the first connection and after reconnect", async () => {
    useApprovalStore.setState({ approvals: [] });
    const pendingStates = () => useApprovalStore.getState().approvals
      .map((item) => [item.requestId, item.threadId, item.settled]);
    const initial = latestRequest(socket, "approval.listPending");
    expect(initial.params).toEqual({});
    socket.respond(initial, [createMockApproval({ requestId: "req-b", threadId: "thread-b" })]);
    await vi.waitFor(() => expect(pendingStates()).toEqual([["req-b", "thread-b", false]]));

    socket.close();
    await vi.advanceTimersByTimeAsync(1_000);
    const reconnected = TimeoutSocket.instances[1];
    if (!reconnected) throw new Error("Expected reconnect socket");
    reconnected.open();
    await vi.advanceTimersByTimeAsync(0);
    const refreshed = latestRequest(reconnected, "approval.listPending");
    expect(refreshed.params).toEqual({});
    reconnected.respond(refreshed, [createMockApproval({ requestId: "req-c", threadId: "thread-c" })]);
    await vi.waitFor(() => expect(pendingStates()).toEqual([["req-c", "thread-c", false]]));
  });

  it("stops heartbeat requests when the transport is closed", async () => {
    await vi.advanceTimersByTimeAsync(5_000);
    const requestCount = socket.requests.length;
    transport.close();
    await vi.advanceTimersByTimeAsync(30_000);

    expect(socket.requests).toHaveLength(requestCount);
    expect(TimeoutSocket.instances).toHaveLength(1);
  });

  function probeCount(target: TimeoutSocket): number {
    return target.requests.filter((request) => request.method === "app.version").length;
  }

  function reconnect(): TimeoutSocket {
    const replacement = TimeoutSocket.instances[1];
    if (!replacement) throw new Error("Expected replacement WebSocket");
    return replacement;
  }

  /** Advances in one second steps, delivering a server push after each. */
  async function advanceWithPushes(ms: number): Promise<void> {
    for (let elapsed = 0; elapsed < ms; elapsed += 1_000) {
      await vi.advanceTimersByTimeAsync(1_000);
      socket.push();
    }
  }

  it("closes the socket when the probe stays unanswered for 60 seconds while push frames keep arriving", async () => {
    socket.respondToHeartbeats = false;
    // The first probe goes out at the 5 s tick.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(probeCount(socket)).toBe(1);

    for (let elapsed = 3_000; elapsed <= 57_000; elapsed += 3_000) {
      await vi.advanceTimersByTimeAsync(3_000);
      socket.push();
    }
    // The probe is now 59.999 s old.
    await vi.advanceTimersByTimeAsync(2_999);

    expect(socket.readyState).toBe(TimeoutSocket.OPEN);
    await vi.advanceTimersByTimeAsync(1);
    expect(socket.readyState).toBe(3);
    expect(TimeoutSocket.instances).toHaveLength(1);
  });

  it("keeps the socket open past two minutes while push frames flow and probes are answered", async () => {
    socket.respondToHeartbeats = false;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(probeCount(socket)).toBe(1);
    await advanceWithPushes(50_000);

    socket.respond(latestRequest(socket, "app.version"), "0.0.1");
    socket.respondToHeartbeats = true;
    await advanceWithPushes(70_000);

    expect(socket.readyState).toBe(TimeoutSocket.OPEN);
    expect(probeCount(socket)).toBeGreaterThan(1);
  });

  it("counts a binary frame as proof the server is alive", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    socket.respondToHeartbeats = false;

    // Frames stop being the only evidence at 60 s of silence, so binary frames
    // that are not counted would close the socket there, before the probe's
    // own 65 s limit.
    for (let elapsed = 0; elapsed < 63_000; elapsed += 3_000) {
      await vi.advanceTimersByTimeAsync(3_000);
      socket.onmessage?.({ data: new Uint8Array([0xff]).buffer });
    }
    await vi.advanceTimersByTimeAsync(1_999);

    expect(socket.readyState).toBe(TimeoutSocket.OPEN);
  });

  it("keeps the socket open when a probe reply arrives after 30 seconds", async () => {
    socket.respondToHeartbeats = false;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(probeCount(socket)).toBe(1);

    socket.respond(latestRequest(socket, "app.version"), "0.0.1");
    await vi.advanceTimersByTimeAsync(55_000);

    expect(socket.readyState).toBe(TimeoutSocket.OPEN);
    // The reply frees the probe slot, so the next interval probes again.
    expect(probeCount(socket)).toBe(2);
  });

  it("sends one probe at a time while the previous one is unanswered", async () => {
    socket.respondToHeartbeats = false;

    await vi.advanceTimersByTimeAsync(30_000);

    expect(probeCount(socket)).toBe(1);
  });

  it("probes again on a replacement socket after closing with a probe in flight", async () => {
    socket.respondToHeartbeats = false;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(probeCount(socket)).toBe(1);
    socket.close();
    await vi.advanceTimersByTimeAsync(1_000);
    const replacement = reconnect();
    replacement.open();
    await vi.advanceTimersByTimeAsync(0);

    await vi.advanceTimersByTimeAsync(65_000);

    expect(probeCount(replacement)).toBeGreaterThan(0);
    expect(replacement.readyState).toBe(TimeoutSocket.OPEN);
    expect(TimeoutSocket.instances).toHaveLength(2);
  });

  it("grants one wake grace after a client gap, then closes a silent socket", async () => {
    socket.respondToHeartbeats = false;
    await vi.advanceTimersByTimeAsync(5_000);
    skipClientClock(70_000);
    // This tick sees the gap: 45 s of silence is already counted, 15 s remain.
    await vi.advanceTimersByTimeAsync(5_000);

    await vi.advanceTimersByTimeAsync(14_999);
    expect(socket.readyState).toBe(TimeoutSocket.OPEN);
    await vi.advanceTimersByTimeAsync(1);
    expect(socket.readyState).toBe(3);
  });

  it("gives a probe sent before a client gap only the wake grace window to be answered", async () => {
    socket.respondToHeartbeats = false;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(probeCount(socket)).toBe(1);
    skipClientClock(70_000);
    // The gap tick finds the probe 65 s old, but the client could not hear the
    // reply while paused.
    await advanceWithPushes(5_000);
    expect(socket.readyState).toBe(TimeoutSocket.OPEN);

    await advanceWithPushes(14_000);
    expect(socket.readyState).toBe(TimeoutSocket.OPEN);
    await advanceWithPushes(1_000);
    expect(socket.readyState).toBe(3);
  });

  it("keeps the socket open when a probe reply arrives inside the wake grace window", async () => {
    socket.respondToHeartbeats = false;
    await vi.advanceTimersByTimeAsync(5_000);
    skipClientClock(70_000);
    await advanceWithPushes(5_000);
    await advanceWithPushes(5_000);

    socket.respond(latestRequest(socket, "app.version"), "0.0.1");
    socket.respondToHeartbeats = true;
    await advanceWithPushes(70_000);

    expect(socket.readyState).toBe(TimeoutSocket.OPEN);
  });

  it("keeps the socket open when a frame arrives inside the wake grace window", async () => {
    socket.respondToHeartbeats = false;
    await vi.advanceTimersByTimeAsync(5_000);
    skipClientClock(70_000);
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.advanceTimersByTimeAsync(2_000);
    socket.push();
    // The probe is answered too: a probe left open would close the socket at
    // the end of its own grace window, whatever frames arrive.
    socket.respond(latestRequest(socket, "app.version"), "0.0.1");
    socket.respondToHeartbeats = true;

    // Without the frame the grace window would have closed the socket at 25 s.
    await vi.advanceTimersByTimeAsync(48_000);

    expect(socket.readyState).toBe(TimeoutSocket.OPEN);
  });

  it("does not grant a second wake grace without inbound traffic", async () => {
    socket.respondToHeartbeats = false;
    await vi.advanceTimersByTimeAsync(5_000);
    skipClientClock(70_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(socket.readyState).toBe(TimeoutSocket.OPEN);

    skipClientClock(70_000);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(socket.readyState).toBe(3);
  });

  it("does not spend a probe's wake grace on a short pause that leaves its deadline unchanged", async () => {
    socket.respondToHeartbeats = false;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(probeCount(socket)).toBe(1);

    // A pause just over two intervals while the probe is 16 s old: the grace
    // window starts before the probe was sent, so it extends nothing.
    skipClientClock(11_000);
    await vi.advanceTimersByTimeAsync(5_000);
    socket.push();

    // A real sleep follows. The probe still has its one grace to spend here.
    skipClientClock(300_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(socket.readyState).toBe(TimeoutSocket.OPEN);

    await vi.advanceTimersByTimeAsync(14_999);
    expect(socket.readyState).toBe(TimeoutSocket.OPEN);
    await vi.advanceTimersByTimeAsync(1);
    expect(socket.readyState).toBe(3);
  });

  it("keeps the socket open when a probe reply arrives after a short pause and a long sleep", async () => {
    socket.respondToHeartbeats = false;
    await vi.advanceTimersByTimeAsync(5_000);
    skipClientClock(11_000);
    await vi.advanceTimersByTimeAsync(5_000);
    socket.push();
    skipClientClock(300_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(socket.readyState).toBe(TimeoutSocket.OPEN);

    socket.respond(latestRequest(socket, "app.version"), "0.0.1");
    socket.respondToHeartbeats = true;
    await vi.advanceTimersByTimeAsync(70_000);

    expect(socket.readyState).toBe(TimeoutSocket.OPEN);
  });

  it("does not spend the silence wake grace on a short pause that leaves its deadline unchanged", async () => {
    socket.respondToHeartbeats = false;
    await vi.advanceTimersByTimeAsync(5_000);

    // Inbound was last heard at connect, 16 s ago: the grace window starts
    // before that, so it extends nothing.
    skipClientClock(11_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(socket.readyState).toBe(TimeoutSocket.OPEN);

    // No inbound frame arrived in between, so nothing re-armed the grace.
    skipClientClock(300_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(socket.readyState).toBe(TimeoutSocket.OPEN);

    await vi.advanceTimersByTimeAsync(14_999);
    expect(socket.readyState).toBe(TimeoutSocket.OPEN);
    await vi.advanceTimersByTimeAsync(1);
    expect(socket.readyState).toBe(3);
  });

  it("gives an unanswered probe one wake grace even when push frames arrive between every paused tick", async () => {
    socket.respondToHeartbeats = false;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(probeCount(socket)).toBe(1);

    // First paused tick: the probe is 55 s old, so it is granted until 15 s
    // after the pause (client time 75 s). A push clears the silence grace but
    // must not re-arm the probe's.
    skipClientClock(50_000);
    await vi.advanceTimersByTimeAsync(5_000);
    socket.push();

    // Second paused tick, 11 s later: the probe is 56 s into its window.
    skipClientClock(6_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(socket.readyState).toBe(TimeoutSocket.OPEN);
    socket.push();

    // Third paused tick passes the 75 s deadline. Re-granting here would move
    // the same probe's deadline forward on every tick, forever.
    skipClientClock(6_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(socket.readyState).toBe(3);
  });

  it("does not shorten a silence window that is already shorter than the grace window", async () => {
    socket.respondToHeartbeats = false;
    await vi.advanceTimersByTimeAsync(5_000);
    skipClientClock(12_000);
    await vi.advanceTimersByTimeAsync(5_000);

    // 22 s of silence at the gap leaves 38 s, not the 15 s a reset would give.
    await vi.advanceTimersByTimeAsync(35_000);
    expect(socket.readyState).toBe(TimeoutSocket.OPEN);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(socket.readyState).toBe(3);
  });

  it("grants a new wake grace after the server has been heard from", async () => {
    socket.respondToHeartbeats = false;
    await vi.advanceTimersByTimeAsync(5_000);
    skipClientClock(70_000);
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.advanceTimersByTimeAsync(2_000);
    socket.push();
    // The probe is answered so the next gap tick sends a fresh one: an
    // unanswered probe gets only one grace, whatever frames arrive.
    socket.respond(latestRequest(socket, "app.version"), "0.0.1");
    await vi.advanceTimersByTimeAsync(0);

    skipClientClock(70_000);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(socket.readyState).toBe(TimeoutSocket.OPEN);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(socket.readyState).toBe(3);
  });

  it("does not let a settled probe from a replaced socket free the replacement's probe slot", async () => {
    socket.respondToHeartbeats = false;
    await vi.advanceTimersByTimeAsync(5_000);
    // Synchronous steps keep the old reply's continuation queued until the
    // replacement has sent its own probe, reproducing a reconnect boundary race.
    socket.respond(latestRequest(socket, "app.version"), "0.0.1");
    socket.close();
    vi.advanceTimersByTime(1_000);
    const replacement = reconnect();
    replacement.respondToHeartbeats = false;
    replacement.open();
    vi.advanceTimersByTime(5_000);
    await vi.advanceTimersByTimeAsync(0);

    await vi.advanceTimersByTimeAsync(10_000);

    expect(probeCount(replacement)).toBe(1);
  });

  it("keeps the 60 second limit when the wall clock moves backward", async () => {
    socket.respondToHeartbeats = false;
    await vi.advanceTimersByTimeAsync(30_000);
    vi.setSystemTime(new Date(Date.now() - 3_600_000));

    await vi.advanceTimersByTimeAsync(29_999);
    expect(socket.readyState).toBe(TimeoutSocket.OPEN);
    await vi.advanceTimersByTimeAsync(1);
    expect(socket.readyState).toBe(3);
  });

  it("ignores frames and probe replies from a replaced socket", async () => {
    socket.respondToHeartbeats = false;
    await vi.advanceTimersByTimeAsync(5_000);
    const oldProbe = latestRequest(socket, "app.version");
    socket.close();
    await vi.advanceTimersByTimeAsync(1_000);
    const replacement = reconnect();
    replacement.respondToHeartbeats = false;
    replacement.open();
    await vi.advanceTimersByTimeAsync(0);

    for (let elapsed = 0; elapsed < 60_000; elapsed += 3_000) {
      await vi.advanceTimersByTimeAsync(3_000);
      socket.push();
      socket.respond(oldProbe, "0.0.1");
    }

    expect(replacement.readyState).toBe(3);
  });

  it("bounds repeated model discovery requests and allows a later retry to complete", async () => {
    const first = transport.listProviderModels("codex");
    await vi.advanceTimersByTimeAsync(0);
    const firstRequest = latestRequest(socket, "provider.listModels");

    const firstTimeout = expect(first).rejects.toBeInstanceOf(RpcTimeoutError);
    await vi.advanceTimersByTimeAsync(10_000);
    await firstTimeout;

    socket.respond(firstRequest, [{ id: "late", name: "Late model" }]);
    const timedOutRetry = transport.listProviderModels("codex");
    await vi.advanceTimersByTimeAsync(0);
    const retryRequest = latestRequest(socket, "provider.listModels");
    expect(retryRequest.id).not.toBe(firstRequest.id);
    const retryTimeout = expect(timedOutRetry).rejects.toBeInstanceOf(RpcTimeoutError);
    await vi.advanceTimersByTimeAsync(10_000);
    await retryTimeout;

    const successfulRetry = transport.listProviderModels("codex");
    await vi.advanceTimersByTimeAsync(0);
    const successfulRequest = latestRequest(socket, "provider.listModels");
    socket.respond(successfulRequest, [{ id: "fresh", name: "Fresh model" }]);

    await expect(successfulRetry).resolves.toEqual([{ id: "fresh", name: "Fresh model" }]);
  });

  it("validates late create response shapes before cleanup", () => {
    expect(parseLateTerminalCreateId(
      "terminal.create",
      { ptyId: "pty-legacy", shell: "pwsh" },
    )).toBe("pty-legacy");
    expect(parseLateTerminalCreateId("terminal.create", { ptyId: 7 })).toBeNull();
  });

  it("retries terminal capability discovery after the previous selection timed out", async () => {
    const firstRequest = latestRequest(socket, "terminal.capabilities");
    const first = transport.terminalCapabilities();

    const firstTimeout = expect(first).rejects.toBeInstanceOf(RpcTimeoutError);
    await vi.advanceTimersByTimeAsync(10_000);
    await firstTimeout;

    socket.respond(firstRequest, LEGACY_CAPABILITIES);
    const retry = transport.terminalCapabilities();
    await vi.advanceTimersByTimeAsync(0);
    const retryRequest = latestRequest(socket, "terminal.capabilities");
    expect(retryRequest.id).not.toBe(firstRequest.id);
    socket.respond(retryRequest, LEGACY_CAPABILITIES);

    await expect(retry).resolves.toEqual(LEGACY_CAPABILITIES);
  });

  it("allows a retry and cleans up an earlier terminal create that finishes late", async () => {
    const capabilities = latestRequest(socket, "terminal.capabilities");
    // Data discovery must succeed so its retries do not replace the selection
    // while this test leaves only terminal.create unanswered.
    socket.respond(capabilities, { ...LEGACY_CAPABILITIES, dataChannel: { port: 4242 } });
    await vi.advanceTimersByTimeAsync(0);

    const first = transport.terminalCreate("thread-1");
    await vi.advanceTimersByTimeAsync(0);
    const firstRequest = latestRequest(socket, "terminal.create");

    const firstTimeout = expect(first).rejects.toBeInstanceOf(RpcTimeoutError);
    await vi.advanceTimersByTimeAsync(20_000);
    await firstTimeout;

    const retry = transport.terminalCreate("thread-1");
    await vi.advanceTimersByTimeAsync(0);
    const retryRequest = latestRequest(socket, "terminal.create");
    expect(retryRequest.id).not.toBe(firstRequest.id);

    socket.respond(firstRequest, { ptyId: "pty-late", shell: "pwsh" });
    await vi.advanceTimersByTimeAsync(0);
    const cleanup = latestRequest(socket, "terminal.kill");
    expect(cleanup.params).toEqual({ ptyId: "pty-late" });
    socket.respond(cleanup, undefined);

    socket.respond(retryRequest, { ptyId: "pty-fresh", shell: "pwsh" });
    await expect(retry).resolves.toEqual({ ptyId: "pty-fresh", shell: "pwsh" });
  });

  it("caps late terminal cleanup handlers when an open socket never responds", async () => {
    const capabilities = latestRequest(socket, "terminal.capabilities");
    socket.respond(capabilities, { ...LEGACY_CAPABILITIES, dataChannel: { port: 4242 } });
    await vi.advanceTimersByTimeAsync(0);

    for (let attempt = 0; attempt < 8; attempt++) {
      const create = transport.terminalCreate(`thread-${attempt}`);
      await vi.advanceTimersByTimeAsync(0);
      const timeout = expect(create).rejects.toBeInstanceOf(RpcTimeoutError);
      await vi.advanceTimersByTimeAsync(20_000);
      await timeout;
    }

    const cappedRetry = transport.terminalCreate("thread-after-cap");
    await expect(cappedRetry).rejects.toThrow(
      "Too many terminal creations are awaiting cleanup. Try again shortly.",
    );
    expect(socket.requests.filter((request) => request.method === "terminal.create")).toHaveLength(8);
  });
});
