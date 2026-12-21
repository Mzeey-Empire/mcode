// The server's tsconfig loads only part of bun-types; the data socket needs Bun.serve.
/// <reference types="bun-types/serve" />
/**
 * Terminal I/O worker: owns each PTY host child process and its Node IPC pipe,
 * so host traffic is read and written off the server's main event loop.
 *
 * Host containment stays on the main thread (see WorkerPtyHostChild), which is
 * why this worker reports the pid and leaves the job object or process group alone.
 *
 * The worker is the one sender of each host session's input, resize and close:
 * the host accepts only commandSeq === last + 1 and a closeSeq one past the
 * last command, so stamping and sending happen together here, in arrival order.
 *
 * It also owns terminal output (see TerminalDataPlane) and serves it on the
 * terminal data socket, so a keystroke's echo never waits on the main thread.
 */

import * as NodeBuffer from "node:buffer";
import * as NodeChildProcess from "node:child_process";
import * as NodeWorkerThreads from "node:worker_threads";
import * as Bun from "bun";
import { Effect, Exit, Scope } from "effect";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { TERMINAL_DATA_TAG } from "@mcode/contracts/ws/terminal-legacy-binary";
import {
  TerminalDataClientFrameSchema,
  type TerminalDataClientFrame,
  type TerminalDataServerFrame,
} from "@mcode/contracts/ws/terminal-data-channel";
import { extractToken, matchesAuthToken, validateInstanceAttachment, type RequestLike } from "../../../application/transport/auth.js";
import {
  PTY_HOST_HEARTBEAT_INTERVAL_MS,
  PtyHostServerMessageSchema,
  parsePtyHostEvent,
  type PtyHostEvent,
  type PtyHostServerMessage,
} from "../host/pty-host-protocol.js";
import { TerminalDataPlane, defaultTerminalDataSettings } from "./terminal-data-plane.js";
import {
  TerminalIoWorkerDataSchema,
  parseMainToIoMessage,
  type IoToMainMessage,
  type MainToIoMessage,
  type TerminalDataChannelConfig,
} from "./terminal-io-protocol.js";

/** Matches the supervisor's outbound bound, which no longer sees command traffic. */
const MAX_COMMAND_QUEUE_BYTES = 1_048_576;
/** Unsent bytes a data socket may hold before it is cut off; matches push.ts MAX_QUEUED_PUSH_BYTES. */
const MAX_QUEUED_SOCKET_BYTES = 16 * 1_024 * 1_024;
/** How often socket backpressure is applied to flow control. */
const BUFFERED_AMOUNT_POLL_MS = 50;
/** Allow queued IPC messages to drain before recovering a lost process completion. */
const HOST_MESSAGE_QUIET_MS = PTY_HOST_HEARTBEAT_INTERVAL_MS * 4;

/** A command to stamp and send; main's carry a request id, the data socket's do not. */
type HostCommand =
  | { readonly kind: "input"; readonly ptyId: string; readonly data: string }
  | { readonly kind: "resize"; readonly ptyId: string; readonly cols: number; readonly rows: number }
  | {
    readonly kind: "close";
    readonly ptyId: string;
    readonly hostSessionId: string;
    readonly reason: Extract<MainToIoMessage, { kind: "close" }>["reason"];
  };

/** The host session a terminal's commands reach, posted by main once the session runs. */
interface Route {
  readonly hostSessionId: string;
  readonly hostGeneration: string;
  readonly phase: "command" | "shell";
  /** The last commandSeq sent to this host session. */
  commandSeq: bigint;
  /** Set once close is sent: the host accepts nothing after its close barrier. */
  closing: boolean;
}

interface PartialInput {
  readonly id?: number;
  readonly hostSessionId: string;
  readonly hostGeneration: string;
  readonly chunks: string[];
  bytes: number;
}

interface HostProcess {
  readonly child: NodeChildProcess.ChildProcess;
  readonly hostGeneration: string;
  lastMessageAt: number;
  readonly scope: Scope.Closeable;
}

const workerScope = Scope.makeUnsafe();
const hosts = new Map<number, HostProcess>();
const hostIdsByGeneration = new Map<string, number>();
const commandBytes = new Map<number, number>();
const routes = new Map<string, Route>();
const sockets = new Set<Bun.ServerWebSocket<unknown>>();
const subscriptions = new Map<Bun.ServerWebSocket<unknown>, Set<string>>();
const pausedReaders = new WeakMap<Bun.ServerWebSocket<unknown>, Set<string>>();
const partialInput = new WeakMap<Bun.ServerWebSocket<unknown>, { inputs: Map<string, PartialInput>; bytes: number }>();
// Reject one logical write, then discard only its remaining continuation frames.
const discardedInput = new WeakMap<Bun.ServerWebSocket<unknown>, Set<string>>();

const dataPlane = new TerminalDataPlane({
  frame: (ptyId, bytes) => {
    const frame = streamFrame(bytes);
    for (const socket of sockets) {
      if (subscriptions.get(socket)?.has(ptyId) && !pausedReaders.get(socket)?.has(ptyId)) sendFrame(socket, frame);
    }
  },
  actionOutput: (ptyId, bytes) => post({ kind: "actionOutput", ptyId, bytes: copyBytes(bytes) }),
  releaseExit: (event) => {
    const hostId = hostIdsByGeneration.get(event.hostGeneration);
    if (hostId !== undefined) post({ kind: "hostMessage", hostId, message: event });
  },
  overflow: (hostGeneration) => {
    // The supervisor failed a host whose held events outgrew this bound; the
    // worker holds them now, so it ends the host and main restarts it.
    const hostId = hostIdsByGeneration.get(hostGeneration);
    if (hostId !== undefined) hosts.get(hostId)?.child.kill("SIGKILL");
  },
}, defaultTerminalDataSettings());

function post(message: IoToMainMessage): void {
  globalThis.postMessage(message);
}

/** A pooled Buffer views a shared 8 KiB slab; posting it would clone the whole slab. */
function copyBytes(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(bytes);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function spawnHost(message: Extract<MainToIoMessage, { kind: "spawnHost" }>): void {
  const { hostId } = message;
  const scope = Scope.forkUnsafe(workerScope);
  let child: NodeChildProcess.ChildProcess | undefined;
  startBoundary(Effect.acquireRelease(Effect.sync(() => {
    try {
      child = NodeChildProcess.spawn(message.executablePath, [message.entryPath], {
        env: message.env,
        stdio: ["ignore", "ignore", message.forwardStderr ? "pipe" : "ignore", "ipc"],
        detached: message.platform !== "win32",
        windowsHide: true,
      });
      return child;
    } catch (error) {
      post({ kind: "hostError", hostId, message: errorMessage(error) });
      return undefined;
    }
  }), (owned) => Effect.sync(() => {
    if (!owned) return;
    if (owned.exitCode === null && owned.signalCode === null) owned.kill("SIGKILL");
    if (owned.connected) owned.disconnect();
  })).pipe(Effect.provideService(Scope.Scope, scope)));
  if (!child) {
    startBoundary(Scope.close(scope, Exit.void));
    return;
  }
  hosts.set(hostId, { child, scope, hostGeneration: message.hostGeneration, lastMessageAt: performance.now() });
  hostIdsByGeneration.set(message.hostGeneration, hostId);
  child.on("message", (value: unknown) => receiveHostMessage(hostId, message.hostGeneration, value));
  child.on("error", (error) => post({ kind: "hostError", hostId, message: error.message }));
  child.on("disconnect", () => post({ kind: "hostDisconnect", hostId }));
  child.on("exit", (code, signal) => finishHost(hostId, code, signal));
  if (message.forwardStderr) {
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (text: string) => post({ kind: "hostStderr", hostId, text }));
  }
  // Child events are asynchronous, so the pid reaches the main thread before any of them.
  if (child.pid !== undefined) post({ kind: "hostSpawned", hostId, pid: child.pid });
}

function finishHost(hostId: number, code: number | null, signal: NodeJS.Signals | null): void {
  const host = hosts.get(hostId);
  if (!host) return;
  hosts.delete(hostId);
  commandBytes.delete(hostId);
  if (hostIdsByGeneration.get(host.hostGeneration) === hostId) hostIdsByGeneration.delete(host.hostGeneration);
  // A lost disconnect leaves the dead host's IPC channel marked open too.
  if (host.child.connected) host.child.disconnect();
  startBoundary(Scope.close(host.scope, Exit.void));
  dataPlane.hostExited(host.hostGeneration);
  post({ kind: "hostExit", hostId, code, signal });
}

function checkHostLiveness(): void {
  const now = performance.now();
  for (const [hostId, host] of hosts) {
    if (now - host.lastMessageAt < HOST_MESSAGE_QUIET_MS || host.child.pid === undefined) continue;
    // Bun workers can lose exit, close and disconnect together on Windows.
    // Heartbeats and output both defer this probe so completion follows queued IPC.
    try {
      process.kill(host.child.pid, 0);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ESRCH") {
        finishHost(hostId, host.child.exitCode, host.child.signalCode);
      }
    }
  }
}

/**
 * Keeps output on this thread and passes every other host event to main.
 * Main still validates those, so an invalid output or exit is passed on
 * as it came and fails the host there.
 */
function receiveHostMessage(hostId: number, hostGeneration: string, value: unknown): void {
  const host = hosts.get(hostId);
  if (host) host.lastMessageAt = performance.now();
  const kind = typeof value === "object" && value !== null ? (value as { kind?: unknown }).kind : undefined;
  if (kind === "output" || kind === "exit") {
    let event: PtyHostEvent | null = null;
    try {
      event = parsePtyHostEvent(value, hostGeneration);
    } catch {
      // Main's parse rejects it too and fails the host.
    }
    if (event !== null && receiveHostEvent(event)) return;
  }
  post({ kind: "hostMessage", hostId, message: value });
}

function receiveHostEvent(event: PtyHostEvent): boolean {
  if (event.kind === "output") {
    dataPlane.hostOutput(event);
    return true;
  }
  if (event.kind !== "exit") return false;
  for (const route of routes.values()) {
    if (route.hostSessionId === event.sessionId && route.hostGeneration === event.hostGeneration) route.closing = true;
  }
  return dataPlane.holdExit(event);
}

function sendToHost(message: Extract<MainToIoMessage, { kind: "hostMessage" }>): void {
  const { hostId, id } = message;
  const child = hosts.get(hostId)?.child;
  if (!child) {
    post({ kind: "hostSendResult", hostId, id, error: "PTY host channel is closed" });
    return;
  }
  try {
    if (message.message.kind === "create") {
      dataPlane.hostCreating(message.message.sessionId, message.message.hostGeneration);
    }
    child.send(message.message, (error) => {
      post(error ? { kind: "hostSendResult", hostId, id, error: error.message } : { kind: "hostSendResult", hostId, id });
    });
  } catch (error) {
    post({ kind: "hostSendResult", hostId, id, error: errorMessage(error) });
  }
}

interface CommandTarget {
  readonly route: Route;
  readonly hostId: number;
  readonly child: NodeChildProcess.ChildProcess;
}

/** Finds the live host session a command reaches, or says why it cannot be sent. */
function commandTarget(message: HostCommand): CommandTarget | string {
  const route = routes.get(message.ptyId);
  if (!route) return `PTY not found: ${message.ptyId}`;
  if (message.kind === "close" && message.hostSessionId !== route.hostSessionId) return "PTY host session is stale";
  if (route.closing) return "PTY is not running";
  const hostId = hostIdsByGeneration.get(route.hostGeneration);
  const child = hostId === undefined ? undefined : hosts.get(hostId)?.child;
  if (hostId === undefined || !child) return "PTY host channel is closed";
  return { route, hostId, child };
}

function replyToMain(id: number): (error?: string) => void {
  return (error) => post(error === undefined ? { kind: "commandResult", id } : { kind: "commandResult", id, error });
}

function sendCommand(message: HostCommand, reply: (error?: string) => void): void {
  const target = commandTarget(message);
  if (typeof target === "string") return reply(target);
  const { route, hostId, child } = target;
  let hostMessage: PtyHostServerMessage;
  try {
    hostMessage = PtyHostServerMessageSchema().parse(hostCommand(message, route, (route.commandSeq + 1n).toString()));
  } catch (error) {
    return reply(errorMessage(error));
  }
  const bytes = NodeBuffer.Buffer.byteLength(JSON.stringify(hostMessage), "utf8");
  const queuedBytes = commandBytes.get(hostId) ?? 0;
  if (queuedBytes + bytes > MAX_COMMAND_QUEUE_BYTES) return reply("PTY host channel queue exceeds 1 MiB");
  try {
    child.send(hostMessage, (error) => {
      if (hosts.has(hostId)) commandBytes.set(hostId, Math.max(0, (commandBytes.get(hostId) ?? 0) - bytes));
      reply(error ? error.message : undefined);
    });
  } catch (error) {
    return reply(errorMessage(error));
  }
  commandBytes.set(hostId, queuedBytes + bytes);
  // The sequence advances once the message is handed to the pipe, so the next
  // command is stamped from it even while this send is still in flight.
  if (message.kind === "close") route.closing = true;
  else route.commandSeq += 1n;
}

function hostCommand(message: HostCommand, route: Route, sequence: string): PtyHostServerMessage {
  const session = { contractVersion: 1, sessionId: route.hostSessionId, hostGeneration: route.hostGeneration } as const;
  switch (message.kind) {
    case "input":
      return {
        ...session, kind: "command.input", attachmentEpoch: "0", commandSeq: sequence,
        dataBase64: NodeBuffer.Buffer.from(message.data, "utf8").toString("base64"),
      };
    case "resize":
      return { ...session, kind: "command.resize", attachmentEpoch: "0", commandSeq: sequence, cols: message.cols, rows: message.rows };
    case "close":
      return { ...session, kind: "close", closeSeq: sequence, reason: message.reason };
  }
}

function streamFrame(bytes: Uint8Array): string | Uint8Array {
  return bytes[0] === TERMINAL_DATA_TAG ? bytes : new TextDecoder().decode(bytes);
}

function updateReaderPause(ptyId: string): void {
  if (!dataPlane.has(ptyId)) return;
  let readers = 0;
  let paused = 0;
  for (const [socket, terminals] of subscriptions) {
    if (!terminals.has(ptyId)) continue;
    readers += 1;
    if (pausedReaders.get(socket)?.has(ptyId)) paused += 1;
  }
  if (readers > 0 && readers === paused) dataPlane.pause(ptyId);
  else dataPlane.resume(ptyId);
}

function removeReader(socket: Bun.ServerWebSocket<unknown>): void {
  sockets.delete(socket);
  const terminals = subscriptions.get(socket);
  subscriptions.delete(socket);
  pausedReaders.delete(socket);
  partialInput.delete(socket);
  for (const ptyId of terminals ?? []) updateReaderPause(ptyId);
}

/** Sends one frame, cutting off a client too slow to drain what it already has. */
function sendFrame(socket: Bun.ServerWebSocket<unknown>, frame: string | Uint8Array): void {
  const bytes = typeof frame === "string" ? NodeBuffer.Buffer.byteLength(frame, "utf8") : frame.byteLength;
  if (socket.getBufferedAmount() + bytes > MAX_QUEUED_SOCKET_BYTES) {
    removeReader(socket);
    socket.terminate();
    return;
  }
  socket.send(frame);
}

function applyBufferedAmount(): void {
  let worst = 0;
  for (const socket of sockets) worst = Math.max(worst, socket.getBufferedAmount());
  dataPlane.applyBufferedAmount(worst);
}

function receiveClientFrame(socket: Bun.ServerWebSocket<unknown>, raw: string | NodeBuffer.Buffer): void {
  let frame: TerminalDataClientFrame;
  try {
    if (typeof raw !== "string") throw new Error("binary frame");
    frame = TerminalDataClientFrameSchema().parse(JSON.parse(raw));
  } catch {
    socket.close(1008, "Invalid terminal frame");
    return;
  }
  if (frame.t === "write" || frame.t === "resize") {
    receiveInputFrame(socket, frame);
    return;
  }
  switch (frame.t) {
    case "pause":
    case "resume":
      receiveFlowFrame(socket, frame);
      return;
    case "checkpoint":
      receiveCheckpointFrame(socket, frame);
      return;
    case "reattach":
      receiveReattachFrame(socket, frame);
      return;
  }
}

function receiveFlowFrame(socket: Bun.ServerWebSocket<unknown>, frame: Extract<TerminalDataClientFrame, { t: "pause" | "resume" }>): void {
  if (!dataPlane.has(frame.ptyId)) return;
  const terminals = subscriptions.get(socket) ?? new Set<string>();
  terminals.add(frame.ptyId);
  subscriptions.set(socket, terminals);
  const paused = pausedReaders.get(socket) ?? new Set<string>();
  if (frame.t === "pause") paused.add(frame.ptyId);
  else paused.delete(frame.ptyId);
  pausedReaders.set(socket, paused);
  updateReaderPause(frame.ptyId);
}

function inputAdmissionStopped(): boolean {
  return inputAdmission !== null && Atomics.load(inputAdmission, 0) !== 0;
}

function receiveInputFrame(socket: Bun.ServerWebSocket<unknown>, frame: Extract<TerminalDataClientFrame, { t: "write" | "resize" }>): void {
  if (frame.t === "resize") {
    if (inputAdmissionStopped()) return;
    sendCommand({ kind: "resize", ptyId: frame.ptyId, cols: frame.cols, rows: frame.rows }, (error) => {
      if (error === undefined) post({ kind: "resized", ptyId: frame.ptyId, cols: frame.cols, rows: frame.rows });
    });
    return;
  }
  const discarded = discardedInput.get(socket);
  if (discarded?.has(frame.ptyId)) {
    if (!frame.more) discarded.delete(frame.ptyId);
    return;
  }
  receiveWriteFrame(socket, frame);
}

function rejectInput(socket: Bun.ServerWebSocket<unknown>, ptyId: string, more = false, id?: number): void {
  const held = partialInput.get(socket);
  if (held) {
    held.bytes -= held.inputs.get(ptyId)?.bytes ?? 0;
    held.inputs.delete(ptyId);
  }
  if (more) {
    const discarded = discardedInput.get(socket) ?? new Set<string>();
    discarded.add(ptyId);
    discardedInput.set(socket, discarded);
  }
  const notice = JSON.stringify({ t: "inputRejected", ptyId, id } satisfies TerminalDataServerFrame);
  sendFrame(socket, notice);
}

function receiveWriteFrame(socket: Bun.ServerWebSocket<unknown>, frame: Extract<TerminalDataClientFrame, { t: "write" }>): void {
  const reject = () => rejectInput(socket, frame.ptyId, frame.more, frame.id);
  if (inputAdmissionStopped()) return reject();
  const target = commandTarget({ kind: "input", ptyId: frame.ptyId, data: "" });
  if (typeof target === "string") return reject();
  const held = partialInput.get(socket) ?? { inputs: new Map<string, PartialInput>(), bytes: 0 };
  const partial = held.inputs.get(frame.ptyId) ?? {
    id: frame.id,
    hostSessionId: target.route.hostSessionId,
    hostGeneration: target.route.hostGeneration,
    chunks: [], bytes: 0,
  };
  if (partial.id !== frame.id || partial.hostSessionId !== target.route.hostSessionId || partial.hostGeneration !== target.route.hostGeneration) return reject();
  // Count frame overhead too, so even empty continuation frames have a bound.
  const bytes = NodeBuffer.Buffer.byteLength(JSON.stringify(frame), "utf8");
  if (held.bytes + bytes > MAX_COMMAND_QUEUE_BYTES) return reject();
  partial.chunks.push(frame.data);
  if (frame.more) {
    partial.bytes += bytes;
    held.inputs.set(frame.ptyId, partial);
    held.bytes += bytes;
    partialInput.set(socket, held);
    return;
  }
  held.inputs.delete(frame.ptyId);
  held.bytes -= partial.bytes;
  sendBufferedInput(socket, frame.ptyId, partial.chunks, target, partial.id);
}

function sendBufferedInput(socket: Bun.ServerWebSocket<unknown>, ptyId: string, chunks: string[], target: CommandTarget, id?: number): void {
  const commandBytesNeeded = chunks.reduce((total, data, index) => {
    const command = hostCommand({ kind: "input", ptyId, data }, target.route, (target.route.commandSeq + BigInt(index) + 1n).toString());
    return total + NodeBuffer.Buffer.byteLength(JSON.stringify(command), "utf8");
  }, 0);
  if ((commandBytes.get(target.hostId) ?? 0) + commandBytesNeeded > MAX_COMMAND_QUEUE_BYTES) return rejectInput(socket, ptyId, false, id);
  // The host still needs bounded frames. Release them together only after the
  // whole paste arrived and the pipe has room, so a dropped socket sends none.
  let failed = false;
  let remaining = chunks.length;
  for (const data of chunks) {
    if (failed) break;
    sendCommand({ kind: "input", ptyId, data }, (error) => {
      if (error !== undefined && !failed) {
        failed = true;
        rejectInput(socket, ptyId, false, id);
      } else if (error === undefined) {
        remaining -= 1;
        if (remaining === 0 && !failed && id !== undefined) sendFrame(socket, JSON.stringify({ t: "written", id } satisfies TerminalDataServerFrame));
      }
    });
  }
}

function receiveCheckpointFrame(socket: Bun.ServerWebSocket<unknown>, frame: Extract<TerminalDataClientFrame, { t: "checkpoint" }>): void {
  try {
    sendFrame(socket, JSON.stringify({ t: "checkpointed", id: frame.id, ...dataPlane.checkpoint(frame.ptyId, frame.seq, frame.data, frame.size) } satisfies TerminalDataServerFrame));
  } catch (error) {
    sendFrame(socket, JSON.stringify({ t: "failed", id: frame.id, error: errorMessage(error) } satisfies TerminalDataServerFrame));
  }
}

function receiveReattachFrame(socket: Bun.ServerWebSocket<unknown>, frame: Extract<TerminalDataClientFrame, { t: "reattach" }>): void {
  try {
    const { chunks, result } = dataPlane.reattach(frame.ptyId, frame.lastSeq, frame.cold);
    const terminals = subscriptions.get(socket) ?? new Set<string>();
    terminals.add(frame.ptyId);
    subscriptions.set(socket, terminals);
    pausedReaders.get(socket)?.delete(frame.ptyId);
    // One socket carries the replay and then the reply, so the client
    // reads every replayed chunk before it learns the replay is done.
    for (const { bytes } of chunks) sendFrame(socket, streamFrame(bytes));
    sendFrame(socket, JSON.stringify({ t: "reattached", id: frame.id, result } satisfies TerminalDataServerFrame));
    updateReaderPause(frame.ptyId);
  } catch (error) {
    sendFrame(socket, JSON.stringify({ t: "failed", id: frame.id, error: errorMessage(error) } satisfies TerminalDataServerFrame));
  }
}

/** Admits a client that presents this server's token and, in single-instance mode, its instance. */
function admits(request: Request, config: TerminalDataChannelConfig): boolean {
  const url = new URL(request.url);
  const presented: RequestLike = {
    url: url.pathname + url.search,
    headers: {
      authorization: request.headers.get("authorization") ?? undefined,
      cookie: request.headers.get("cookie") ?? undefined,
    },
  };
  return validateInstanceAttachment(presented, config).ok && matchesAuthToken(extractToken(presented), config.authToken);
}

async function listen(config: TerminalDataChannelConfig): Promise<void> {
  try {
    await runBoundary(acquireDataServer(config));
  } catch (error) {
    await runBoundary(Scope.close(workerScope, Exit.die(error)));
    throw error;
  }
}

function acquireDataServer(config: TerminalDataChannelConfig): Effect.Effect<void> {
  return Effect.gen(function* () {
    const server = yield* Effect.acquireRelease(Effect.sync(() => Bun.serve({
      hostname: config.hostname,
      port: config.port,
      fetch(request: Request, bunServer: Bun.Server<unknown>) {
        if (!admits(request, config)) return new Response("Unauthorized", { status: 401 });
        return bunServer.upgrade(request, { data: undefined }) ? undefined : new Response("Upgrade required", { status: 426 });
      },
      websocket: {
        open: (socket: Bun.ServerWebSocket<unknown>) => {
          sockets.add(socket);
          sendFrame(socket, JSON.stringify(dataPlane.lifecycleSnapshot()));
        },
        message: receiveClientFrame,
        close: (socket: Bun.ServerWebSocket<unknown>) => {
          removeReader(socket);
        },
      },
    })), (owned) => Effect.promise(async () => { await owned.stop(true); }));
    if (server.port === undefined) throw new Error("Terminal data socket has no port");
    post({ kind: "listening", port: server.port });
    yield* Effect.acquireRelease(
      Effect.sync(() => setInterval(applyBufferedAmount, BUFFERED_AMOUNT_POLL_MS)),
      (timer) => Effect.sync(() => clearInterval(timer)),
    );
  }).pipe(Effect.provideService(Scope.Scope, workerScope));
}

globalThis.onmessage = (event: MessageEvent<unknown>): void => {
  const message = parseMainToIoMessage(event.data);
  if (message.kind === "shutdown") {
    startBoundary(Scope.close(workerScope, Exit.void).pipe(Effect.andThen(Effect.sync(() => {
      post({ kind: "shutdownComplete" });
      globalThis.close();
    }))));
    return;
  }
  receiveMainMessage(message);
};

function receiveMainMessage(message: Exclude<MainToIoMessage, { kind: "shutdown" }>): void {
  switch (message.kind) {
    case "spawnHost":
      spawnHost(message);
      return;
    case "hostMessage":
      sendToHost(message);
      return;
    case "killHost":
      hosts.get(message.hostId)?.child.kill(message.signal as NodeJS.Signals | undefined);
      return;
    case "route":
      receiveRoute(message);
      return;
    case "unroute":
      receiveUnroute(message);
      return;
    case "input":
    case "resize":
    case "close":
      sendCommand(message, replyToMain(message.id));
      return;
    default:
      receiveDataPlaneMessage(message);
  }
}

function receiveRoute(message: Extract<MainToIoMessage, { kind: "route" }>): void {
  const running = dataPlane.route(message);
  updateReaderPause(message.ptyId);
  routes.set(message.ptyId, {
    hostSessionId: message.hostSessionId, hostGeneration: message.hostGeneration,
    phase: message.phase, commandSeq: 0n, closing: !running,
  });
  replyToMain(message.id)();
}

function receiveUnroute(message: Extract<MainToIoMessage, { kind: "unroute" }>): void {
  // A later phase may already own the terminal; only its own unroute removes it.
  if (routes.get(message.ptyId)?.hostSessionId === message.hostSessionId) routes.delete(message.ptyId);
  dataPlane.unroute(message.ptyId, message.hostSessionId);
}

function receiveDataPlaneMessage(message: Extract<MainToIoMessage, { kind: "open" | "inject" | "exited" | "remove" | "settings" }>): void {
  switch (message.kind) {
    case "open":
      dataPlane.open(message.ptyId);
      updateReaderPause(message.ptyId);
      return;
    case "inject":
      dataPlane.inject(message.ptyId, message.bytes);
      return;
    case "exited":
      dataPlane.exited(message.ptyId, message.code, message.runSeq);
      sendLifecycleNotice(message);
      return;
    case "remove":
      for (const socket of sockets) {
        subscriptions.get(socket)?.delete(message.ptyId);
        pausedReaders.get(socket)?.delete(message.ptyId);
      }
      dataPlane.remove(message.ptyId);
      return;
    case "settings":
      dataPlane.updateSettings(message);
      return;
  }
}

function sendLifecycleNotice(message: Extract<MainToIoMessage, { kind: "exited" }>): void {
  const notice = JSON.stringify({
    t: "lifecycle", ptyId: message.ptyId, runSeq: message.runSeq, exitCode: message.code,
  } satisfies TerminalDataServerFrame);
  for (const socket of sockets) sendFrame(socket, notice);
}

const workerData = TerminalIoWorkerDataSchema().parse(NodeWorkerThreads.workerData ?? { dataChannel: null });
const { dataChannel } = workerData;
const inputAdmission = workerData.inputAdmission ? new Int32Array(workerData.inputAdmission) : null;
startBoundary(Effect.acquireRelease(
  Effect.sync(() => setInterval(checkHostLiveness, PTY_HOST_HEARTBEAT_INTERVAL_MS).unref()),
  (timer) => Effect.sync(() => clearInterval(timer)),
).pipe(Effect.provideService(Scope.Scope, workerScope)));
NodeWorkerThreads.parentPort?.once("close", () => { startBoundary(Scope.close(workerScope, Exit.void)); });
// Startup rejection must reach the worker's error handler after its resources close.
if (dataChannel) void listen(dataChannel);
