/**
 * Terminal I/O worker: owns each PTY host child process and its Node IPC pipe,
 * so host traffic is read and written off the server's main event loop.
 *
 * Host containment stays on the main thread (see WorkerPtyHostChild), which is
 * why this worker reports the pid and leaves the job object or process group alone.
 */

import * as NodeChildProcess from "node:child_process";
import {
  parseMainToIoMessage,
  type IoToMainMessage,
  type MainToIoMessage,
} from "./terminal-io-protocol.js";

const hosts = new Map<number, NodeChildProcess.ChildProcess>();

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
  child.on("message", (value: unknown) => post({ kind: "hostMessage", hostId, message: value }));
  child.on("error", (error) => post({ kind: "hostError", hostId, message: error.message }));
  child.on("disconnect", () => post({ kind: "hostDisconnect", hostId }));
  child.on("exit", (code, signal) => {
    hosts.delete(hostId);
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

globalThis.onmessage = (event: MessageEvent<unknown>): void => {
  const message = parseMainToIoMessage(event.data);
  if (message.kind === "spawnHost") {
    spawnHost(message);
    return;
  }
  if (message.kind === "hostMessage") {
    sendToHost(message);
    return;
  }
  hosts.get(message.hostId)?.kill(message.signal as NodeJS.Signals | undefined);
};
