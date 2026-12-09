import type { TerminalPlatform } from "@mcode/contracts/models/terminal";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { InMemoryPtyHostCleanupLedger } from "../../testing/in-memory-pty-host-cleanup-ledger.js";
import type { PtyHostCreate } from "../../host/pty-host-adapter.js";
import type { PtyHostEvent } from "../../host/pty-host-protocol.js";
import { PtyHostSupervisor } from "../../host/pty-host-supervisor.js";
import type { SpawnPtyHostChildOptions } from "../../host/pty-host-child.js";
import { TerminalIoWorker, createTerminalIoWorker } from "../worker-pty-host-child.js";
import { connectDataSocket, type DataSocketReader } from "./data-socket-reader.js";
import { TerminalDataSocket } from "../../../../../../web/src/features/terminal/adapters/terminal-data-socket.js";
import { decodeTerminalDataFrame } from "@mcode/contracts/ws/terminal-legacy-binary";
import { onPtyData, onPtyExit } from "../../../../../../web/src/features/terminal/adapters/pty-data-registry.js";
import { useTerminalStore } from "../../../../../../web/src/features/terminal/state/terminalStore.js";

vi.mock("@/transport", () => ({
  getTransport: () => {
    throw new Error("Unexpected main transport access");
  },
}));

const DATA_TOKEN = "data-socket-token";

type ClientReport =
  | { readonly kind: "open"; readonly at: number }
  | { readonly kind: "echo"; readonly typedAt: number; readonly echoedAt: number }
  | { readonly kind: "closed"; readonly code: number };

const TEST_PLATFORM: TerminalPlatform =
  process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux";
const nativeRequire = NodeModule.createRequire(import.meta.url);
const desktopRequire = NodeModule.createRequire(NodePath.resolve(process.cwd(), "../desktop/package.json"));

const SESSION_ID = "abcdef12-abcd-4abc-8abc-abcdefabcdef";

let tempDir = "";

function shellLaunch(): PtyHostCreate["launch"] {
  const windows = TEST_PLATFORM === "windows";
  const executable = windows ? process.env.ComSpec ?? "cmd.exe" : "/bin/bash";
  const args = windows ? ["/Q"] : ["--noprofile", "--norc"];
  return {
    requestedProfileId: "automatic",
    resolvedProfile: {
      id: windows ? "certified:windows-cmd" : `certified:${TEST_PLATFORM}-bash`,
      name: windows ? "Command Prompt" : "Bash",
      executable, arguments: args, source: "certified", platform: TEST_PLATFORM,
    },
    scope: { kind: "workspace", workspaceId: SESSION_ID },
    arguments: args,
  };
}

function hostOptions(): SpawnPtyHostChildOptions {
  const executablePath: unknown = desktopRequire("electron");
  if (typeof executablePath !== "string") throw new Error("Electron host executable is unavailable");
  return {
    platform: process.platform,
    architecture: process.arch,
    entryPath: NodePath.join(tempDir, "pty-host.cjs"),
    executablePath,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      NODE_PATH: ["node-pty", "koffi"]
        .map((name) => NodePath.dirname(NodePath.dirname(nativeRequire.resolve(`${name}/package.json`))))
        .join(NodePath.delimiter),
    },
  };
}

function protectedEnv(): PtyHostCreate["protectedEnv"] {
  return ["SystemRoot", "ComSpec"].flatMap((name) => {
    const value = process.env[name];
    return value === undefined ? [] : [{ name, value }];
  });
}

function createTestTerminalIo(): TerminalIoWorker {
  return new TerminalIoWorker({
    authToken: DATA_TOKEN, singleInstance: false, instanceToken: null, worktreeIdentity: null,
    hostname: "127.0.0.1", port: 0,
  });
}

/** Resolves true when the socket opens and false when the server refuses it. */
function socketOpens(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new WebSocket(url);
    socket.onopen = () => {
      socket.close();
      resolve(true);
    };
    socket.onerror = () => resolve(false);
    socket.onclose = () => resolve(false);
  });
}

describe.runIf(["win32", "darwin", "linux"].includes(process.platform))("PTY host run through the terminal I/O worker", () => {
  it.each([false, true])("delivers unviewed lifecycle with an outage: %s", async (outage) => {
    const terminalIo = createTestTerminalIo();
    const { port } = await terminalIo.dataChannelReady();
    terminalIo.open("unviewed");
    useTerminalStore.setState({ terminals: {}, ptyToThread: {}, activeTerminalByScope: {}, pendingLifecycleByPty: {} });
    const snapshot = [{ ptyId: "unviewed", threadId: "thread", runSeq: 1, state: "running" as const }];
    useTerminalStore.getState().reconcileActiveSessions(snapshot);
    const sockets: WebSocket[] = [];
    const adapter = new TerminalDataSocket({
      resolveUrl: async () => `ws://127.0.0.1:${port}/?token=${DATA_TOKEN}`,
      connect: (url) => {
        const socket = new WebSocket(url);
        sockets.push(socket);
        return socket;
      },
      onLifecycle: (entry) => {
        if (entry.state === "running") {
          useTerminalStore.getState().recordTerminalRestart(entry.ptyId, entry.runSeq);
        } else {
          useTerminalStore.getState().recordTerminalExit(entry.ptyId, { code: entry.exitCode, signal: null, reason: "natural" }, entry.runSeq);
        }
      },
    });
    try {
      // A checkpoint fences connection setup without subscribing to output.
      await adapter.checkpoint("unviewed", 0, "");
      if (outage) {
        await new Promise<void>((resolve) => {
          sockets[0]!.addEventListener("close", () => resolve(), { once: true });
          sockets[0]!.close();
        });
      }
      terminalIo.exited("unviewed", 7, 1);
      if (outage) {
        await adapter.checkpoint("unviewed", 0, "");
      }
      await vi.waitFor(() => expect(useTerminalStore.getState().terminals.thread).toMatchObject([
        { id: "unviewed", state: "exited", runSeq: 1, exitCode: 7 },
      ]));
      useTerminalStore.getState().reconcileActiveSessions(snapshot);
      expect(useTerminalStore.getState().terminals.thread).toMatchObject([
        { id: "unviewed", state: "exited", runSeq: 1, exitCode: 7 },
      ]);
    } finally {
      adapter.dispose();
      terminalIo.remove("unviewed");
    }
  });
  it("restores a hidden terminal's lifecycle after reconnect without resuming output", async () => {
    const terminalIo = createTestTerminalIo();
    const { port } = await terminalIo.dataChannelReady();
    terminalIo.open("hidden");
    useTerminalStore.setState({ terminals: {}, ptyToThread: {}, activeTerminalByScope: {}, pendingExitsByPty: {} });
    const snapshot = [{ ptyId: "hidden", threadId: "thread", runSeq: 1, state: "running" as const }];
    const viewEvents: string[] = [];
    const stopData = onPtyData("hidden", ({ payload }) => viewEvents.push(new TextDecoder().decode(payload)));
    const stopExit = onPtyExit("hidden", ({ code }) => viewEvents.push(`exit:${code}`));
    const sockets: WebSocket[] = [];
    useTerminalStore.getState().reconcileActiveSessions(snapshot);
    const adapter = new TerminalDataSocket({
      resolveUrl: async () => `ws://127.0.0.1:${port}/?token=${DATA_TOKEN}`,
      connect: (url) => {
        const socket = new WebSocket(url);
        sockets.push(socket);
        return socket;
      },
      onLifecycle: ({ ptyId, runSeq, exitCode, state }) => {
        if (state === "running") {
          useTerminalStore.getState().recordTerminalRestart(ptyId, runSeq);
          return;
        }
        useTerminalStore.getState().recordTerminalExit(ptyId, { code: exitCode, signal: null, reason: "natural" }, runSeq);
      },
    });
    try {
      await adapter.reattach("hidden", -1);
      adapter.pause("hidden");
      await adapter.checkpoint("hidden", 0, "");
      sockets[0]?.close();
      await vi.waitFor(() => expect(sockets[1]?.readyState).toBe(WebSocket.OPEN));
      useTerminalStore.getState().reconcileActiveSessions(snapshot);
      // A reply on the replacement socket fences the restored output pause.
      await adapter.checkpoint("hidden", 0, "");
      terminalIo.inject("hidden", new TextEncoder().encode("final output"));
      terminalIo.exited("hidden", 7, 1);
      await vi.waitFor(() => expect(useTerminalStore.getState().terminals.thread).toMatchObject([
        { id: "hidden", state: "exited", runSeq: 1, exitCode: 7 },
      ]));
      expect(viewEvents).toEqual([]);
      adapter.resume("hidden");
      await vi.waitFor(() => expect(viewEvents).toEqual(["final output", "exit:7"]));
    } finally {
      adapter.dispose();
      stopData();
      stopExit();
      terminalIo.remove("hidden");
    }
  });
  it("keeps retained terminals usable when a stale subscription disconnects", async () => {
    const terminalIo = createTestTerminalIo();
    const { port } = await terminalIo.dataChannelReady();
    terminalIo.open("removed");
    terminalIo.open("retained");
    const lost: string[] = [];
    terminalIo.subscribeTerminalData((event) => {
      if (event.kind === "lost") lost.push(event.ptyId);
    });
    const url = `ws://127.0.0.1:${port}/?token=${DATA_TOKEN}`;
    const stale = new TerminalDataSocket({ resolveUrl: async () => url });
    const survivor = new TerminalDataSocket({ resolveUrl: async () => url });
    const output: string[] = [];
    const stopData = onPtyData("retained", ({ payload }) => output.push(new TextDecoder().decode(payload)));
    try {
      await survivor.reattach("retained", -1);
      terminalIo.remove("removed");
      stale.pause("removed");
      await stale.checkpoint("retained", 0, "");
      stale.dispose();
      await expect(survivor.checkpoint("retained", -1, "")).resolves.toEqual({ accepted: true });
      terminalIo.inject("retained", new TextEncoder().encode("still retained"));
      await vi.waitFor(() => expect(output).toEqual(["still retained"]));
      expect(lost).toEqual([]);
    } finally {
      stale.dispose();
      survivor.dispose();
      stopData();
      terminalIo.remove("retained");
    }
  });
  it("replays final output before exit when a paused reader reattaches on the same socket", async () => {
    const terminalIo = createTestTerminalIo();
    const { port } = await terminalIo.dataChannelReady();
    terminalIo.open("terminal");
    const readers: WebSocket[] = [];
    async function reader() {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/?token=${DATA_TOKEN}`);
      readers.push(socket);
      socket.binaryType = "arraybuffer";
      const output: string[] = [];
      const events: string[] = [];
      const notices: Array<{ runSeq: number; exitCode: number | null }> = [];
      let nextId = 1;
      const replies = new Map<number, () => void>();
      socket.onmessage = (event: MessageEvent<unknown>) => {
        if (event.data instanceof ArrayBuffer) {
          const text = new TextDecoder().decode(decodeTerminalDataFrame(new Uint8Array(event.data)).payload);
          output.push(text);
          events.push(text);
        } else if (typeof event.data === "string") {
          const frame = JSON.parse(event.data);
          if (frame.t === "exit") events.push(`exit:${frame.code}`);
          if (frame.t === "lifecycle") notices.push({ runSeq: frame.runSeq, exitCode: frame.exitCode });
          replies.get(frame.id)?.();
        }
      };
      await new Promise<void>((resolve, reject) => { socket.onopen = () => resolve(); socket.onerror = reject; });
      return {
        socket, output, events, notices,
        pause: () => new Promise<void>((resolve) => {
          socket.send(JSON.stringify({ t: "pause", ptyId: "terminal" }));
          const id = nextId++;
          replies.set(id, resolve);
          socket.send(JSON.stringify({ t: "checkpoint", id, ptyId: "terminal", seq: 0, data: "" }));
        }),
        reattach: (lastSeq = -1) => new Promise<void>((resolve) => {
          const id = nextId++;
          replies.set(id, resolve);
          socket.send(JSON.stringify({ t: "reattach", id, ptyId: "terminal", lastSeq }));
        }),
      };
    }
    try {
      const a = await reader();
      const b = await reader();
      await a.reattach();
      await b.reattach();
      await a.pause();
      terminalIo.inject("terminal", new TextEncoder().encode("first"));
      await vi.waitFor(() => expect(b.output).toEqual(["first"]));
      expect(a.output).toEqual([]);
      await new Promise<void>((resolve) => { a.socket.onclose = () => resolve(); a.socket.close(); });
      const replacement = await reader();
      await replacement.pause();
      await replacement.reattach();
      expect(replacement.output).toEqual(["first"]);
      terminalIo.inject("terminal", new TextEncoder().encode("live"));
      await vi.waitFor(() => expect(replacement.output).toEqual(["first", "live"]));
      await replacement.pause();
      terminalIo.inject("terminal", new TextEncoder().encode("second"));
      terminalIo.exited("terminal", 7, 1);
      await vi.waitFor(() => expect(b.output).toEqual(["first", "live", "second"]));
      await vi.waitFor(() => expect(b.events).toEqual(["first", "live", "second", "exit:7"]));
      await vi.waitFor(() => expect(replacement.notices).toEqual([{ runSeq: 1, exitCode: 7 }]));
      expect(replacement.events).toEqual(["first", "live"]);
      replacement.events.length = 0;
      await replacement.reattach(2);
      expect(replacement.output).toEqual(["first", "live", "second"]);
      expect(replacement.events).toEqual(["second", "exit:7"]);
      await replacement.reattach(4);
      expect(replacement.events).toEqual(["second", "exit:7"]);
    } finally {
      for (const socket of readers) socket.close();
    }
  });
  beforeAll(async () => {
    const devDir = NodePath.resolve(process.cwd(), "../../.dev");
    NodeFS.mkdirSync(devDir, { recursive: true });
    tempDir = NodeFS.mkdtempSync(NodePath.join(devDir, "terminal-io-test-"));
    await build({
      entryPoints: [NodePath.resolve(process.cwd(), "src/features/terminal/host/pty-host-entry.ts")],
      outfile: NodePath.join(tempDir, "pty-host.cjs"),
      bundle: true, platform: "node", target: "node22", format: "cjs",
      external: ["node-pty", "koffi"],
      banner: { js: 'var __importMetaUrl = require("url").pathToFileURL(__filename).href;' },
      define: { "import.meta.url": "__importMetaUrl" },
    });
    await build({
      entryPoints: [NodePath.resolve(process.cwd(), "src/features/terminal/io/__tests__/pty-input-host.fixture.ts")],
      outfile: NodePath.join(tempDir, "input-host.cjs"),
      bundle: true, platform: "node", target: "node22", format: "cjs",
    });
  }, 30_000);

  afterAll(() => {
    NodeFS.rmSync(tempDir, { recursive: true, force: true });
  });

  it("delivers every Unicode paste byte through the worker and production host parser", async () => {
    const terminalIo = createTestTerminalIo();
    const child = terminalIo.spawnHost({ ...hostOptions(), entryPath: NodePath.join(tempDir, "input-host.cjs") }, "1");
    const received: string[] = [];
    let ready = false;
    child.on("message", (message: unknown) => {
      if (typeof message !== "object" || message === null || !("kind" in message)) return;
      if (message.kind === "ready") ready = true;
      if (message.kind === "received" && "data" in message && typeof message.data === "string") received.push(message.data);
    });
    const { port } = await terminalIo.dataChannelReady();
    const client = new TerminalDataSocket({ resolveUrl: () => Promise.resolve(`ws://127.0.0.1:${port}/?token=${DATA_TOKEN}`) });
    try {
      await vi.waitFor(() => expect(ready).toBe(true), { timeout: 5_000 });
      await terminalIo.route({ ptyId: "terminal", runSeq: 1, hostSessionId: SESSION_ID, hostGeneration: "1", phase: "shell" });
      const paste = "a".repeat(65_535) + "😀" + "é".repeat(32_768) + "終\r";
      await client.reattach("terminal", -1);
      await expect(client.writeConfirmed("terminal", paste)).resolves.toBe(true);
      await vi.waitFor(() => expect(received.join("")).toBe(paste));
    } finally {
      client.dispose();
      child.kill("SIGKILL");
      child.disposeContainment?.();
    }
  }, 20_000);

  it("discards a disconnected paste prefix before accepting input from a new socket", async () => {
    const terminalIo = createTestTerminalIo();
    const child = terminalIo.spawnHost({ ...hostOptions(), entryPath: NodePath.join(tempDir, "input-host.cjs") }, "1");
    const received: string[] = [];
    let ready = false;
    child.on("message", (message: unknown) => {
      if (typeof message !== "object" || message === null || !("kind" in message)) return;
      if (message.kind === "ready") ready = true;
      if (message.kind === "received" && "data" in message && typeof message.data === "string") received.push(message.data);
    });
    const { port } = await terminalIo.dataChannelReady();
    const url = `ws://127.0.0.1:${port}/?token=${DATA_TOKEN}`;
    const socket = new WebSocket(url);
    const frames: unknown[] = [];
    socket.onmessage = (event) => { if (typeof event.data === "string") frames.push(JSON.parse(event.data)); };
    let replacement: WebSocket | undefined;
    try {
      await vi.waitFor(() => expect(ready && socket.readyState === WebSocket.OPEN).toBe(true), { timeout: 5_000 });
      terminalIo.open("terminal");
      await terminalIo.route({ ptyId: "terminal", runSeq: 1, hostSessionId: SESSION_ID, hostGeneration: "1", phase: "shell" });
      socket.send(JSON.stringify({ t: "write", ptyId: "terminal", data: "dangerous-prefix", more: true }));
      socket.send(JSON.stringify({ t: "reattach", id: 1, ptyId: "terminal", lastSeq: -1 }));
      await vi.waitFor(() => expect(frames).toContainEqual({ t: "reattached", id: 1, result: { mode: "delta", replayThrough: -1 } }), { timeout: 5_000 });
      socket.close();
      await vi.waitFor(() => expect(socket.readyState).toBe(WebSocket.CLOSED), { timeout: 5_000 });
      replacement = new WebSocket(url);
      await vi.waitFor(() => expect(replacement?.readyState).toBe(WebSocket.OPEN), { timeout: 5_000 });
      replacement.send(JSON.stringify({ t: "write", ptyId: "terminal", data: "safe\r" }));
      await vi.waitFor(() => expect(received).toEqual(["safe\r"]));
    } finally {
      socket.close();
      replacement?.close();
      child.kill("SIGKILL");
      child.disposeContainment?.();
    }
  }, 20_000);

  it("rejects a paste when its command session changes to a following shell", async () => {
    const terminalIo = createTestTerminalIo();
    const child = terminalIo.spawnHost({ ...hostOptions(), entryPath: NodePath.join(tempDir, "input-host.cjs") }, "1");
    const received: string[] = [];
    let ready = false;
    child.on("message", (message: unknown) => {
      if (typeof message !== "object" || message === null || !("kind" in message)) return;
      if (message.kind === "ready") ready = true;
      if (message.kind === "received" && "data" in message && typeof message.data === "string") received.push(message.data);
    });
    const { port } = await terminalIo.dataChannelReady();
    const socket = new WebSocket(`ws://127.0.0.1:${port}/?token=${DATA_TOKEN}`);
    const frames: unknown[] = [];
    socket.onmessage = (event) => { if (typeof event.data === "string") frames.push(JSON.parse(event.data)); };
    try {
      await vi.waitFor(() => expect(ready && socket.readyState === WebSocket.OPEN).toBe(true), { timeout: 5_000 });
      terminalIo.open("terminal");
      socket.send(JSON.stringify({ t: "write", ptyId: "terminal", data: "gap", id: 37 }));
      await vi.waitFor(() => expect(frames).toContainEqual({ t: "inputRejected", ptyId: "terminal", id: 37 }));
      frames.length = 0;
      await terminalIo.route({ ptyId: "terminal", runSeq: 1, hostSessionId: SESSION_ID, hostGeneration: "1", phase: "command" });
      socket.send(JSON.stringify({ t: "write", ptyId: "terminal", data: "dangerous", more: true }));
      socket.send(JSON.stringify({ t: "reattach", id: 1, ptyId: "terminal", lastSeq: -1 }));
      await vi.waitFor(() => expect(frames).toContainEqual({ t: "reattached", id: 1, result: { mode: "delta", replayThrough: -1 } }));
      await terminalIo.route({ ptyId: "terminal", runSeq: 1, hostSessionId: "12345678-abcd-4abc-8abc-abcdefabcdef", hostGeneration: "1", phase: "shell" });
      socket.send(JSON.stringify({ t: "write", ptyId: "terminal", data: "discarded-middle", more: true }));
      socket.send(JSON.stringify({ t: "write", ptyId: "terminal", data: "\r" }));
      await vi.waitFor(() => expect(frames).toContainEqual({ t: "inputRejected", ptyId: "terminal" }));
      expect(received).toEqual([]);
      socket.send(JSON.stringify({ t: "write", ptyId: "terminal", data: "safe\r" }));
      await vi.waitFor(() => expect(received).toEqual(["safe\r"]));
      expect(frames.filter((frame) => typeof frame === "object" && frame !== null && "t" in frame && frame.t === "inputRejected")).toEqual([
        { t: "inputRejected", ptyId: "terminal" },
      ]);
    } finally {
      socket.close();
      child.kill("SIGKILL");
      child.disposeContainment?.();
    }
  }, 20_000);

  it("settles discovery across a replacement that fails before listening", async () => {
    const workers: Worker[] = [];
    const terminalIo = new TerminalIoWorker({
      authToken: DATA_TOKEN, singleInstance: false, instanceToken: null, worktreeIdentity: null,
      hostname: "127.0.0.1", port: 0,
    }, (data) => {
      const worker = createTerminalIoWorker(data);
      workers.push(worker);
      return worker;
    });
    try {
      await terminalIo.dataChannelReady();
      workers[0]!.dispatchEvent(new ErrorEvent("error", { message: "replace initial worker" }));
      const discoveredPorts: number[] = [];
      const discoveries = [terminalIo.dataChannel(), terminalIo.dataChannel()];
      for (const discovery of discoveries) {
        void discovery.then(({ port }) => discoveredPorts.push(port));
      }
      workers[1]!.dispatchEvent(new ErrorEvent("error", { message: "replacement failed before listening" }));
      const { port } = await terminalIo.dataChannelReady();
      await vi.waitFor(() => expect(discoveredPorts).toEqual([port, port]), { timeout: 1_000 });
      expect(await socketOpens(`ws://127.0.0.1:${port}/?token=${DATA_TOKEN}`)).toBe(true);
    } finally {
      terminalIo.stopInputAdmission();
      for (const worker of workers) worker.terminate();
    }
  }, 5_000);

  it("rejects pending discovery when input admission stops", async () => {
    const workers: Worker[] = [];
    const terminalIo = new TerminalIoWorker({
      authToken: DATA_TOKEN, singleInstance: false, instanceToken: null, worktreeIdentity: null,
      hostname: "127.0.0.1", port: 0,
    }, (data) => {
      const worker = createTerminalIoWorker(data);
      workers.push(worker);
      return worker;
    });
    try {
      const discovery = terminalIo.dataChannel();
      const rejected = expect(discovery).rejects.toBeInstanceOf(Error);
      terminalIo.stopInputAdmission();
      await rejected;
    } finally {
      terminalIo.stopInputAdmission();
      for (const worker of workers) worker.terminate();
    }
  }, 2_000);

  it("preserves never-routed terminals when the worker is replaced", async () => {
    const workers: Worker[] = [];
    const terminalIo = new TerminalIoWorker({
      authToken: DATA_TOKEN, singleInstance: false, instanceToken: null, worktreeIdentity: null,
      hostname: "127.0.0.1", port: 0,
    }, (data) => {
      const worker = createTerminalIoWorker(data);
      workers.push(worker);
      return worker;
    });
    const lost: string[] = [];
    terminalIo.subscribeTerminalData((event) => {
      if (event.kind === "lost") lost.push(event.ptyId);
    });
    try {
      terminalIo.open("terminal");
      await terminalIo.dataChannelReady();
      workers[0]!.dispatchEvent(new ErrorEvent("error", { message: "test worker failure" }));
      expect(lost).toEqual([]);
      const { port } = await terminalIo.dataChannelReady();
      expect(workers).toHaveLength(2);
      const socket = new WebSocket(`ws://127.0.0.1:${port}/?token=${DATA_TOKEN}`);
      const frames: unknown[] = [];
      const reply = new Promise<unknown>((resolve, reject) => {
        socket.onopen = () => socket.send(JSON.stringify({ t: "reattach", id: 1, ptyId: "terminal", lastSeq: -1 }));
        socket.onmessage = (event) => {
          const frame = JSON.parse(String(event.data));
          frames.push(frame);
          if (frame.t !== "reattached") return;
          socket.close();
          resolve(frame);
        };
        socket.onerror = reject;
      });
      expect(await reply).toEqual({ t: "reattached", id: 1, result: { mode: "delta", replayThrough: -1 } });
      expect(frames[0]).toEqual({ t: "lifecycleSnapshot", terminals: [] });
    } finally {
      for (const worker of workers) worker.terminate();
    }
  }, 20_000);

  it("accepts shell input after a pending approval mount resize and later approval", async () => {
    const terminalIo = createTestTerminalIo();
    const supervisor = new PtyHostSupervisor({
      platform: TEST_PLATFORM, cleanupLedger: new InMemoryPtyHostCleanupLedger(),
      startupTimeoutMs: 20_000, operationTimeoutMs: 20_000, commands: terminalIo,
      spawnHost: (hostGeneration) => terminalIo.spawnHost(hostOptions(), hostGeneration),
    });
    const { port } = await terminalIo.dataChannelReady();
    const client = new TerminalDataSocket({ resolveUrl: () => Promise.resolve(`ws://127.0.0.1:${port}/?token=${DATA_TOKEN}`) });
    let reader: DataSocketReader | undefined;
    try {
      await supervisor.start();
      terminalIo.open("terminal");
      await client.resize("terminal", 100, 30);
      await client.reattach("terminal", -1);
      // Approval creates and routes the process after the terminal view mounted.
      await supervisor.create({
        sessionId: SESSION_ID, hostGeneration: "1", launch: shellLaunch(), cwd: process.cwd(),
        protectedEnv: protectedEnv(), cols: 100, rows: 30,
      });
      supervisor.route({ ptyId: "terminal", runSeq: 1, hostSessionId: SESSION_ID, hostGeneration: "1", phase: "shell" });
      const output: string[] = [];
      const decoder = new TextDecoder();
      reader = await connectDataSocket(`ws://127.0.0.1:${port}/?token=${DATA_TOKEN}`, (_ptyId, _seq, bytes) => output.push(decoder.decode(bytes)));
      reader.resume("terminal");
      client.write("terminal", "echo pending-approved\r");
      await vi.waitFor(() => expect(output.join("")).toContain("pending-approved"), { timeout: 5_000 });
    } finally {
      reader?.close();
      client.dispose();
      await supervisor.shutdown();
    }
  }, 40_000);

  it("reports stalled host IPC exhaustion and accepts later writes after the pipe drains", async () => {
    const terminalIo = createTestTerminalIo();
    const child = terminalIo.spawnHost({ ...hostOptions(), entryPath: NodePath.join(tempDir, "input-host.cjs") }, "1");
    const received: string[] = [];
    let ready = false;
    child.on("message", (message: unknown) => {
      if (typeof message !== "object" || message === null || !("kind" in message)) return;
      if (message.kind === "ready") ready = true;
      if (message.kind === "received" && "data" in message && typeof message.data === "string") received.push(message.data);
    });
    const { port } = await terminalIo.dataChannelReady();
    const socket = new WebSocket(`ws://127.0.0.1:${port}/?token=${DATA_TOKEN}`);
    const controls: unknown[] = [];
    socket.onmessage = (event: MessageEvent<unknown>) => {
      if (typeof event.data === "string") controls.push(JSON.parse(event.data));
    };
    const write = (data: string) => socket.send(JSON.stringify({ t: "write", ptyId: "terminal", data }));
    try {
      await vi.waitFor(() => expect(ready && socket.readyState === WebSocket.OPEN).toBe(true));
      await terminalIo.route({ ptyId: "terminal", runSeq: 1, hostSessionId: SESSION_ID, hostGeneration: "1", phase: "shell" });
      write("stall");
      await vi.waitFor(() => expect(received).toEqual(["stall"]));
      for (let index = 0; index < 32; index += 1) write("x".repeat(65_536));
      await vi.waitFor(() => expect(controls).toContainEqual({ t: "inputRejected", ptyId: "terminal" }));
      await new Promise((resolve) => setTimeout(resolve, 2_100));
      write("suffix\r");
      await vi.waitFor(() => expect(received).toContain("suffix\r"));
    } finally {
      socket.close();
      child.kill("SIGKILL");
      child.disposeContainment?.();
    }
  }, 20_000);

  it("accepts an authenticated data client when terminal settings start the worker first", async () => {
    const terminalIo = createTestTerminalIo();
    terminalIo.updateSettings({ scrollback: 1024, highBytes: 512, lowBytes: 256 });
    const { port } = await terminalIo.dataChannel();
    await expect(socketOpens(`ws://127.0.0.1:${port}/?token=${DATA_TOKEN}`)).resolves.toBe(true);
  }, 20_000);

  it("relays the handshake so the supervisor reaches a healthy host", async () => {
    const terminalIo = createTestTerminalIo();
    const supervisor = new PtyHostSupervisor({
      platform: TEST_PLATFORM,
      cleanupLedger: new InMemoryPtyHostCleanupLedger(),
      startupTimeoutMs: 20_000,
      commands: terminalIo,
      spawnHost: (hostGeneration) => terminalIo.spawnHost(hostOptions(), hostGeneration),
    });
    try {
      await expect(supervisor.start()).resolves.toEqual({ hostGeneration: "1", state: "healthy" });
    } finally {
      await supervisor.shutdown();
    }
  }, 30_000);

  it("stamps a resize in flight, two writes and a close with consecutive sequences the host accepts", async () => {
    const terminalIo = createTestTerminalIo();
    const supervisor = new PtyHostSupervisor({
      platform: TEST_PLATFORM,
      cleanupLedger: new InMemoryPtyHostCleanupLedger(),
      startupTimeoutMs: 20_000,
      operationTimeoutMs: 20_000,
      commands: terminalIo,
      spawnHost: (hostGeneration) => terminalIo.spawnHost(hostOptions(), hostGeneration),
    });
    const events: PtyHostEvent[] = [];
    supervisor.subscribe((event) => events.push(event));
    try {
      await supervisor.start();
      await supervisor.create({
        sessionId: SESSION_ID, hostGeneration: "1", launch: shellLaunch(), cwd: process.cwd(),
        protectedEnv: protectedEnv(), cols: 80, rows: 24,
      });
      supervisor.route({ ptyId: "terminal", runSeq: 1, hostSessionId: SESSION_ID, hostGeneration: "1", phase: "shell" });
      // Nothing is awaited between sends, so each is stamped while the previous one is still in flight.
      await Promise.all([
        supervisor.resize("terminal", 100, 30),
        supervisor.write("terminal", "echo one\r"),
        supervisor.write("terminal", "echo two\r"),
        supervisor.close({ ptyId: "terminal", sessionId: SESSION_ID, hostGeneration: "1", reason: "user" }),
      ]);
      const acknowledged = events.flatMap((event) => (event.kind === "commandAck" ? [event.appliedCommandSeq] : []));
      expect(acknowledged).toEqual(["1", "2", "3"]);
      expect(events.find((event) => event.kind === "exit")).toMatchObject({ sessionId: SESSION_ID, reason: "user-close" });
      expect(events.filter((event) => event.kind === "failure")).toEqual([]);
      await expect(supervisor.write("terminal", "late")).rejects.toThrow("PTY is not running");
    } finally {
      await supervisor.shutdown();
    }
  }, 40_000);

  it("rejects commands and late routing after a host-session exit while another shell runs", async () => {
    const terminalIo = createTestTerminalIo();
    const supervisor = new PtyHostSupervisor({
      platform: TEST_PLATFORM, cleanupLedger: new InMemoryPtyHostCleanupLedger(),
      startupTimeoutMs: 20_000, operationTimeoutMs: 20_000, commands: terminalIo,
      spawnHost: (generation) => terminalIo.spawnHost(hostOptions(), generation),
    });
    const events: PtyHostEvent[] = [];
    supervisor.subscribe((event) => events.push(event));
    const secondSession = "12345678-abcd-4abc-8abc-abcdefabcdef";
    try {
      await supervisor.start();
      for (const sessionId of [SESSION_ID, secondSession]) {
        await supervisor.create({ sessionId, hostGeneration: "1", launch: shellLaunch(), cwd: process.cwd(),
          protectedEnv: protectedEnv(), cols: 80, rows: 24 });
        supervisor.route({ ptyId: sessionId, runSeq: 1, hostSessionId: sessionId, hostGeneration: "1", phase: "shell" });
      }
      await terminalIo.input(SESSION_ID, "exit\r");
      await vi.waitFor(() => expect(events.filter((event) => event.kind === "exit").map((event) => event.sessionId)).toEqual([SESSION_ID]), { timeout: 5_000 });
      // Main has received the exit but has not un-routed it yet.
      const lateCommands = () => Promise.allSettled([
        terminalIo.input(SESSION_ID, "late\r"), terminalIo.resize(SESSION_ID, 100, 30),
      ]);
      expect((await lateCommands()).map((result) => result.status)).toEqual(["rejected", "rejected"]);
      terminalIo.route({ ptyId: SESSION_ID, runSeq: 1, hostSessionId: SESSION_ID, hostGeneration: "1", phase: "shell" });
      expect((await lateCommands()).map((result) => result.status)).toEqual(["rejected", "rejected"]);
      await terminalIo.input(secondSession, "echo still-running\r");
      await vi.waitFor(() => expect(events.filter((event) => event.kind === "commandAck" && event.sessionId === secondSession)
        .map((event) => event.appliedCommandSeq)).toEqual(["1"]));
      expect(events.filter((event) => event.kind === "failure")).toEqual([]);
    } finally {
      await supervisor.shutdown();
    }
  }, 40_000);

  it("orders socket resize before input and refuses further input at the shutdown boundary", async () => {
    const terminalIo = createTestTerminalIo();
    const supervisor = new PtyHostSupervisor({
      platform: TEST_PLATFORM,
      cleanupLedger: new InMemoryPtyHostCleanupLedger(),
      startupTimeoutMs: 20_000,
      operationTimeoutMs: 20_000,
      commands: terminalIo,
      spawnHost: (hostGeneration) => terminalIo.spawnHost(hostOptions(), hostGeneration),
    });
    const events: PtyHostEvent[] = [];
    supervisor.subscribe((event) => events.push(event));
    try {
      await supervisor.start();
      await supervisor.create({
        sessionId: SESSION_ID, hostGeneration: "1", launch: shellLaunch(), cwd: process.cwd(),
        protectedEnv: ["SystemRoot", "ComSpec"].flatMap((name) => {
          const value = process.env[name];
          return value === undefined ? [] : [{ name, value }];
        }),
        cols: 80, rows: 24,
      });
      supervisor.route({ ptyId: "terminal", runSeq: 1, hostSessionId: SESSION_ID, hostGeneration: "1", phase: "shell" });

      const { port } = await terminalIo.dataChannelReady();
      const socket = new WebSocket(`ws://127.0.0.1:${port}/?token=${DATA_TOKEN}`);
      await new Promise<void>((resolve, reject) => { socket.onopen = () => resolve(); socket.onerror = reject; });
      try {
        socket.send(JSON.stringify({ t: "resize", ptyId: "terminal", cols: 100, rows: 30 }));
        socket.send(JSON.stringify({ t: "write", ptyId: "terminal", data: "echo one\r" }));
        socket.send(JSON.stringify({ t: "write", ptyId: "terminal", data: "echo two\r" }));
        await vi.waitFor(() => expect(events.filter((event) => event.kind === "commandAck")).toHaveLength(3));
        terminalIo.stopInputAdmission();
        socket.send(JSON.stringify({ t: "write", ptyId: "terminal", data: "echo forbidden\r" }));
        // A reply on this socket proves the worker processed the preceding write.
        const replied = new Promise<void>((resolve) => {
          socket.onmessage = (event) => { if (typeof event.data === "string" && JSON.parse(event.data).t === "reattached") resolve(); };
        });
        socket.send(JSON.stringify({ t: "reattach", id: 1, ptyId: "terminal", lastSeq: -1 }));
        await replied;
        await supervisor.close({ ptyId: "terminal", sessionId: SESSION_ID, hostGeneration: "1", reason: "user" });
      } finally {
        socket.close();
      }

      const acknowledged = events.flatMap((event) => (event.kind === "commandAck" ? [event.appliedCommandSeq] : []));
      expect(acknowledged).toEqual(["1", "2", "3"]);
      expect(events.find((event) => event.kind === "exit")).toMatchObject({ sessionId: SESSION_ID, reason: "user-close" });
      expect(events.filter((event) => event.kind === "failure")).toEqual([]);
      await expect(supervisor.write("terminal", "late")).rejects.toThrow("PTY is not running");
    } finally {
      await supervisor.shutdown();
    }
  }, 40_000);

  it("reports one exit after the host's queued messages when the host is killed", async () => {
    const child = createTestTerminalIo().spawnHost(hostOptions(), "1");
    const events: string[] = [];
    child.on("message", (message) => {
      events.push((message as { kind?: string }).kind ?? "unknown");
    });
    child.on("exit", () => events.push("exit"));
    try {
      child.send({ contractVersion: 1, kind: "handshake", requestedGeneration: "1", platform: TEST_PLATFORM });
      await vi.waitFor(() => expect(events).toContain("heartbeat"), { timeout: 20_000 });

      child.kill("SIGKILL");
      await vi.waitFor(() => expect(events).toContain("exit"), { timeout: 10_000 });
      // Several heartbeat intervals pass: a late message or a second exit would land here.
      await new Promise((resolve) => setTimeout(resolve, 1_000));

      expect(events.filter((event) => event === "exit")).toEqual(["exit"]);
      expect(events.at(-1)).toBe("exit");
      expect(events.slice(0, 2)).toEqual(["ready", "heartbeat"]);
      expect(child.connected).toBe(false);
    } finally {
      child.kill("SIGKILL");
      child.disposeContainment?.();
    }
  }, 30_000);

  it("echoes typed input over the data socket while the main thread is blocked", async () => {
    const terminalIo = createTestTerminalIo();
    const supervisor = new PtyHostSupervisor({
      platform: TEST_PLATFORM,
      cleanupLedger: new InMemoryPtyHostCleanupLedger(),
      startupTimeoutMs: 20_000,
      operationTimeoutMs: 20_000,
      commands: terminalIo,
      spawnHost: (hostGeneration) => terminalIo.spawnHost(hostOptions(), hostGeneration),
    });
    const client = new Worker(new URL("./terminal-data-client.worker.ts", import.meta.url), { type: "module" });
    const reports: ClientReport[] = [];
    let reader: DataSocketReader | undefined;
    client.addEventListener("message", (event: MessageEvent<ClientReport>) => reports.push(event.data));
    try {
      await supervisor.start();
      await supervisor.create({
        sessionId: SESSION_ID, hostGeneration: "1", launch: shellLaunch(), cwd: process.cwd(),
        protectedEnv: protectedEnv(), cols: 80, rows: 24,
      });
      supervisor.route({ ptyId: "terminal", runSeq: 1, hostSessionId: SESSION_ID, hostGeneration: "1", phase: "shell" });
      const { port } = await terminalIo.dataChannelReady();
      // Wait for the prompt, so the shell is reading input before the clock starts.
      const shellOutput: string[] = [];
      const decoder = new TextDecoder();
      reader = await connectDataSocket(`ws://127.0.0.1:${port}/?token=${DATA_TOKEN}`, (_ptyId, _seq, bytes) => shellOutput.push(decoder.decode(bytes)));
      reader.resume("terminal");
      await vi.waitFor(() => expect(shellOutput.join("")).toMatch(/[>$]\s*$/), { timeout: 20_000 });

      client.postMessage({ kind: "connect", url: `ws://127.0.0.1:${port}/?token=${DATA_TOKEN}`, ptyId: "terminal", marker: "mcode4a" });
      // The client connects, authenticates, types and reads the echo while this thread waits.
      const blockedAt = Date.now();
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2_000);
      const unblockedAt = Date.now();

      await vi.waitFor(() => expect(reports.some((report) => report.kind === "echo")).toBe(true), { timeout: 5_000 });
      const echo = reports.find((report) => report.kind === "echo");
      expect(echo?.kind === "echo" && echo.echoedAt).toBeGreaterThan(blockedAt);
      expect(echo?.kind === "echo" && echo.echoedAt).toBeLessThan(unblockedAt);
      expect(echo?.kind === "echo" && echo.echoedAt - echo.typedAt).toBeLessThan(50);
    } finally {
      reader?.close();
      client.terminate();
      await supervisor.shutdown();
    }
  }, 40_000);

  it("refuses a data socket with a missing or wrong token", async () => {
    const terminalIo = createTestTerminalIo();
    const { port } = await terminalIo.dataChannelReady();

    await expect(socketOpens(`ws://127.0.0.1:${port}/`)).resolves.toBe(false);
    await expect(socketOpens(`ws://127.0.0.1:${port}/?token=wrong-token`)).resolves.toBe(false);
    await expect(socketOpens(`ws://127.0.0.1:${port}/?token=${DATA_TOKEN}`)).resolves.toBe(true);
  }, 20_000);
});
