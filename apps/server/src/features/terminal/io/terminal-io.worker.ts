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
 */

import * as NodeBuffer from "node:buffer";
import * as NodeChildProcess from "node:child_process";
import { PtyHostServerMessageSchema, type PtyHostServerMessage } from "../host/pty-host-protocol.js";
import {
  parseMainToIoMessage,
  type IoToMainMessage,
  type MainToIoMessage,
} from "./terminal-io-protocol.js";

/** Matches the supervisor's outbound bound, which no longer sees command traffic. */
const MAX_COMMAND_QUEUE_BYTES = 1_048_576;

type CommandMessage = Extract<MainToIoMessage, { kind: "input" | "resize" | "close" }>;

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

const hosts = new Map<number, NodeChildProcess.ChildProcess>();
const hostIdsByGeneration = new Map<string, number>();
const commandBytes = new Map<number, number>();
const routes = new Map<string, Route>();

function post(message: IoToMainMessage): void {
  globalThis.postMessage(message);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function spawnHost(message: Extract<MainToIoMessage, { kind: "spawnHost" }>): void {
  const { hostId } = message;
  let child: NodeChildProcess.ChildProcess;
  try {
    child = NodeChildProcess.spawn(message.executablePath, [message.entryPath], {
      env: message.env,
      stdio: ["ignore", "ignore", message.forwardStderr ? "pipe" : "ignore", "ipc"],
      detached: message.platform !== "win32",
      windowsHide: true,
    });
  } catch (error) {
    post({ kind: "hostError", hostId, message: errorMessage(error) });
    return;
  }
  hosts.set(hostId, child);
  hostIdsByGeneration.set(message.hostGeneration, hostId);
  child.on("message", (value: unknown) => post({ kind: "hostMessage", hostId, message: value }));
  child.on("error", (error) => post({ kind: "hostError", hostId, message: error.message }));
  child.on("disconnect", () => post({ kind: "hostDisconnect", hostId }));
  child.on("exit", (code, signal) => {
    hosts.delete(hostId);
    commandBytes.delete(hostId);
    if (hostIdsByGeneration.get(message.hostGeneration) === hostId) hostIdsByGeneration.delete(message.hostGeneration);
    post({ kind: "hostExit", hostId, code, signal });
  });
  if (message.forwardStderr) {
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (text: string) => post({ kind: "hostStderr", hostId, text }));
  }
  // Child events are asynchronous, so the pid reaches the main thread before any of them.
  if (child.pid !== undefined) post({ kind: "hostSpawned", hostId, pid: child.pid });
}

function sendToHost(message: Extract<MainToIoMessage, { kind: "hostMessage" }>): void {
  const { hostId, id } = message;
  const child = hosts.get(hostId);
  if (!child) {
    post({ kind: "hostSendResult", hostId, id, error: "PTY host channel is closed" });
    return;
  }
  try {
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
function commandTarget(message: CommandMessage): CommandTarget | string {
  const route = routes.get(message.ptyId);
  if (!route) return `PTY not found: ${message.ptyId}`;
  if (message.kind === "close" && message.hostSessionId !== route.hostSessionId) return "PTY host session is stale";
  if (route.closing) return "PTY is not running";
  const hostId = hostIdsByGeneration.get(route.hostGeneration);
  const child = hostId === undefined ? undefined : hosts.get(hostId);
  if (hostId === undefined || !child) return "PTY host channel is closed";
  return { route, hostId, child };
}

function sendCommand(message: CommandMessage): void {
  const reply = (error?: string): void =>
    post(error === undefined ? { kind: "commandResult", id: message.id } : { kind: "commandResult", id: message.id, error });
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

function hostCommand(message: CommandMessage, route: Route, sequence: string): PtyHostServerMessage {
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

globalThis.onmessage = (event: MessageEvent<unknown>): void => {
  const message = parseMainToIoMessage(event.data);
  switch (message.kind) {
    case "spawnHost":
      spawnHost(message);
      return;
    case "hostMessage":
      sendToHost(message);
      return;
    case "killHost":
      hosts.get(message.hostId)?.kill(message.signal as NodeJS.Signals | undefined);
      return;
    case "route":
      routes.set(message.ptyId, {
        hostSessionId: message.hostSessionId, hostGeneration: message.hostGeneration,
        phase: message.phase, commandSeq: 0n, closing: false,
      });
      return;
    case "unroute":
      // A later phase may already own the terminal; only its own unroute removes it.
      if (routes.get(message.ptyId)?.hostSessionId === message.hostSessionId) routes.delete(message.ptyId);
      return;
    default:
      sendCommand(message);
  }
};
