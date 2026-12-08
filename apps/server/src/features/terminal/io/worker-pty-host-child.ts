/**
 * Main-thread side of the terminal I/O worker: a PtyHostChild whose process
 * and IPC pipe live on the worker, so host traffic does not queue behind the
 * server's main event loop.
 */

import * as NodeEvents from "node:events";
import { serverModuleUrl } from "../../../runtime/environment/server-module-url.js";
import { createHostContainment, type SpawnPtyHostChildOptions } from "../host/pty-host-child.js";
import type { PtyHostClose, PtyHostRoute } from "../host/pty-host-adapter.js";
import type { PtyHostServerMessage } from "../host/pty-host-protocol.js";
import type { PtyHostChild, PtyHostCommandChannel } from "../host/pty-host-supervisor.js";
import {
  parseIoToMainMessage,
  type IoToMainMessage,
  type MainToIoMessage,
} from "./terminal-io-protocol.js";

type SendCallback = (error: Error | null) => void;

interface QueuedSend {
  readonly message: PtyHostServerMessage;
  readonly callback: SendCallback | undefined;
}

type HostPhase = "spawning" | "contained" | "exited";

interface PendingCommand {
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
}

/** Creates the worker thread that owns PTY host processes. */
export type TerminalIoWorkerFactory = () => Worker;

/** One PTY host process owned by the terminal I/O worker. */
export class WorkerPtyHostChild extends NodeEvents.EventEmitter implements PtyHostChild {
  pid: number | undefined = undefined;
  connected = true;
  private phase: HostPhase = "spawning";
  private nextSendId = 1;
  private disposeHostContainment: () => void = () => undefined;
  private readonly queued: QueuedSend[] = [];
  private readonly sendCallbacks = new Map<number, SendCallback>();

  constructor(
    private readonly hostId: number,
    private readonly options: SpawnPtyHostChildOptions,
    private readonly post: (message: MainToIoMessage) => void,
  ) {
    super();
  }

  /** Queues messages until the host is contained, then relays them through the worker. */
  send(message: PtyHostServerMessage, callback?: SendCallback): boolean {
    if (this.phase === "spawning") {
      this.queued.push({ message, callback });
      return true;
    }
    this.postMessage(message, callback);
    return true;
  }

  /** Asks the worker to signal the host process. */
  kill(signal?: NodeJS.Signals): boolean {
    if (this.phase === "exited") return false;
    this.post({ kind: "killHost", hostId: this.hostId, ...(signal ? { signal } : {}) });
    return true;
  }

  /** Releases the host's job object or kills its POSIX process group. */
  disposeContainment(): void {
    this.disposeHostContainment();
  }

  /** Applies one worker report about this host, in the order the worker sent it. */
  receive(message: IoToMainMessage): void {
    switch (message.kind) {
      case "hostSpawned":
        this.contain(message.pid);
        return;
      case "hostMessage":
        this.emit("message", message.message);
        return;
      case "hostSendResult":
        this.settleSend(message.id, message.error);
        return;
      case "hostStderr":
        this.options.onStderr?.(message.text);
        return;
      case "hostError":
        this.failQueuedSends(new Error(message.message));
        this.emitError(new Error(message.message));
        return;
      case "hostDisconnect":
        this.connected = false;
        return;
      case "hostExit":
        this.markExited(new Error("PTY host process exited"));
        this.emit("exit", message.code, message.signal as NodeJS.Signals | null);
        return;
    }
  }

  /** Ends a host whose worker died: its pipe is gone, so the process must not outlive it. */
  loseWorker(error: Error): void {
    if (this.phase === "exited") return;
    if (this.pid !== undefined) {
      try {
        process.kill(this.pid, "SIGKILL");
      } catch {
        // The host already exited.
      }
    }
    this.markExited(error);
    this.emitError(error);
    this.emit("exit", null, "SIGKILL");
  }

  private contain(pid: number): void {
    this.pid = pid;
    try {
      // Containment runs before the handshake is released, as it did when the
      // host was spawned on this thread, so the host never runs a PTY uncontained.
      this.disposeHostContainment = createHostContainment(
        pid,
        { platform: this.options.platform, architecture: this.options.architecture },
        () => this.kill("SIGKILL"),
      );
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.failQueuedSends(failure);
      this.emitError(failure);
      return;
    }
    this.phase = "contained";
    for (const { message, callback } of this.queued.splice(0)) this.postMessage(message, callback);
  }

  private postMessage(message: PtyHostServerMessage, callback: SendCallback | undefined): void {
    const id = this.nextSendId++;
    if (callback) this.sendCallbacks.set(id, callback);
    this.post({ kind: "hostMessage", hostId: this.hostId, id, message });
  }

  private settleSend(id: number, error: string | undefined): void {
    const callback = this.sendCallbacks.get(id);
    if (!callback) return;
    this.sendCallbacks.delete(id);
    callback(error === undefined ? null : new Error(error));
  }

  private markExited(error: Error): void {
    this.phase = "exited";
    this.connected = false;
    this.failQueuedSends(error);
  }

  private failQueuedSends(error: Error): void {
    for (const { callback } of this.queued.splice(0)) callback?.(error);
  }

  private emitError(error: Error): void {
    // A supervisor that already gave up on this host removed its listeners;
    // an unheard error must not crash the server.
    if (this.listenerCount("error") > 0) this.emit("error", error);
  }
}

/**
 * Owns the one terminal I/O worker, routes each host's reports to it, and
 * forwards terminal commands for the worker to sequence. One supervisor uses
 * a worker, because the worker finds a host by its supervisor generation.
 */
export class TerminalIoWorker implements PtyHostCommandChannel {
  private worker: Worker | null = null;
  private nextHostId = 1;
  private nextCommandId = 1;
  private readonly hosts = new Map<number, WorkerPtyHostChild>();
  private readonly pendingCommands = new Map<number, PendingCommand>();

  constructor(private readonly createWorker: TerminalIoWorkerFactory = createTerminalIoWorker) {}

  /** Routes a running host session's commands; postMessage order keeps it ahead of them. */
  route(route: PtyHostRoute): void {
    this.worker?.postMessage({ kind: "route", ...route } satisfies MainToIoMessage);
  }

  /** Stops routing to one host session. */
  unroute(ptyId: string, hostSessionId: string): void {
    this.worker?.postMessage({ kind: "unroute", ptyId, hostSessionId } satisfies MainToIoMessage);
  }

  /** Sends input for the worker to stamp and send after earlier commands. */
  input(ptyId: string, data: string): Promise<void> {
    return this.command((id) => ({ kind: "input", id, ptyId, data }));
  }

  /** Sends a resize for the worker to stamp and send after earlier commands. */
  resize(ptyId: string, cols: number, rows: number): Promise<void> {
    return this.command((id) => ({ kind: "resize", id, ptyId, cols, rows }));
  }

  /** Sends a close for the worker to stamp one past the session's last command. */
  close(input: PtyHostClose): Promise<void> {
    return this.command((id) => ({ kind: "close", id, ptyId: input.ptyId, hostSessionId: input.sessionId, reason: input.reason }));
  }

  /** Spawns one PTY host on the worker, starting the worker on first use. */
  spawnHost(options: SpawnPtyHostChildOptions, hostGeneration: string): PtyHostChild {
    if (!options.executablePath) {
      throw new Error("PTY host executable path is required.");
    }
    const worker = this.worker ?? this.start();
    const hostId = this.nextHostId++;
    const child = new WorkerPtyHostChild(hostId, options, (message) => worker.postMessage(message));
    this.hosts.set(hostId, child);
    worker.postMessage({
      kind: "spawnHost",
      hostId,
      hostGeneration,
      platform: options.platform,
      executablePath: options.executablePath,
      entryPath: options.entryPath,
      env: definedEnv(options.env ?? process.env),
      forwardStderr: options.onStderr !== undefined,
    } satisfies MainToIoMessage);
    return child;
  }

  private start(): Worker {
    const worker = this.createWorker();
    // An idle worker must not keep a stopping server alive. Bun's Worker has
    // unref; the DOM Worker type the server compiles against omits it.
    if ("unref" in worker && typeof worker.unref === "function") worker.unref();
    worker.addEventListener("message", (event: MessageEvent<unknown>) => this.receive(worker, event.data));
    worker.addEventListener("error", (event) => this.fail(worker, new Error(`Terminal I/O worker failed: ${event.message}`)));
    worker.addEventListener("close", () => this.fail(worker, new Error("Terminal I/O worker exited")));
    this.worker = worker;
    return worker;
  }

  private command(build: (id: number) => MainToIoMessage): Promise<void> {
    const worker = this.worker;
    if (!worker) return Promise.reject(new Error("PTY host channel is unavailable"));
    const id = this.nextCommandId++;
    return new Promise<void>((resolve, reject) => {
      this.pendingCommands.set(id, { resolve, reject });
      worker.postMessage(build(id));
    });
  }

  private receive(worker: Worker, data: unknown): void {
    let message: IoToMainMessage;
    try {
      message = parseIoToMainMessage(data);
    } catch (error) {
      this.fail(worker, new Error(`Terminal I/O worker sent an invalid message: ${String(error)}`));
      return;
    }
    if (message.kind === "commandResult") {
      const pending = this.pendingCommands.get(message.id);
      this.pendingCommands.delete(message.id);
      if (message.error === undefined) pending?.resolve();
      else pending?.reject(new Error(message.error));
      return;
    }
    const child = this.hosts.get(message.hostId);
    if (!child) return;
    if (message.kind === "hostExit") this.hosts.delete(message.hostId);
    child.receive(message);
  }

  private fail(worker: Worker, error: Error): void {
    if (this.worker !== worker) return;
    this.worker = null;
    worker.terminate();
    const hosts = [...this.hosts.values()];
    this.hosts.clear();
    const commands = [...this.pendingCommands.values()];
    this.pendingCommands.clear();
    for (const host of hosts) host.loseWorker(error);
    for (const command of commands) command.reject(error);
  }
}

function definedEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined) result[name] = value;
  }
  return result;
}

/** Starts the terminal I/O worker from source or from the bundled server. */
export function createTerminalIoWorker(): Worker {
  const moduleUrl = serverModuleUrl(import.meta.url);
  const filename = moduleUrl.endsWith(".cjs") ? "./terminal-io.worker.cjs" : "./terminal-io.worker.ts";
  const options = { type: "module", smol: true } satisfies WorkerOptions & { smol: boolean };
  return new Worker(new URL(filename, moduleUrl), options);
}
