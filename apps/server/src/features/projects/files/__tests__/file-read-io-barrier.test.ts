import "reflect-metadata";
import * as NodeFS from "node:fs";
import * as NodeHTTP from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { _resetForTest, addClient } from "../../../../application/transport/push.js";
import { createWsServer } from "../../../../application/transport/ws-server.js";
import { GitWorktreeService } from "../../git/git-worktree-service.js";
import { FileService } from "../file-service.js";
import { routeFileRpc } from "../transport/file-rpc.js";

type HeldApi = "realpath" | "stat" | "open" | "readdir";

const AUTH = "barrier-test-token";
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const BARRIER_WAIT_MS = 1_500;

let temp: string;
let rootA: string;
let rootB: string;
let service: FileService;
let server: NodeHTTP.Server;
let transport: ReturnType<typeof createWsServer>;
let origin: string;
const releases: Array<() => void> = [];
let pushed: Array<{ type: "push"; channel: string; data: { threadId?: string; changedPaths?: string[] } }>;

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function isUnder(root: string, path: string): boolean {
  return path === root || path.startsWith(root + NodePath.sep);
}

/**
 * Holds one promise-based filesystem call for a directory until released, the way a stalled
 * network mount or a slow disk would. Calls for other directories run untouched.
 */
function holdIo(api: HeldApi, heldRoot: string) {
  const original = NodeFS.promises[api] as (...args: unknown[]) => Promise<unknown>;
  const gate = deferred();
  const reached = deferred();
  vi.spyOn(NodeFS.promises, api).mockImplementation((async (path: unknown, ...rest: unknown[]) => {
    if (typeof path === "string" && isUnder(heldRoot, path)) {
      reached.resolve();
      await gate.promise;
    }
    return original.call(NodeFS.promises, path, ...rest);
  }) as never);
  releases.push(() => gate.resolve());
  return { reached: reached.promise, release: () => gate.resolve() };
}

async function within<T>(work: Promise<T>, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), BARRIER_WAIT_MS); });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function track<T>(work: Promise<T>) {
  const state = { settled: false };
  void work.then(() => { state.settled = true; }, () => { state.settled = true; });
  return state;
}

function fakeClient(): WebSocket {
  const socket: Partial<WebSocket> = {
    readyState: 1,
    OPEN: 1,
    bufferedAmount: 0,
    terminate: () => undefined,
    send: ((data: unknown, complete?: () => void) => {
      pushed.push(JSON.parse(String(data)) as (typeof pushed)[number]);
      complete?.();
    }) as WebSocket["send"],
  };
  return socket as WebSocket;
}

function authenticated(path: string, threadId?: string) {
  const query = new URLSearchParams({ path, use: "file", ...(threadId ? { threadId } : {}) });
  return fetch(`${origin}/workspace-images/workspace-1?${query}`, { headers: { Authorization: `Bearer ${AUTH}` } });
}

beforeEach(async () => {
  pushed = [];
  // Canonical so the paths the service hands to the filesystem match the held directory on Windows short names.
  temp = NodeFS.realpathSync.native(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-file-barrier-")));
  rootA = NodePath.join(temp, "thread-a");
  rootB = NodePath.join(temp, "thread-b");
  for (const root of [rootA, rootB]) NodeFS.mkdirSync(NodePath.join(root, "src"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(rootA, "a.txt"), "alpha");
  NodeFS.writeFileSync(NodePath.join(rootA, "a.png"), PNG);
  NodeFS.writeFileSync(NodePath.join(rootB, "b.txt"), "bravo");
  NodeFS.writeFileSync(NodePath.join(rootB, "b.png"), Buffer.concat([PNG, PNG]));
  const threads = new Map([["thread-a", rootA], ["thread-b", rootB]]);
  service = new FileService(
    { findById: () => ({ path: temp }) } as never,
    { findById: (id: string) => threads.has(id) ? { id, workspace_id: "workspace-1", mode: "worktree", worktree_path: threads.get(id) } : null } as never,
    { resolveWorkingDir: GitWorktreeService.prototype.resolveWorkingDir } as never,
    { exec: async () => { throw new Error("not a repository"); } } as never,
    { platform: process.platform } as never,
  );
  transport = createWsServer({
    authToken: AUTH,
    fileService: service,
    agentWorkload: { count: () => 0 },
    terminalService: { disconnectClient: () => undefined },
    resolveBrowserAutomationHostAuthorization: () => null,
    shutdown: () => undefined,
  } as never);
  server = transport.httpServer;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing HTTP port");
  origin = `http://127.0.0.1:${address.port}`;
  addClient(fakeClient());
});

afterEach(async () => {
  // A failed assertion must not leave a held request open for the server to wait on.
  for (const release of releases.splice(0)) release();
  vi.restoreAllMocks();
  _resetForTest();
  await new Promise<void>((resolve) => transport.wss.close(() => resolve()));
  await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
  NodeFS.rmSync(temp, { recursive: true, force: true });
});

/** Everything an unrelated Thread does while another Thread's file work is stuck on the disk. */
async function otherThreadStaysResponsive(): Promise<void> {
  await expect(within(routeFileRpc("file.read", { workspaceId: "workspace-1", relativePath: "b.txt", threadId: "thread-b" }, { fileService: service }), "unrelated read stalled"))
    .resolves.toMatchObject({ kind: "text", path: "b.txt", content: "bravo" });
  await expect(within(routeFileRpc("file.list", { workspaceId: "workspace-1", threadId: "thread-b" }, { fileService: service }), "unrelated listing stalled"))
    .resolves.toEqual({ paths: expect.arrayContaining(["b.txt", "b.png"]), truncated: false });
  const image = await within(authenticated("b.png", "thread-b"), "unrelated image request stalled");
  expect(image.status).toBe(200);
  expect(Buffer.from(await image.arrayBuffer())).toEqual(Buffer.concat([PNG, PNG]));

  await within(routeFileRpc("file.refresh", { workspaceId: "workspace-1", threadId: "thread-b" }, { fileService: service }), "unrelated refresh stalled");
  NodeFS.writeFileSync(NodePath.join(rootB, "src", "created.ts"), "new");
  await within(routeFileRpc("file.refresh", { workspaceId: "workspace-1", threadId: "thread-b" }, { fileService: service }), "unrelated push stalled");
  expect(pushed).toEqual([{ type: "push", channel: "files.changed", data: { workspaceId: "workspace-1", threadId: "thread-b", changedPaths: ["src/created.ts"], wholeWorkspace: false } }]);
}

describe("workspace file work does not hold the server while a disk call is pending", () => {
  it("drains an admitted image read before shutdown completes", async () => {
    const barrier = holdIo("open", rootA);
    const held = authenticated("a.png", "thread-a");
    await within(barrier.reached, "the image route never reached the I/O barrier");

    const drained = transport.stopAdmissionAndDrain();
    const drainState = track(drained);
    const refused = await within(authenticated("b.png", "thread-b"), "shutdown refusal stalled");
    expect(refused.status).toBe(503);
    expect(drainState.settled).toBe(false);

    barrier.release();
    const response = await held;
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(PNG);
    await drained;
  });

  it.each<HeldApi>(["realpath", "stat", "open"])("a file.read held at %s leaves another Thread's requests and push running", async (api) => {
    const barrier = holdIo(api, rootA);
    const held = routeFileRpc("file.read", { workspaceId: "workspace-1", relativePath: "a.txt", threadId: "thread-a" }, { fileService: service });
    const heldState = track(held);
    await within(barrier.reached, `file.read never reached the I/O barrier at ${api}; its filesystem work is not awaited`);

    await otherThreadStaysResponsive();
    expect(heldState.settled).toBe(false);

    barrier.release();
    await expect(held).resolves.toEqual({ kind: "text", path: "a.txt", size: 5, encoding: "utf-8", content: "alpha" });
  });

  it.each<HeldApi>(["realpath", "stat", "open"])("an image request held at %s leaves another Thread's requests and push running", async (api) => {
    const barrier = holdIo(api, rootA);
    const held = authenticated("a.png", "thread-a");
    const heldState = track(held);
    await within(barrier.reached, `the image route never reached the I/O barrier at ${api}; its filesystem work is not awaited`);

    await otherThreadStaysResponsive();
    expect(heldState.settled).toBe(false);

    barrier.release();
    const response = await held;
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(PNG);
  });

  it("a non-Git listing held at readdir leaves another Thread's requests and push running", async () => {
    const barrier = holdIo("readdir", rootA);
    const held = routeFileRpc("file.list", { workspaceId: "workspace-1", threadId: "thread-a" }, { fileService: service });
    const heldState = track(held);
    await within(barrier.reached, "file.list never reached the I/O barrier at readdir; its directory walk is not awaited");

    await otherThreadStaysResponsive();
    expect(heldState.settled).toBe(false);

    barrier.release();
    const listing = await held;
    expect(listing).toEqual({ paths: expect.arrayContaining(["a.txt", "a.png"]), truncated: false });
  });
});
