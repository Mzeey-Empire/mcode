import * as NodeOS from "node:os";
import { decodeTerminalDataFrame, TERMINAL_DATA_TAG } from "@mcode/contracts/ws/terminal-legacy-binary";
import { TerminalDataServerFrameSchema } from "@mcode/contracts/ws/terminal-data-channel";
import { describe, expect, it, vi } from "vitest";
import type {
  PtyHostAdapter,
  PtyHostClose,
  PtyHostCreate,
  PtyHostDiagnostics,
  PtyHostHealth,
  PtyHostRoute,
  PtyHostRunning,
  TerminalDataEvent,
} from "../../../host/pty-host-adapter.js";
import {
  PtyHostEventSchema,
  type PtyHostEvent,
} from "../../../host/pty-host-protocol.js";
import { InMemoryPtyHostAdapter } from "../../../testing/in-memory-pty-host-adapter.js";
import { InMemoryTerminalDataChannel } from "../../../testing/in-memory-terminal-data-channel.js";
import type { TerminalExitFrame } from "../../../io/terminal-data-plane.js";
import { TerminalService } from "../terminal-service.js";
import { TerminalIoWorker, createTerminalIoWorker } from "../../../io/worker-pty-host-child.js";
import { TerminalDataSocket } from "../../../../../../../web/src/features/terminal/adapters/terminal-data-socket.js";

class FakeHost implements PtyHostAdapter {
  readonly creates: PtyHostCreate[] = [];
  readonly routes = new Map<string, PtyHostRoute>();
  /** Writes, resizes and closes in the order the service sent them. */
  readonly sent: string[] = [];
  readonly closes: PtyHostClose[] = [];
  closeError: Error | undefined;
  shutdownError: Error | undefined;
  startError: Error | undefined;
  closeGate: Promise<void> | undefined;
  sendGate: Promise<void> | undefined;
  routeGate: Promise<void> | undefined;
  onCreate: ((input: PtyHostCreate) => void) | undefined;
  onClose: ((input: PtyHostClose) => void) | undefined;
  readonly shutdown = vi.fn(async () => {
    if (this.shutdownError) throw this.shutdownError;
  });
  private listener: (event: PtyHostEvent) => void = () => undefined;
  readonly terminalData = new InMemoryTerminalDataChannel((event) => this.listener(event));

  async start(): Promise<PtyHostHealth> {
    if (this.startError) throw this.startError;
    return { hostGeneration: "1", state: "healthy" };
  }

  async create(input: PtyHostCreate): Promise<PtyHostRunning> {
    this.creates.push(input);
    this.onCreate?.(input);
    return {
      sessionId: input.sessionId,
      hostGeneration: "1",
      state: "running",
      containment: "job-object",
    };
  }

  async route(route: PtyHostRoute): Promise<void> {
    await this.routeGate;
    this.routes.set(route.ptyId, route);
    this.terminalData.route(route);
  }

  unroute(ptyId: string, hostSessionId: string): void {
    if (this.routes.get(ptyId)?.hostSessionId === hostSessionId) this.routes.delete(ptyId);
    this.terminalData.unroute(ptyId, hostSessionId);
  }

  async write(ptyId: string, data: string): Promise<void> {
    this.sent.push(`input:${this.routes.get(ptyId)?.hostSessionId}:${data}`);
    await this.sendGate;
  }

  async resize(ptyId: string, cols: number, rows: number): Promise<void> {
    this.sent.push(`resize:${this.routes.get(ptyId)?.hostSessionId}:${cols}x${rows}`);
    await this.sendGate;
  }

  async inspectChildren(): Promise<{ hasChildren: boolean }> {
    return { hasChildren: false };
  }

  async close(input: PtyHostClose): Promise<void> {
    this.closes.push(input);
    this.sent.push(`close:${this.routes.get(input.ptyId)?.hostSessionId}`);
    await this.closeGate;
    if (this.closeError) throw this.closeError;
    this.onClose?.(input);
  }

  subscribe(listener: (event: PtyHostEvent) => void): () => void {
    this.listener = listener;
    return () => {
      this.listener = () => undefined;
    };
  }

  diagnostics(): PtyHostDiagnostics {
    return {
      lastHeartbeatMsAgo: 0,
      queueBytes: 0,
      eventLoopLagMs: 0,
      hostRssBytes: "0",
    };
  }

  /** Host events reach the data plane first, as the IO worker sees them. */
  emit(event: unknown): void {
    const parsed = PtyHostEventSchema().parse(event);
    if (!this.terminalData.takeHostEvent(parsed)) this.listener(parsed);
  }
}

function createService(options: {
  readonly environment?: Record<string, string>;
  readonly sessionLimit?: number;
  readonly host?: PtyHostAdapter;
  readonly knownWorkspaces?: boolean;
} = {}) {
  const environment = options.environment ?? { PATH: process.env.PATH ?? "" };
  const host = new FakeHost();
  let notifySettings = (_next: ReturnType<typeof settings.get>): void => {};
  const settings = {
    get: () => ({
      terminal: {
        behavior: { scrollback: 1_000, sessionLimit: options.sessionLimit ?? 20 },
        flowControl: { serverHighBytes: 1_024, serverLowBytes: 512 },
      },
    }),
    on: (_event: string, listener: typeof notifySettings) => {
      notifySettings = listener;
      return () => undefined;
    },
  };
  const service = new TerminalService(
    {
      findById: (id: string) => id.startsWith("thread")
        ? { id, workspace_id: "workspace", mode: "direct", worktree_path: null }
        : null,
    } as never,
    {
      findById: () => (options.knownWorkspaces === false ? null : { path: process.cwd() }),
      unfinishedMoveFolders: () => [],
    } as never,
    { resolveWorkingDir: () => process.cwd() } as never,
    settings as never,
    { getEnv: () => environment } as never,
    options.host ?? host,
  );
  const launch: Parameters<TerminalService["create"]>[1] = {
    executable: "pwsh.exe",
    arguments: [],
    requestedProfileId: "automatic",
    resolvedProfile: {
      id: "certified:windows-powershell-7",
      name: "PowerShell 7",
      executable: "pwsh.exe",
      arguments: [],
      source: "certified",
      platform: "windows",
    },
  };
  return { host, service, launch, updateFlowControl: (serverHighBytes: number, serverLowBytes: number) => {
    const next = settings.get();
    next.terminal.flowControl = { serverHighBytes, serverLowBytes };
    notifySettings(next);
  } };
}

function output(sessionId: string, text: string, outputSeq = "1") {
  return {
    contractVersion: 1,
    kind: "output" as const,
    sessionId,
    hostGeneration: "1",
    outputSeq,
    dataBase64: Buffer.from(text).toString("base64"),
  };
}

function exit(sessionId: string, code = 0) {
  return {
    contractVersion: 1,
    kind: "exit" as const,
    sessionId,
    hostGeneration: "1",
    finalOutputSeq: "1",
    code,
    signal: null,
    reason: "natural" as const,
  };
}

/**
 * What a data socket client of the host's data plane sees: the frames the
 * socket would send, and a reattach that replays the way the socket does.
 */
function socketClient(host: { readonly terminalData: InMemoryTerminalDataChannel }) {
  const data: Array<[ptyId: string, seq: number, bytes: Uint8Array]> = [];
  const exits: TerminalExitFrame[] = [];
  host.terminalData.onOutput((ptyId, seq, bytes) => data.push([ptyId, seq, bytes]));
  host.terminalData.onExit((frame) => exits.push(frame));
  return {
    data,
    exits,
    resume: (ptyId: string) => host.terminalData.resume(ptyId),
    checkpoint: (ptyId: string, seq: number, text: string) => host.terminalData.checkpoint(ptyId, seq, text),
    reattach(ptyId: string, lastSeq: number, cold = false) {
      const { chunks, result } = host.terminalData.reattach(ptyId, lastSeq, cold);
      for (const { seq, bytes } of chunks) {
        if (bytes[0] === TERMINAL_DATA_TAG) data.push([ptyId, seq, decodeTerminalDataFrame(bytes).payload]);
        else {
          const frame = TerminalDataServerFrameSchema().parse(JSON.parse(new TextDecoder().decode(bytes)));
          if (frame.t === "exit") exits.push(frame);
        }
      }
      return result;
    },
  };
}

describe("TerminalService home scope", () => {
  it("uses threshold-only settings edits for terminals created afterward", async () => {
    const { service, launch, host, updateFlowControl } = createService();
    updateFlowControl(16, 8);
    const created = await service.create("home", launch);
    const client = socketClient(host);
    host.emit(output(created.ptyId, "first!", "1"));
    host.emit(output(created.ptyId, "second", "2"));
    client.resume(created.ptyId);
    expect(client.data.map(([, , bytes]) => Buffer.from(bytes).toString())).toEqual(["second"]);
    await service.shutdown();
  });
  it("starts a home-scope shell in the home directory with the home launch scope", async () => {
    const { service, launch, host } = createService({ knownWorkspaces: false });
    const created = await service.create("home", launch);
    expect(created.cwd).toBe(NodeOS.homedir());
    expect(created.threadId).toBe("home");
    expect(host.creates[0]?.cwd).toBe(NodeOS.homedir());
    expect(host.creates[0]?.launch.scope).toEqual({ kind: "home" });
    await service.shutdown();
  });

  it("still rejects an unknown non-home scope", async () => {
    const { service, launch } = createService({ knownWorkspaces: false });
    await expect(service.create("00000000-0000-4000-8000-000000000009", launch)).rejects.toThrow(
      "Thread or workspace not found: 00000000-0000-4000-8000-000000000009",
    );
    expect(service.listActiveSessions()).toEqual([]);
  });
});

describe("TerminalService host ownership", () => {
  it("removes terminal records when the worker loses their output state", async () => {
    const host = new FakeHost();
    let report: (event: TerminalDataEvent) => void = () => undefined;
    vi.spyOn(host.terminalData, "subscribeTerminalData").mockImplementation((listener) => {
      report = listener;
      return () => undefined;
    });
    const { service, launch } = createService({ host });
    const created = await service.create("thread", launch);
    report({ kind: "lost", ptyId: created.ptyId });
    expect(service.listActiveSessions()).toEqual([]);
    await service.shutdown();
  });

  it("counts host-start reservations and cancels them when their scope is torn down", async () => {
    const host = new InMemoryPtyHostAdapter("1");
    const start = host.start.bind(host);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(host, "start").mockImplementation(async () => { await gate; return start(); });
    const { service, launch } = createService({ host });
    const scope = "00000000-0000-4000-8000-000000000001";
    const creates = Array.from({ length: 8 }, () => service.create(scope, launch));
    const settled = Promise.allSettled(creates);
    await expect(service.create(scope, launch)).rejects.toThrow(/Maximum PTY limit/);
    await service.killByThread(scope);
    release();
    expect((await settled).map((result) => result.status)).toEqual([
      "rejected", "rejected", "rejected", "rejected", "rejected", "rejected", "rejected", "rejected",
    ]);
    expect(service.listActiveSessions()).toEqual([]);
    const replacement = await service.create(scope, launch);
    expect(service.listActiveSessions().map(({ ptyId }) => ptyId)).toEqual([replacement.ptyId]);
    await service.shutdown();
  });

  it("lists literal metadata and replays a naturally exited shell until close", async () => {
    const host = new InMemoryPtyHostAdapter("1");
    const { service, launch } = createService({ host });
    const client = socketClient(host);
    const scope = "00000000-0000-4000-8000-000000000001";
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-08T12:00:00.000Z"));
    try {
      const created = await service.create(scope, launch);
      expect(created).toEqual({
        ptyId: created.ptyId, threadId: scope, shell: "pwsh", cwd: process.cwd(),
        kind: "shell", runSeq: 1, state: "running", exitCode: null, createdAt: "2026-10-08T12:00:00.000Z",
      });
      host.emitOutput(created.ptyId, new TextEncoder().encode("retained output\r\n"));
      host.emitExit(created.ptyId, 7);
      expect(service.listActiveSessions()).toEqual([{
        ptyId: created.ptyId, threadId: scope, shell: "pwsh", cwd: process.cwd(),
        kind: "shell", runSeq: 1, state: "exited", exitCode: 7, createdAt: "2026-10-08T12:00:00.000Z",
      }]);
      expect(() => service.write(created.ptyId, "echo bad")).toThrow(/PTY not found/);
      expect(() => service.resize(created.ptyId, 100, 30)).toThrow(/PTY not found/);
      await expect(service.hasChildren(created.ptyId)).resolves.toEqual({ hasChildren: false });
      client.data.length = 0;
      expect(client.reattach(created.ptyId, -1, true)).toEqual({ mode: "delta", replayThrough: 2 });
      expect(client.data).toEqual([[created.ptyId, 1, new TextEncoder().encode("retained output\r\n")]]);
      await service.kill(created.ptyId);
      expect(service.listActiveSessions()).toEqual([]);
      expect(() => client.reattach(created.ptyId, -1, true)).toThrow(/PTY not found/);
    } finally {
      vi.useRealTimers();
      await service.shutdown();
    }
  });

  it("keeps a retried first shell before the second shell in the server listing", async () => {
    const host = new InMemoryPtyHostAdapter("1");
    const { service, launch } = createService({ host });
    const scope = "00000000-0000-4000-8000-000000000001";
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-10-08T12:00:00.000Z"));
      const first = await service.create(scope, launch);
      vi.setSystemTime(new Date("2026-10-08T12:01:00.000Z"));
      const second = await service.create(scope, launch);
      host.emitExit(first.ptyId, 7);
      vi.setSystemTime(new Date("2026-10-08T12:02:00.000Z"));
      const replacement = await service.create(scope, launch, first.ptyId);
      expect(replacement.createdAt).toBe("2026-10-08T12:00:00.000Z");
      expect(service.listActiveSessions()).toEqual([
        {
          ptyId: replacement.ptyId, threadId: scope, shell: "pwsh", cwd: process.cwd(),
          kind: "shell", runSeq: 1, state: "running", exitCode: null, createdAt: "2026-10-08T12:00:00.000Z",
        },
        {
          ptyId: second.ptyId, threadId: scope, shell: "pwsh", cwd: process.cwd(),
          kind: "shell", runSeq: 1, state: "running", exitCode: null, createdAt: "2026-10-08T12:01:00.000Z",
        },
      ]);
      expect(() => socketClient(host).reattach(first.ptyId, -1)).toThrow(/PTY not found/);
      await service.kill(first.ptyId);
      expect(service.listActiveSessions().map(({ ptyId }) => ptyId)).toEqual([replacement.ptyId, second.ptyId]);
    } finally {
      vi.useRealTimers();
      await service.shutdown();
    }
  });

  it("replaces an exited shell when all eight scope slots are occupied", async () => {
    const host = new InMemoryPtyHostAdapter("1");
    const { service, launch } = createService({ host });
    const scope = "00000000-0000-4000-8000-000000000001";
    try {
      const first = await service.create(scope, launch);
      await Promise.all(Array.from({ length: 7 }, () => service.create(scope, launch)));
      host.emitExit(first.ptyId, 0);
      const replacement = await service.create(scope, launch, first.ptyId);
      expect(service.listActiveSessions().map(({ state }) => state)).toEqual([
        "running", "running", "running", "running", "running", "running", "running", "running",
      ]);
      expect(service.listActiveSessions().map(({ ptyId }) => ptyId)).toContain(replacement.ptyId);
      expect(() => socketClient(host).reattach(first.ptyId, -1)).toThrow(/PTY not found/);
      await expect(service.create(scope, launch)).rejects.toThrow(/Maximum PTY limit/);
    } finally {
      await service.shutdown();
    }
  });

  it("ignores a running shell as a replacement without killing it", async () => {
    const host = new InMemoryPtyHostAdapter("1");
    const { service, launch } = createService({ host });
    const scope = "00000000-0000-4000-8000-000000000001";
    try {
      const first = await service.create(scope, launch);
      const second = await service.create(scope, launch, first.ptyId);
      expect(service.listActiveSessions().map(({ ptyId, state }) => [ptyId, state])).toEqual([
        [first.ptyId, "running"], [second.ptyId, "running"],
      ]);
      await service.write(first.ptyId, "echo still running\r");
      await expect(service.hasChildren(first.ptyId)).resolves.toEqual({ hasChildren: false });
    } finally {
      await service.shutdown();
    }
  });

  it.each(["other scope", "unknown"])("ignores an %s replacement id", async (kind) => {
    const host = new InMemoryPtyHostAdapter("1");
    const { service, launch } = createService({ host });
    const scope = "00000000-0000-4000-8000-000000000001";
    const otherScope = "00000000-0000-4000-8000-000000000002";
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-10-08T12:00:00.000Z"));
      const first = await service.create(otherScope, launch);
      host.emitExit(first.ptyId, 7);
      vi.setSystemTime(new Date("2026-10-08T12:01:00.000Z"));
      const second = await service.create(scope, launch, kind === "other scope" ? first.ptyId : "unknown");
      expect(second.createdAt).toBe("2026-10-08T12:01:00.000Z");
      expect(service.listActiveSessions().map(({ ptyId, state, exitCode }) => [ptyId, state, exitCode])).toEqual([
        [first.ptyId, "exited", 7], [second.ptyId, "running", null],
      ]);
    } finally {
      vi.useRealTimers();
      await service.shutdown();
    }
  });

  it("counts exited shells toward eight records, and close frees a slot", async () => {
    const host = new InMemoryPtyHostAdapter("1");
    const { service, launch } = createService({ host });
    const scope = "00000000-0000-4000-8000-000000000001";
    try {
      const first = await service.create(scope, launch);
      host.emitExit(first.ptyId, 0);
      await Promise.all(Array.from({ length: 7 }, () => service.create(scope, launch)));
      expect(service.listActiveSessions().map(({ kind, state }) => [kind, state])).toEqual([
        ["shell", "exited"], ["shell", "running"],
        ["shell", "running"], ["shell", "running"], ["shell", "running"],
        ["shell", "running"], ["shell", "running"], ["shell", "running"],
      ]);
      await expect(service.create(scope, launch)).rejects.toThrow(/Maximum PTY limit/);
      await service.kill(first.ptyId);
      const replacement = await service.create(scope, launch);
      expect(service.listActiveSessions()).toHaveLength(8);
      expect(service.listActiveSessions().at(-1)?.ptyId).toBe(replacement.ptyId);
      await service.killByThread(scope);
      expect(service.listActiveSessions()).toEqual([]);
      expect(() => socketClient(host).reattach(replacement.ptyId, -1)).toThrow(/PTY not found/);
    } finally {
      await service.shutdown();
    }
  });

  it("retains output and replays it to a reattaching client", async () => {
    const { service, host, launch } = createService();
    const client = socketClient(host);

    const created = await service.create("thread", launch);
    client.resume(created.ptyId);
    host.emit(output(created.ptyId, "one"));

    expect(client.reattach(created.ptyId, 0)).toEqual({ mode: "delta", replayThrough: 1 });
    expect(client.data).toContainEqual([created.ptyId, 1, expect.any(Uint8Array)]);
  });

  it("returns a checkpoint before replaying the retained delta", async () => {
    const { service, host, launch } = createService();
    const client = socketClient(host);

    const created = await service.create("thread", launch);
    client.resume(created.ptyId);
    host.emit(output(created.ptyId, "one", "1"));
    expect(client.checkpoint(created.ptyId, 1, "screen").accepted).toBe(true);
    host.emit(output(created.ptyId, "two", "2"));

    expect(client.reattach(created.ptyId, -1, true)).toEqual({
      mode: "checkpoint",
      checkpoint: "screen",
      checkpointThrough: 1,
      replayThrough: 2,
    });
    expect(client.data).toContainEqual([created.ptyId, 2, expect.any(Uint8Array)]);
  });

  it("enforces the per-scope session limit while creates are active", async () => {
    const { service, launch } = createService();
    await Promise.all(Array.from({ length: 8 }, () => service.create("thread", launch)));

    await expect(service.create("thread", launch)).rejects.toThrow(
      "Maximum PTY limit (8)",
    );
  });

  it("applies the app-wide action capacity across threads", async () => {
    const { service, launch } = createService({ sessionLimit: 1 });
    await openAction(service, launch, "thread");

    await expect(openAction(service, launch, "thread-two")).rejects.toThrow(
      "app-wide Terminal session limit",
    );
  });

  it("allows shells above the app-wide limit while each scope is below eight", async () => {
    const host = new InMemoryPtyHostAdapter("1");
    const { service, launch } = createService({ host, sessionLimit: 1 });
    const firstScope = "00000000-0000-4000-8000-000000000001";
    const secondScope = "00000000-0000-4000-8000-000000000002";
    try {
      const first = await service.create(firstScope, launch);
      host.emitExit(first.ptyId, 0);
      const second = await service.create(secondScope, launch);
      const third = await service.create(secondScope, launch);
      expect(service.listActiveSessions().map(({ ptyId }) => ptyId)).toEqual([
        first.ptyId, second.ptyId, third.ptyId,
      ]);
    } finally {
      await service.shutdown();
    }
  });

  it("releases a failed host-start reservation without creating a session", async () => {
    const { service, host, launch } = createService();
    host.startError = new Error("host unavailable");

    await expect(service.create("thread", launch)).rejects.toThrow(Error);
    expect(service.listActiveSessions()).toEqual([]);
    expect(host.creates).toEqual([]);
  });

  it("uses one bounded environment snapshot for the host launch", async () => {
    const { service, host, launch } = createService({
      environment: { PATH: "safe", HOME: "home", "ProgramFiles(x86)": "windows" },
    });

    await service.create("thread", launch);

    expect(host.creates[0]?.protectedEnv).toEqual([
      { name: "HOME", value: "home" },
      { name: "PATH", value: "safe" },
    ]);
  });

  it("rejects an environment beyond the host boundary before creating", async () => {
    const { service, host, launch } = createService({
      environment: Object.fromEntries(
        Array.from({ length: 257 }, (_, index) => [`V${index}`, "x"]),
      ),
    });

    await expect(service.create("thread", launch)).rejects.toThrow(
      "environment exceeds",
    );
    expect(host.creates).toHaveLength(0);
  });

  it("routes a running shell's input and resize to its host session in call order", async () => {
    const { service, host, launch } = createService();
    const created = await service.create("thread", launch);
    const hostSessionId = host.creates[0]?.sessionId;

    await Promise.all([
      service.write(created.ptyId, "input"),
      service.resize(created.ptyId, 120, 30),
    ]);

    expect(host.routes.get(created.ptyId)).toEqual({ ptyId: created.ptyId, runSeq: 1, hostSessionId, hostGeneration: "1", phase: "shell" });
    expect(host.sent).toEqual([`input:${hostSessionId}:input`, `resize:${hostSessionId}:120x30`]);
  });

  it("keeps creation pending until its route is installed", async () => {
    const { service, host, launch } = createService();
    let releaseRoute = (): void => {};
    host.routeGate = new Promise<void>((resolve) => { releaseRoute = resolve; });
    let created = false;
    const creation = service.create("thread", launch).then((result) => {
      created = true;
      return result;
    });
    try {
      await vi.waitFor(() => expect(host.creates).toHaveLength(1));
      expect(service.listActiveSessions()).toMatchObject([{ state: "pending" }]);
      expect(created).toBe(false);
    } finally {
      releaseRoute();
      await creation;
      await service.shutdown();
    }
  });

  it("checkpoints immediately after creation over a real socket for 1000 terminals", async () => {
    const workers: Worker[] = [];
    const terminalIo = new TerminalIoWorker({
      authToken: "terminal-create-test", singleInstance: false, instanceToken: null, worktreeIdentity: null,
      hostname: "127.0.0.1", port: 0,
    }, (data) => {
      const worker = createTerminalIoWorker(data);
      workers.push(worker);
      return worker;
    });
    class WorkerRoutedHost extends FakeHost {
      override async route(route: PtyHostRoute): Promise<void> {
        await terminalIo.route(route);
        await super.route(route);
      }
    }
    const host = new WorkerRoutedHost();
    const { service, launch } = createService({ host });
    const { port } = await terminalIo.dataChannelReady();
    const client = new TerminalDataSocket({ resolveUrl: async () => `ws://127.0.0.1:${port}/?token=terminal-create-test` });
    try {
      for (let attempt = 0; attempt < 1000; attempt += 1) {
        const created = await service.create(`thread-${attempt}`, launch);
        await expect(client.checkpoint(created.ptyId, -1, "")).resolves.toEqual({ accepted: true });
        terminalIo.remove(created.ptyId);
      }
    } finally {
      client.dispose();
      await service.shutdown();
      for (const worker of workers) worker.terminate();
    }
  }, 20_000);

  it("sends close behind in-flight input, rejects commands admitted after close, and unroutes", async () => {
    const { service, host, launch } = createService();
    const created = await service.create("thread", launch);
    const hostSessionId = host.creates[0]?.sessionId;
    let releaseSend!: () => void;
    host.sendGate = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });

    const input = service.write(created.ptyId, "input");
    const close = service.kill(created.ptyId);

    expect(() => service.write(created.ptyId, "late")).toThrow("PTY is not running");
    expect(() => service.resize(created.ptyId, 120, 30)).toThrow("PTY is not running");
    // The sequencer orders close behind the input, so the service does not wait for the input to finish.
    await vi.waitFor(() => expect(host.sent).toEqual([`input:${hostSessionId}:input`, `close:${hostSessionId}`]));

    releaseSend();
    await Promise.all([input, close]);
    expect(host.routes.has(created.ptyId)).toBe(false);
  });

  it("shares one host close attempt across concurrent close requests", async () => {
    const { service, host, launch } = createService();
    const created = await service.create("thread", launch);
    let releaseClose!: () => void;
    host.closeGate = new Promise((resolve) => {
      releaseClose = resolve;
    });

    const first = service.kill(created.ptyId);
    const second = service.kill(created.ptyId);
    await vi.waitFor(() => expect(host.closes).toHaveLength(1));

    releaseClose();
    await Promise.all([first, second]);
    expect(service.listActiveSessions()).toEqual([]);
  });

  it("keeps a session when host close rejects", async () => {
    const { service, host, launch } = createService();
    const created = await service.create("thread", launch);
    host.closeError = new Error("close failed");

    await expect(service.kill(created.ptyId)).rejects.toThrow(Error);
    expect(service.listActiveSessions()).toEqual([
      { ...created, threadId: "thread" },
    ]);
  });

  it("publishes one natural exit when a close rejection races it", async () => {
    const { service, host, launch } = createService();
    const client = socketClient(host);
    const created = await service.create("thread", launch);
    host.closeError = new Error("close failed");

    await expect(service.kill(created.ptyId)).rejects.toThrow(Error);
    host.emit(exit(created.ptyId, 11));
    host.emit(exit(created.ptyId, 11));
    client.reattach(created.ptyId, -1);
    expect(client.exits).toEqual([{ t: "exit", ptyId: created.ptyId, seq: 1, runSeq: 1, code: 11, exitCode: 11 }]);
    expect(service.listActiveSessions()).toEqual([{ ...created, threadId: "thread", state: "exited", exitCode: 11 }]);
  });

  it("publishes a nonzero exit when the host generation fails", async () => {
    const { service, host, launch } = createService();
    const client = socketClient(host);
    const created = await service.create("thread", launch);

    host.emit({
      contractVersion: 1,
      kind: "failure",
      hostGeneration: "1",
      boundary: "command",
      recoverable: false,
      code: "HOST_UNHEALTHY",
    });

    client.reattach(created.ptyId, -1);
    expect(client.exits).toEqual([{ t: "exit", ptyId: created.ptyId, seq: 1, runSeq: 1, code: 1, exitCode: 1 }]);
    expect(service.listActiveSessions()).toEqual([{ ...created, threadId: "thread", state: "exited", exitCode: 1 }]);
  });

  it("notifies connected clients when a terminal is killed", async () => {
    const { service, host, launch } = createService();
    const client = socketClient(host);
    const created = await service.create("thread", launch);
    client.resume(created.ptyId);
    await service.kill(created.ptyId);
    expect(client.exits).toEqual([{ t: "exit", ptyId: created.ptyId, seq: 1, runSeq: 1, code: 0, exitCode: null }]);
    expect(service.listActiveSessions()).toEqual([]);
    await service.shutdown();
  });

  it.each(["start", "create"] as const)("replays paused output and a failed rerun exit when host %s fails", async (method) => {
    const host = new InMemoryPtyHostAdapter("1");
    const create = vi.spyOn(host, "create");
    const { service, launch } = createService({ host });
    const client = socketClient(host);
    const action = await openAction(service, launch, "00000000-0000-4000-8000-000000000001");
    host.emitExit(create.mock.calls[0][0].sessionId, 0);
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    if (method === "start") vi.spyOn(host, "start").mockRejectedValueOnce(new Error("host unavailable"));
    else create.mockRejectedValueOnce(new Error("host unavailable"));
    await expect(action.run({ script: "echo rerun" })).rejects.toThrow("host unavailable");
    client.reattach(action.terminalSessionId, -1);
    expect(client.exits).toEqual([{ t: "exit", ptyId: action.terminalSessionId, seq: 3, runSeq: method === "start" ? 2 : 3, code: 0, exitCode: null }]);
    expect(Buffer.concat(client.data.map(([, , bytes]) => bytes)).toString()).toContain("echo rerun");
    expect(service.listActiveSessions()).toEqual([expect.objectContaining({
      ptyId: action.terminalSessionId, state: "exited", exitCode: null,
    })]);
    await service.shutdown();
  });

  it("clears the previous run's screen before a rerun echoes its command, but not before the first run", async () => {
    const host = new InMemoryPtyHostAdapter("1");
    const create = vi.spyOn(host, "create");
    const { service, launch } = createService({ host });
    const client = socketClient(host);
    const action = await openAction(service, launch, "00000000-0000-4000-8000-000000000001", "first");
    host.emitExit(create.mock.calls[0][0].sessionId, 0);
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    await action.run({ script: "second" });

    client.reattach(action.terminalSessionId, -1);
    const frames = client.data.map(([, , bytes]) => Buffer.from(bytes).toString());
    const clear = "\u001b[2J\u001b[3J\u001b[H";
    expect(frames.filter((frame) => frame.includes(clear))).toHaveLength(1);
    expect(frames[0]).not.toContain(clear);
    expect(frames.find((frame) => frame.includes(clear))).toContain("second");
    await service.shutdown();
  });

  it("counts action records toward the cap and closes them during thread teardown", async () => {
    const host = new InMemoryPtyHostAdapter("1");
    const { service, launch } = createService({ host });
    const scope = "00000000-0000-4000-8000-000000000001";
    const action = await openAction(service, launch, scope);
    const closed = vi.fn();
    const exits: Array<number | null> = [];
    action.onClosed(closed);
    action.onCommandExit(({ exitCode }) => exits.push(exitCode));
    await Promise.all(Array.from({ length: 7 }, () => service.create(scope, launch)));
    expect(service.listActiveSessions()).toHaveLength(8);
    await expect(service.create(scope, launch)).rejects.toThrow(/Maximum PTY limit/);
    await service.killByThread(scope);
    expect(service.listActiveSessions()).toEqual([expect.objectContaining({ ptyId: action.terminalSessionId, state: "running" })]);
    expect(exits).toEqual([]);
    expect(closed).not.toHaveBeenCalled();
    await service.killByThread(scope, true);
    expect(service.listActiveSessions()).toEqual([]);
    expect(exits).toEqual([130]);
    expect(closed).toHaveBeenCalledOnce();
    await service.shutdown();
  });

  it("hands off to a new host session while retaining metadata, echo, output and monotonic replay", async () => {
    const host = new InMemoryPtyHostAdapter("1");
    const create = vi.spyOn(host, "create");
    const { service, launch } = createService({ host });
    const client = socketClient(host);
    const scope = "00000000-0000-4000-8000-000000000001";
    const action = await openAction(service, launch, scope, "vite --open http://localhost:5173/\nnext");
    const commandId = create.mock.calls[0][0].sessionId;
    expect(commandId).not.toBe(action.terminalSessionId);
    expect(service.listActiveSessions()).toEqual([{
      ptyId: action.terminalSessionId, threadId: scope, shell: "pwsh", cwd: process.cwd(),
      kind: "action", runSeq: 1, actionId: "build", state: "running", exitCode: null,
      createdAt: expect.any(String),
    }]);
    host.emitOutput(commandId, Buffer.from("command output\r\n"));
    host.emitExit(commandId, 2);
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    const shellId = create.mock.calls[1][0].sessionId;
    expect(shellId).not.toBe(commandId);
    expect(create.mock.calls[1][0].launch.arguments).toEqual([]);
    expect(create.mock.calls[1][0].cwd).toBe(process.cwd());
    host.emitOutput(shellId, Buffer.from("PS> "));
    const output: Uint8Array[] = [];
    const exits: Array<number | null> = [];
    action.onCommandOutput((bytes) => output.push(bytes));
    action.onCommandExit(({ exitCode }) => exits.push(exitCode));
    expect(Buffer.concat(output).toString()).toBe("command output\r\n");
    expect(exits).toEqual([2]);
    expect(client.data).toEqual([]);
    expect(client.reattach(action.terminalSessionId, -1)).toEqual({ mode: "delta", replayThrough: 3 });
    expect(client.data.map((call) => call[1])).toEqual([1, 2, 3]);
    expect(Buffer.concat(client.data.map((call) => call[2])).toString()).toBe(
      `\u001b[90mPS ${process.cwd()}> \u001b[39mvite --open http://localhost:5173/\r\n  next\u001b[0m\r\ncommand output\r\nPS> `,
    );
    expect(client.exits).toEqual([]);
    host.emitExit(shellId, 0);
    expect(service.listActiveSessions()[0]).toMatchObject({ state: "exited", exitCode: 0, kind: "action", actionId: "build" });
    await service.shutdown();
  });

  it("retains a synchronous command exit until its owner attaches", async () => {
    const { service, host, launch } = createService();
    host.onCreate = (input) => {
      if (!input.launch.arguments.includes("-Command")) return;
      host.emit(output(input.sessionId, "complete"));
      host.emit(exit(input.sessionId));
    };
    const action = await openAction(service, launch, "thread");
    const received: Uint8Array[] = [];
    const exits: Array<number | null> = [];
    action.onCommandOutput((data) => received.push(data));
    action.onCommandExit(({ exitCode }) => exits.push(exitCode));
    expect(Buffer.concat(received).toString()).toBe("complete");
    expect(exits).toEqual([0]);
    await vi.waitFor(() => expect(host.creates).toHaveLength(2));
    expect(service.listActiveSessions()[0].state).toBe("running");
    await service.shutdown();
  });

it("delivers a fast rerun's output before its exit when both arrive before the route", async () => {
    const { service, host, launch } = createService();
    const action = await openAction(service, launch, "thread");
    const log: string[] = [];
    action.onCommandOutput((data) => log.push(`output:${Buffer.from(data).toString()}`));
    action.onCommandExit(({ exitCode }) => log.push(`exit:${exitCode}`));
    host.emit(exit(host.creates[0].sessionId));
    await vi.waitFor(() => expect(host.creates).toHaveLength(2));
    log.length = 0;
    // The command finishes inside create, before the service routes it: the
    // worker holds both, then records the output before main sees the exit.
    host.onCreate = (input) => {
      if (!input.launch.arguments.includes("-Command")) return;
      host.emit(output(input.sessionId, "again"));
      host.emit(exit(input.sessionId, 3));
    };
    const shell = host.creates[1].sessionId;
    host.onClose = (input) => {
      if (input.sessionId === shell) host.emit(exit(shell));
    };
    await action.run({ script: "again" });
    await vi.waitFor(() => expect(log).toContain("exit:3"));
    expect(log.filter((entry) => entry !== "exit:0")).toEqual(["output:again", "exit:3"]);
    await service.shutdown();
  });

  it("continues shell hand-off when an Action exit listener throws", async () => {
    const { service, host, launch } = createService();
    const action = await openAction(service, launch, "thread");
    action.onCommandExit(() => { throw new Error("persistence failed"); });
    expect(() => host.emit(exit(host.creates[0].sessionId))).not.toThrow();
    await vi.waitFor(() => expect(host.creates).toHaveLength(2));
    expect(service.listActiveSessions()[0].state).toBe("running");
    await service.shutdown();
  });

  it.each(["exit", "deadline"] as const)("releases the stop timer after %s", async (completion) => {
    const { service, host, launch } = createService();
    const action = await openAction(service, launch, "thread");
    const commandId = host.creates[0].sessionId;
    vi.useFakeTimers();
    try {
      const stopped = action.stopCommand("replace");
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1);
      if (completion === "exit") {
        host.emit(exit(commandId, 0));
      } else {
        await vi.advanceTimersByTimeAsync(4_999);
        expect(host.closes).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
      }
      await stopped;
      expect(vi.getTimerCount()).toBe(0);
      expect(host.closes.map(({ sessionId, reason }) => ({ sessionId, reason }))).toEqual(
        completion === "exit" ? [] : [{ sessionId: commandId, reason: "user" }],
      );
    } finally {
      vi.useRealTimers();
      await service.shutdown();
    }
  });

  it("still opens the shell on natural exit after a rerun fails to stop its command", async () => {
    const { service, host, launch } = createService();
    const action = await openAction(service, launch, "thread");
    host.closeError = new Error("close failed");
    vi.useFakeTimers();
    try {
      const rerun = expect(action.run({ script: "again" })).rejects.toThrow("close failed");
      await vi.advanceTimersByTimeAsync(5000);
      await rerun;
      host.emit(exit(host.creates[0].sessionId, 0));
      await vi.advanceTimersByTimeAsync(0);
      expect(host.creates).toHaveLength(2);
      expect(host.creates[1].launch.arguments).toEqual([]);
      expect(service.listActiveSessions()[0].state).toBe("running");
    } finally {
      vi.useRealTimers();
      await service.shutdown();
    }
  });

  it.each([
    { shell: "cmd.exe", prompt: `${process.cwd()}> ` },
    { shell: "/bin/bash", prompt: "$ " },
  ])("echoes a multiline command with the $shell prompt", async ({ shell, prompt }) => {
    const { service, host, launch } = createService();
    const client = socketClient(host);
    const action = await openAction(service, {
      ...launch, executable: shell, resolvedProfile: { ...launch.resolvedProfile, executable: shell },
    }, "thread", "first\nsecond");
    client.reattach(action.terminalSessionId, -1);
    expect(Buffer.concat(client.data.map(([, , bytes]) => bytes)).toString()).toBe(`\u001b[90m${prompt}\u001b[39mfirst\r\n  second\u001b[0m\r\n`);
    await service.shutdown();
  });

  it("uses graceful host close only after app shutdown enables it", async () => {
    const { service, host, launch } = createService();
    const first = await service.create("thread", launch);
    service.setGracefulKill(true);

    await service.kill(first.ptyId, "app-shutdown");
    const second = await service.create("thread", launch);
    await service.kill(second.ptyId);

    expect(host.closes.map(({ reason }) => reason)).toEqual([
      "app-shutdown",
      "user",
    ]);
  });

  it("retains sessions until bulk host shutdown completes", async () => {
    const { service, host, launch } = createService();
    await service.create("thread", launch);
    await service.create("thread", launch);
    let finish!: () => void;
    host.shutdown.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));

    const shutdown = service.shutdown();
    await vi.waitFor(() => expect(host.shutdown).toHaveBeenCalledOnce());
    expect(host.closes).toEqual([]);
    expect(service.listActiveSessions()).toHaveLength(2);
    finish();
    await shutdown;
    expect(service.listActiveSessions()).toEqual([]);
  });

  it("retains sessions when bulk host shutdown fails", async () => {
    const { service, host, launch } = createService();
    const created = await service.create("thread", launch);
    host.shutdown.mockRejectedValue(new Error("host shutdown failed"));

    await expect(service.shutdown()).rejects.toThrow("host shutdown failed");

    expect(host.shutdown).toHaveBeenCalledOnce();
    expect(service.listActiveSessions()).toEqual([
      { ...created, threadId: "thread" },
    ]);
  });
});

function openAction(
  service: TerminalService, launch: Parameters<TerminalService["create"]>[1], threadId: string,
  script = "bun run build",
) {
  return service.openActionTerminal(
    { threadId, actionId: "build", launch: { script } }, launch,
    async (input, cwd) => ({
      launch: { ...launch, arguments: ["-Command", input.script] },
      snapshot: {
        platform: "windows", script: input.script, checkoutPath: cwd,
        terminal: { executable: launch.executable, arguments: ["-Command", input.script] },
        environmentNames: [],
      },
    }),
  );
}
