// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeTerminalDataFrame } from "@mcode/contracts/ws/terminal-legacy-binary";
import { useTerminalStore } from "@/features/terminal/state/terminalStore";
import { createWsTransport } from "../ws-transport";
import { onPtyInputRejected } from "@/features/terminal/adapters/pty-data-registry";
import { closeNeedsConfirm } from "@/features/terminal/surfaces/terminalTabs";
import { TerminalDataPlane } from "../../../../server/src/features/terminal/io/terminal-data-plane";

const CAPABILITIES = {
  contractVersion: 0,
  backend: "legacy",
  publicFrameVersion: 0,
  recovery: { replay: true, checkpoint: true, gap: true },
  dataChannel: { port: 4242 },
};

/** A browser WebSocket stand-in that records what the client sends. */
class FakeSocket {
  static readonly OPEN = 1;
  static instances: FakeSocket[] = [];

  onopen: (() => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string | ArrayBuffer }) => void) | null = null;
  binaryType = "blob";
  readyState = 0;
  readonly sent: string[] = [];
  dropAfterWrites: number | null = null;

  constructor(readonly url: string) {
    FakeSocket.instances.push(this);
  }

  send(raw: string | ArrayBuffer): void {
    if (typeof raw !== "string") return;
    this.sent.push(raw);
    if (JSON.parse(raw).t === "write" && this.dropAfterWrites !== null) {
      this.dropAfterWrites -= 1;
      if (this.dropAfterWrites === 0) this.serverClose();
    }
    // The main socket's watchdog probes with app.version; a silent socket would be closed.
    const frame = JSON.parse(raw) as { id?: string; method?: string };
    if (frame.method === "app.version") queueMicrotask(() => this.reply(frame.id ?? "", "0.0.1"));
  }

  close(): void {
    this.serverClose(1000);
  }

  open(): void {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
  }

  serverClose(code = 1006): void {
    this.readyState = 3;
    this.onclose?.({ code, reason: "" });
  }

  reply(id: string, result: unknown): void {
    this.deliver(JSON.stringify({ id, result }));
  }

  deliver(data: string | ArrayBuffer): void {
    this.onmessage?.({ data });
  }

  frames(): Array<Record<string, unknown>> {
    return this.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
  }
}

function dataSockets(): FakeSocket[] {
  return FakeSocket.instances.filter((socket) => socket.url.includes("terminalData=1"));
}

function latestCapabilitiesRequest(main: FakeSocket): string {
  const request = [...main.frames()].reverse().find((frame) => frame.method === "terminal.capabilities");
  if (typeof request?.id !== "string") throw new Error("Expected a terminal.capabilities request");
  return request.id;
}

function binaryFrame(ptyId: string, seq: number, text: string): ArrayBuffer {
  const frame = encodeTerminalDataFrame(ptyId, seq, new TextEncoder().encode(text));
  return frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength) as ArrayBuffer;
}

describe("terminal data socket", () => {
  let transport: ReturnType<typeof createWsTransport>;
  let main: FakeSocket;

  beforeEach(async () => {
    vi.useFakeTimers();
    FakeSocket.instances = [];
    useTerminalStore.setState({ terminals: {}, ptyToThread: {}, activeTerminalByScope: {} });
    vi.stubGlobal("WebSocket", FakeSocket);
    transport = createWsTransport("ws://fixture.invalid:4000/?token=secret");
    main = FakeSocket.instances[0]!;
    main.open();
    await vi.advanceTimersByTimeAsync(0);
    main.reply(latestCapabilitiesRequest(main), CAPABILITIES);
    await vi.advanceTimersByTimeAsync(0);
  });

  afterEach(() => {
    transport.close();
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("keeps the configured remote endpoint and authentication query", () => {
    expect(dataSockets().map((socket) => socket.url)).toEqual(["ws://fixture.invalid:4000/?token=secret&terminalData=1"]);
  });

  it("keeps an approval-pending action pending after a worker snapshot", async () => {
    useTerminalStore.getState().addTerminal("thread", "pending", "web", {
      kind: "action", actionId: "web", runSeq: 0, state: "pending",
    });
    const plane = new TerminalDataPlane({
      frame: () => undefined, actionOutput: () => undefined,
      releaseExit: () => undefined, overflow: () => undefined,
    }, { scrollback: 1_000, highBytes: 1_048_576, lowBytes: 524_288 });
    plane.open("pending");
    const data = dataSockets()[0]!;
    data.open();
    data.deliver(JSON.stringify(plane.lifecycleSnapshot()));
    const terminal = useTerminalStore.getState().terminals.thread[0]!;
    expect(terminal.state).toBe("pending");
    await expect(closeNeedsConfirm(terminal, "always")).resolves.toBe(false);
  });

  it.each(["failed", "portless"])("recovers %s capabilities without mounting a terminal", async (discovery) => {
    transport.close();
    FakeSocket.instances = [];
    transport = createWsTransport("ws://fixture.invalid:4000/?token=secret");
    main = FakeSocket.instances[0]!;
    main.open();
    await vi.advanceTimersByTimeAsync(0);
    const id = latestCapabilitiesRequest(main);
    if (discovery === "failed") {
      main.deliver(JSON.stringify({ id, error: { code: -32603, message: "Temporary discovery failure" } }));
    } else {
      main.reply(id, { ...CAPABILITIES, dataChannel: undefined });
    }
    await vi.advanceTimersByTimeAsync(5_000);
    expect(latestCapabilitiesRequest(main)).not.toBe(id);
    main.reply(latestCapabilitiesRequest(main), CAPABILITIES);
    await vi.advanceTimersByTimeAsync(0);
    expect(dataSockets()).toHaveLength(1);
    useTerminalStore.getState().addTerminal("thread", "recovered", "shell", { runSeq: 1, state: "running" });
    const data = dataSockets()[0]!;
    data.open();
    data.deliver(JSON.stringify({ t: "lifecycle", ptyId: "recovered", runSeq: 1, exitCode: 7 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(useTerminalStore.getState().terminals.thread[0]).toMatchObject({ state: "exited", exitCode: 7 });
  });

  it.each(["lifecycle", "exit"])("records %s while paused with no view mounted", async (kind) => {
    useTerminalStore.getState().addTerminal("thread", "pty-a", "shell", { runSeq: 1, state: "running" });
    const data = dataSockets()[0]!;
    data.open();
    transport.terminalData.pause("pty-a");
    data.deliver(JSON.stringify(kind === "lifecycle"
      ? { t: "lifecycle", ptyId: "pty-a", runSeq: 1, exitCode: 7 }
      : { t: "exit", ptyId: "pty-a", seq: 2, runSeq: 1, code: 7, exitCode: 7 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(useTerminalStore.getState().terminals.thread[0]).toMatchObject({ runSeq: 1, state: "exited", exitCode: 7 });
  });

  it("keeps a newer run's reader paused when an old exit arrives", async () => {
    useTerminalStore.setState({
      terminals: { thread: [{ id: "pty-a", threadId: "thread", label: "shell", runSeq: 2, state: "running" }] },
      ptyToThread: { "pty-a": "thread" },
    });
    const exits: number[] = [];
    transport.terminalSubscribe("pty-a", { onExit: ({ code }) => exits.push(code) });
    transport.terminalData.pause("pty-a");
    const data = dataSockets()[0]!;
    data.open();
    data.deliver(JSON.stringify({ t: "exit", ptyId: "pty-a", seq: 1, runSeq: 1, code: 7 }));
    expect(useTerminalStore.getState().terminals.thread[0]).toMatchObject({ runSeq: 2, state: "running" });
    expect(exits).toEqual([]);
    data.serverClose();
    await vi.advanceTimersByTimeAsync(5_000);
    main.reply(latestCapabilitiesRequest(main), CAPABILITIES);
    await vi.advanceTimersByTimeAsync(0);
    const replacement = dataSockets()[1]!;
    replacement.open();
    expect(replacement.frames().filter((frame) => frame.t === "pause")).toEqual([{ t: "pause", ptyId: "pty-a" }]);
  });

  it("forgets a closed terminal's flow before reconnecting", async () => {
    useTerminalStore.getState().reconcileActiveSessions([
      { ptyId: "removed", threadId: "thread", state: "running", runSeq: 1 },
      { ptyId: "retained", threadId: "thread", state: "running", runSeq: 1 },
    ]);
    const data = dataSockets()[0]!;
    data.open();
    transport.terminalData.pause("removed");
    transport.terminalData.pause("retained");
    useTerminalStore.getState().removeTerminal("removed");
    data.serverClose();
    await vi.advanceTimersByTimeAsync(5_000);
    main.reply(latestCapabilitiesRequest(main), CAPABILITIES);
    await vi.advanceTimersByTimeAsync(0);
    const replacement = dataSockets()[1]!;
    replacement.open();
    expect(replacement.frames()).toEqual([{ t: "pause", ptyId: "retained" }]);
  });

  it.each(["ws://localhost:4000/", "wss://fixture.invalid:443/"])("keeps a browser's tunnel or TLS endpoint at %s", async (endpoint) => {
    transport.close();
    transport = createWsTransport(`${endpoint}?token=secret`);
    main = FakeSocket.instances.at(-1)!;
    main.open();
    await vi.advanceTimersByTimeAsync(0);
    main.reply(latestCapabilitiesRequest(main), CAPABILITIES);
    await vi.advanceTimersByTimeAsync(0);
    const expected = new URL(`${endpoint}?token=secret`);
    expected.searchParams.set("terminalData", "1");
    expect(dataSockets().at(-1)?.url).toBe(expected.toString());
  });

  it("connects a local desktop directly to the worker", async () => {
    transport.close();
    vi.stubGlobal("desktopBridge", { getServerUrl: vi.fn() });
    transport = createWsTransport("ws://127.0.0.1:4000/?token=secret");
    main = FakeSocket.instances.at(-1)!;
    main.open();
    await vi.advanceTimersByTimeAsync(0);
    main.reply(latestCapabilitiesRequest(main), CAPABILITIES);
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeSocket.instances.at(-1)?.url).toBe("ws://127.0.0.1:4242/?token=secret");
  });

  it("reattaches every open view with its last seq after the data socket reconnects", async () => {
    transport.terminalSubscribe("pty-a", { onData: vi.fn() });
    transport.terminalSubscribe("pty-b", { onData: vi.fn() });
    const closedView = transport.terminalSubscribe("pty-c", { onData: vi.fn() });
    closedView();
    transport.ptySetLastSeq("pty-a", 7);
    dataSockets()[0]!.open();
    await vi.advanceTimersByTimeAsync(0);

    dataSockets()[0]!.serverClose();
    await vi.advanceTimersByTimeAsync(5_000);
    // A reconnect asks the main socket for the data port again: the server may have restarted.
    main.reply(latestCapabilitiesRequest(main), CAPABILITIES);
    await vi.advanceTimersByTimeAsync(0);
    const reconnected = dataSockets()[1];
    if (!reconnected) throw new Error("Expected the data socket to reconnect");
    reconnected.open();
    await vi.advanceTimersByTimeAsync(0);

    const reattaches = reconnected.frames()
      .filter((frame) => frame.t === "reattach")
      .map((frame) => ({ ptyId: frame.ptyId, lastSeq: frame.lastSeq }))
      .sort((left, right) => String(left.ptyId).localeCompare(String(right.ptyId)));
    expect(reattaches).toEqual([
      { ptyId: "pty-a", lastSeq: 7 },
      { ptyId: "pty-b", lastSeq: -1 },
    ]);
  });

  it("sends typed input on the data socket and never on the main socket", async () => {
    const data = dataSockets()[0]!;
    data.open();
    await vi.advanceTimersByTimeAsync(0);

    transport.terminalData.write("pty-a", "ls\r");

    expect(data.frames()).toContainEqual({ t: "write", ptyId: "pty-a", data: "ls\r" });
    expect(main.sent.join("")).not.toContain("ls\\r");
    expect(main.frames().map((frame) => frame.method)).not.toContain("terminal.write");
  });

  it("confirms a late rejection without a mounted terminal view", async () => {
    const data = dataSockets()[0]!;
    data.open();
    const result = transport.terminalData.writeConfirmed("pty-a", "login\r");
    const write = data.frames().find((frame) => frame.t === "write");
    expect(write).toMatchObject({ ptyId: "pty-a", data: "login\r", id: 1 });
    data.deliver(JSON.stringify({ t: "inputRejected", ptyId: "pty-a", id: write?.id }));
    await expect(result).resolves.toBe(false);
  });

  it("confirms admitted input and fails pending writes when the socket closes", async () => {
    const data = dataSockets()[0]!;
    data.open();
    const admitted = transport.terminalData.writeConfirmed("pty-a", "first");
    data.deliver(JSON.stringify({ t: "written", id: 1 }));
    await expect(admitted).resolves.toBe(true);
    const interrupted = transport.terminalData.writeConfirmed("pty-a", "second");
    data.serverClose();
    await expect(interrupted).resolves.toBe(false);
  });

  it("drops a confirmed write while disconnected without replaying it later", async () => {
    await expect(transport.terminalData.writeConfirmed("pty-a", "unsafe")).resolves.toBe(false);
    const data = dataSockets()[0]!;
    data.open();
    expect(data.frames().filter((frame) => frame.t === "write")).toEqual([]);
  });

  it("restores the view's replay cursor when a paused reader resumes", async () => {
    const seen: string[] = [];
    transport.terminalSubscribe("pty-a", { onData: ({ payload }) => seen.push(new TextDecoder().decode(payload)) });
    transport.ptySetLastSeq("pty-a", 7);
    const data = dataSockets()[0]!;
    data.open();
    transport.terminalData.pause("pty-a");
    transport.terminalData.resume("pty-a");
    const reattach = data.frames().find((frame) => frame.t === "reattach");
    expect(reattach).toMatchObject({ ptyId: "pty-a", lastSeq: 7 });
    data.deliver(binaryFrame("pty-a", 8, "missed"));
    data.deliver(JSON.stringify({ t: "reattached", id: reattach?.id, result: { mode: "delta", replayThrough: 8 } }));
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual(["missed"]);
  });

  it("remembers that an explicit reattach resumed a paused reader", async () => {
    transport.terminalSubscribe("pty-a", { onData: vi.fn() });
    const data = dataSockets()[0]!;
    data.open();
    transport.terminalData.pause("pty-a");
    const replay = transport.terminalData.reattach("pty-a", -1);
    await vi.advanceTimersByTimeAsync(0);
    const request = data.frames().find((frame) => frame.t === "reattach");
    data.deliver(JSON.stringify({ t: "reattached", id: request?.id, result: { mode: "delta", replayThrough: 0 } }));
    await replay;
    data.serverClose();
    await vi.advanceTimersByTimeAsync(5_000);
    main.reply(latestCapabilitiesRequest(main), CAPABILITIES);
    await vi.advanceTimersByTimeAsync(0);
    const replacement = dataSockets()[1]!;
    replacement.open();
    expect(replacement.frames().filter((frame) => frame.t === "pause")).toEqual([]);
    expect(replacement.frames().filter((frame) => frame.t === "resume")).toEqual([{ t: "resume", ptyId: "pty-a" }]);
  });

  it.each(["resume", "reopen"])("replays a paused reader's final output before exit on %s", async (action) => {
    const seen: string[] = [];
    transport.terminalSubscribe("pty-a", {
      onData: ({ payload }) => seen.push(new TextDecoder().decode(payload)),
      onExit: () => seen.push("exit"),
    });
    transport.ptySetLastSeq("pty-a", 7);
    const data = dataSockets()[0]!;
    data.open();
    transport.terminalData.pause("pty-a");
    data.deliver(JSON.stringify({ t: "exit", ptyId: "pty-a", seq: 9, runSeq: 1, code: 0 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual([]);

    const replay = action === "reopen" ? transport.terminalData.reattach("pty-a", 7) : undefined;
    if (action === "resume") transport.terminalData.resume("pty-a");
    const request = data.frames().find((frame) => frame.t === "reattach");
    expect(request).toMatchObject({ ptyId: "pty-a", lastSeq: 7 });
    data.deliver(binaryFrame("pty-a", 8, "final output"));
    data.deliver(JSON.stringify({ t: "exit", ptyId: "pty-a", seq: 9, runSeq: 1, code: 0 }));
    data.deliver(JSON.stringify({ t: "reattached", id: request?.id, result: { mode: "delta", replayThrough: 8 } }));
    await replay;
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual(["final output", "exit"]);
  });

  it("splits a large paste into ordered valid frames without splitting a surrogate pair", () => {
    const data = dataSockets()[0]!;
    data.open();
    const paste = "a".repeat(65_535) + "😀" + "b".repeat(65_536);
    transport.terminalData.write("pty-a", paste);
    const writes = data.frames().filter((frame) => frame.t === "write");
    expect(writes.map((frame) => new TextEncoder().encode(String(frame.data)).byteLength)).toEqual([65_535, 65_536, 4]);
    expect(writes.map((frame) => frame.data).join("")).toBe(paste);
    expect(data.readyState).toBe(FakeSocket.OPEN);
  });

  it("preserves a Unicode byte-order mark at a frame boundary", () => {
    const data = dataSockets()[0]!;
    data.open();
    const paste = "a".repeat(65_536) + "\ufeffé\r";
    transport.terminalData.write("pty-a", paste);
    expect(data.frames().map((frame) => frame.data).join("")).toBe(paste);
  });

  it("delivers final reconnect output before exit when the reattach reply arrives last", async () => {
    const seen: string[] = [];
    transport.terminalSubscribe("pty-a", {
      onData: (event) => seen.push(new TextDecoder().decode(event.payload)),
      onExit: () => seen.push("exit"),
    });
    dataSockets()[0]!.open();
    dataSockets()[0]!.serverClose();
    await vi.advanceTimersByTimeAsync(5_000);
    main.reply(latestCapabilitiesRequest(main), CAPABILITIES);
    await vi.advanceTimersByTimeAsync(0);
    const replacement = dataSockets()[1]!;
    replacement.open();
    const request = replacement.frames().find((frame) => frame.t === "reattach");
    replacement.deliver(binaryFrame("pty-a", 0, "final output"));
    replacement.deliver(JSON.stringify({ t: "exit", seq: 1, runSeq: 1, ptyId: "pty-a", code: 0 }));
    expect(seen).toEqual([]);
    replacement.deliver(JSON.stringify({ t: "reattached", id: request?.id, result: { mode: "delta" } }));
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual(["final output", "exit"]);
  });

  it("attempts the next write after the worker reports rejection", () => {
    const data = dataSockets()[0]!;
    data.open();
    data.deliver(JSON.stringify({ t: "inputRejected", ptyId: "pty-a" }));
    transport.terminalData.write("pty-a", "suffix\r");
    transport.terminalData.write("pty-b", "safe\r");
    expect(data.frames()).toEqual([
      { t: "write", ptyId: "pty-a", data: "suffix\r" },
      { t: "write", ptyId: "pty-b", data: "safe\r" },
    ]);
  });

  it("merges replacement-socket live output behind reconnect replay", async () => {
    const seen: number[] = [];
    transport.terminalSubscribe("pty-a", { onData: (event) => seen.push(event.seq) });
    transport.ptySetLastSeq("pty-a", 10);
    dataSockets()[0]!.open();
    dataSockets()[0]!.serverClose();
    await vi.advanceTimersByTimeAsync(5_000);
    main.reply(latestCapabilitiesRequest(main), CAPABILITIES);
    await vi.advanceTimersByTimeAsync(0);
    const replacement = dataSockets()[1]!;
    replacement.open();
    const request = replacement.frames().find((frame) => frame.t === "reattach");
    replacement.deliver(binaryFrame("pty-a", 20, "live"));
    for (let seq = 11; seq <= 19; seq += 1) replacement.deliver(binaryFrame("pty-a", seq, "replay"));
    expect(seen).toEqual([]);
    replacement.deliver(JSON.stringify({ t: "reattached", id: request?.id, result: { mode: "delta", replayThrough: 19 } }));
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual([11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
  });

  it("restores connecting dimensions but drops disconnected input", () => {
    void transport.terminalData.resize("pty-a", 120, 40);
    transport.terminalData.write("pty-a", "pwd\r");
    const data = dataSockets()[0]!;
    data.open();
    expect(data.frames()).toEqual([
      { t: "resize", ptyId: "pty-a", cols: 120, rows: 40 },
    ]);
    expect(main.frames().some((frame) => frame.method === "terminal.resize")).toBe(false);
  });

  it("drops input typed while connecting, reports it, and accepts the next write", async () => {
    let notices = 0;
    const unsubscribe = onPtyInputRejected("pty-a", () => { notices += 1; });
    transport.terminalData.write("pty-a", "e");
    transport.terminalData.write("pty-a", "cho\r");
    const data = dataSockets()[0]!;
    expect(data.sent).toEqual([]);

    data.open();
    await vi.advanceTimersByTimeAsync(0);

    expect(data.frames()).toEqual([]);
    expect(notices).toBe(2);
    transport.terminalData.write("pty-a", "safe\r");
    expect(data.frames()).toEqual([{ t: "write", ptyId: "pty-a", data: "safe\r" }]);
    unsubscribe();
  });

  it("drops outage input and an interrupted paste without blocking the replacement socket", async () => {
    const data = dataSockets()[0]!;
    data.open();
    data.dropAfterWrites = 1;
    let notices = 0;
    const unsubscribe = onPtyInputRejected("pty-a", () => { notices += 1; });
    transport.terminalData.write("pty-a", "x".repeat(131_072));
    transport.terminalData.write("pty-a", "outage\r");
    expect(notices).toBe(2);
    await vi.advanceTimersByTimeAsync(5_000);
    main.reply(latestCapabilitiesRequest(main), CAPABILITIES);
    await vi.advanceTimersByTimeAsync(0);
    const replacement = dataSockets()[1]!;
    replacement.open();
    expect(replacement.frames().filter((frame) => frame.t === "write")).toEqual([]);
    transport.terminalData.write("pty-a", "safe\r");
    expect(replacement.frames().filter((frame) => frame.t === "write")).toEqual([
      { t: "write", ptyId: "pty-a", data: "safe\r" },
    ]);
    unsubscribe();
  });

  it("delivers replayed output before the reattach reply on the one socket", async () => {
    const seen: Array<number | string> = [];
    transport.terminalSubscribe("pty-a", { onData: (event) => seen.push(event.seq) });
    const data = dataSockets()[0]!;
    data.open();
    const reply = transport.terminalData.reattach("pty-a", -1, true).then((result) => {
      seen.push("reply");
      return result;
    });
    await vi.advanceTimersByTimeAsync(0);
    const request = data.frames().find((frame) => frame.t === "reattach");
    expect(request).toMatchObject({ ptyId: "pty-a", lastSeq: -1, cold: true });

    data.deliver(binaryFrame("pty-a", 0, "one"));
    data.deliver(binaryFrame("pty-a", 1, "two"));
    data.deliver(JSON.stringify({ t: "reattached", id: request?.id, result: { mode: "delta", replayThrough: 1 } }));

    await expect(reply).resolves.toEqual({ mode: "delta", replayThrough: 1 });
    expect(seen).toEqual([0, 1, "reply"]);
  });

  it.each([4242, 4343])("reconciles authoritative records after data recovery on port %i while main stays connected", async (port) => {
    const active = [
      { ptyId: "removed", threadId: "thread-1", shell: "PowerShell", state: "running", runSeq: 1 },
      { ptyId: "approval", threadId: "thread-1", shell: "Action", kind: "action", state: "pending", runSeq: 0 },
    ];
    const data = dataSockets()[0]!;
    data.open();
    await vi.advanceTimersByTimeAsync(0);
    for (const request of main.frames().filter((frame) => frame.method === "terminal.listActive")) {
      main.reply(String(request.id), active);
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(useTerminalStore.getState().terminals["thread-1"]?.map(({ id, state }) => [id, state]))
      .toEqual([["removed", "running"], ["approval", "pending"]]);
    const requestsBeforeRecovery = main.frames().filter((frame) => frame.method === "terminal.listActive").length;

    data.serverClose();
    await vi.advanceTimersByTimeAsync(5_000);
    main.reply(latestCapabilitiesRequest(main), { ...CAPABILITIES, dataChannel: { port } });
    await vi.advanceTimersByTimeAsync(0);
    const replacement = dataSockets()[1]!;
    replacement.open();
    replacement.deliver(JSON.stringify({ t: "lifecycleSnapshot", terminals: [] }));
    await vi.advanceTimersByTimeAsync(0);
    expect(useTerminalStore.getState().ptyToThread).toEqual({ removed: "thread-1", approval: "thread-1" });
    const recoveryRequests = main.frames().filter((frame) => frame.method === "terminal.listActive")
      .slice(requestsBeforeRecovery);
    expect(recoveryRequests).toHaveLength(1);
    main.reply(String(recoveryRequests[0]!.id), [active[1]]);
    await vi.advanceTimersByTimeAsync(0);

    expect(main.readyState).toBe(FakeSocket.OPEN);
    expect(FakeSocket.instances.filter((socket) => !socket.url.includes("terminalData=1"))).toEqual([main]);
    expect(useTerminalStore.getState().ptyToThread).toEqual({ approval: "thread-1" });
    expect(useTerminalStore.getState().terminals["thread-1"]).toEqual([
      expect.objectContaining({ id: "approval", state: "pending", runSeq: 0 }),
    ]);
    const pendingTerminal = useTerminalStore.getState().terminals["thread-1"]![0]!;
    await expect(closeNeedsConfirm(pendingTerminal, "always")).resolves.toBe(false);
  });

  it("reconciles an exit between the initial snapshot and the first data connection", async () => {
    useTerminalStore.setState({
      terminals: { "thread-1": [{ id: "pty-1", threadId: "thread-1", label: "PowerShell", state: "running" }] },
      ptyToThread: { "pty-1": "thread-1" },
    });
    const data = dataSockets()[0]!;
    data.open();
    data.deliver(JSON.stringify({ t: "lifecycleSnapshot", terminals: [
      { ptyId: "pty-1", runSeq: 1, state: "exited", exitCode: 7 },
    ] }));
    await vi.advanceTimersByTimeAsync(0);
    expect(useTerminalStore.getState().terminals["thread-1"]?.[0]).toMatchObject({ state: "exited", exitCode: 7 });
    data.deliver(JSON.stringify({ t: "lifecycleSnapshot", terminals: [
      { ptyId: "pty-1", runSeq: 1, state: "running", exitCode: null },
    ] }));
    expect(useTerminalStore.getState().terminals["thread-1"]?.[0]).toMatchObject({ state: "exited", exitCode: 7 });
    data.deliver(JSON.stringify({ t: "lifecycleSnapshot", terminals: [
      { ptyId: "pty-1", runSeq: 2, state: "running", exitCode: null },
    ] }));
    expect(useTerminalStore.getState().terminals["thread-1"]?.[0]).toMatchObject({ state: "running", runSeq: 2 });
  });

  it("preserves a data-socket exit when an older running snapshot arrives later", async () => {
    useTerminalStore.setState({
      terminals: { "thread-1": [{ id: "pty-1", threadId: "thread-1", label: "PowerShell", state: "running" }] },
      ptyToThread: { "pty-1": "thread-1" },
    });
    const data = dataSockets()[0]!;
    data.open();
    await vi.advanceTimersByTimeAsync(0);
    const request = main.frames().filter((frame) => frame.method === "terminal.listActive").at(-1);
    data.deliver(JSON.stringify({ t: "exit", seq: 1, runSeq: 1, ptyId: "pty-1", code: 7 }));
    await vi.advanceTimersByTimeAsync(0);
    main.reply(String(request?.id), [{ ptyId: "pty-1", threadId: "thread-1", state: "running" }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(useTerminalStore.getState().terminals["thread-1"]?.[0]).toMatchObject({
      state: "exited", exitCode: 7, exit: { code: 7, signal: null, reason: "natural" },
    });
  });

  it("tells the view its terminal exited and keeps the exited terminal until it is closed", async () => {
    useTerminalStore.setState({
      terminals: { "thread-1": [{ id: "pty-1", threadId: "thread-1", label: "PowerShell" }] },
      ptyToThread: { "pty-1": "thread-1" },
    });
    const onExit = vi.fn();
    transport.terminalSubscribe("pty-1", { onExit });
    const data = dataSockets()[0]!;
    data.open();

    data.deliver(JSON.stringify({ t: "exit", seq: 1, runSeq: 1, ptyId: "pty-1", code: 7 }));

    await vi.advanceTimersByTimeAsync(0);
    expect(onExit).toHaveBeenCalledWith(expect.objectContaining({ ptyId: "pty-1", code: 7, state: "exited" }));
    await vi.waitFor(() => {
      expect(useTerminalStore.getState().terminals["thread-1"]).toEqual([
        expect.objectContaining({
          id: "pty-1",
          state: "exited",
          exitCode: 7,
          exit: { code: 7, signal: null, reason: "natural" },
        }),
      ]);
    });
  });
});
