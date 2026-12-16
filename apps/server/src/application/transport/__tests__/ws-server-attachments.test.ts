import "reflect-metadata";
import * as NodeHTTP from "node:http";
import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import { WebSocket } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWsServer } from "../ws-server.js";
import { broadcast, subscribeClientToThread } from "../push.js";
import { AttachmentService } from "../../../features/attachments/storage/attachment-service.js";

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:fs/promises")>(),
}));

let directory: string;
let server: ReturnType<typeof createWsServer>;
let attachments: AttachmentService;
const clients: WebSocket[] = [];
const threadId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const otherThreadId = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const attachmentId = "cccccccc-cccc-cccc-cccc-cccccccccccc";

function origin(httpServer: NodeHTTP.Server): string {
  const address = httpServer.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP listener");
  return `http://127.0.0.1:${address.port}`;
}

beforeEach(async () => {
  directory = await NodeFSPromises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "mcode-attachment-http-"));
  vi.stubEnv("MCODE_DATA_DIR", directory);
  attachments = new AttachmentService();
  server = createWsServer({
    authToken: "test-token",
    shutdown: () => {},
    attachmentService: attachments,
    threadRepo: { findById: (id: string) => id === otherThreadId ? { deleted_at: null } : null },
    workspaceRepo: { findById: () => null },
    terminalService: { disconnectClient: () => {} },
    resolveBrowserAutomationHostAuthorization: () => null,
  } as never);
  await new Promise<void>((resolve) => server.httpServer.listen(0, "127.0.0.1", resolve));
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const client of clients.splice(0)) client.terminate();
  for (const socket of server.wss.clients) socket.terminate();
  await server.stopAdmissionAndDrain();
  await new Promise<void>((resolve) => server.wss.close(() => resolve()));
  server.httpServer.closeAllConnections();
  await new Promise<void>((resolve) => server.httpServer.close(() => resolve()));
  vi.unstubAllEnvs();
  await NodeFSPromises.rm(directory, { recursive: true, force: true });
});

function attachmentRequest(token = "test-token") {
  return fetch(`${origin(server.httpServer)}/attachments/${threadId}/${attachmentId}.png`, {
    headers: { Authorization: `Bearer ${token}` },
  });
}

async function drainOutcome(): Promise<"drained" | "hung"> {
  return Promise.race([
    server.stopAdmissionAndDrain().then(() => "drained" as const),
    new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 2_000)),
  ]);
}

async function writeStoredAttachment(content: string | Buffer): Promise<string> {
  const target = NodePath.join(directory, "attachments", threadId, `${attachmentId}.png`);
  await NodeFSPromises.mkdir(NodePath.dirname(target), { recursive: true });
  await NodeFSPromises.writeFile(target, content);
  return target;
}

describe("attachment HTTP and concurrent storage", () => {
  it("keeps missing-file, authentication and MIME responses at the HTTP boundary", async () => {
    const missing = await attachmentRequest();
    expect([missing.status, await missing.text()]).toEqual([404, "Not found"]);
    const denied = await attachmentRequest("wrong-token");
    expect([denied.status, await denied.text()]).toEqual([401, "Unauthorized"]);
    const sourcePath = NodePath.join(directory, "capture.png");
    await NodeFSPromises.writeFile(sourcePath, "complete image");
    await attachments.persist(threadId, [{ id: attachmentId, name: "capture.png", mimeType: "image/png", sizeBytes: 999, sourcePath }]);
    const found = await attachmentRequest();
    expect([found.status, found.headers.get("content-type"), await found.text()]).toEqual([200, "image/png", "complete image"]);
    expect(found.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(found.headers.get("content-security-policy")).toBe("default-src 'none'");
  });

  it("lets shutdown drain finish when the client disconnects during the existence check", async () => {
    const target = await writeStoredAttachment("complete image");
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const access = NodeFSPromises.access;
    vi.spyOn(NodeFSPromises, "access").mockImplementation(async (path, mode) => {
      if (path === target) {
        entered.resolve();
        await release.promise;
      }
      await access(path, mode);
    });
    const serverSideClose = Promise.withResolvers<void>();
    server.httpServer.once("connection", (socket) => socket.once("close", () => serverSideClose.resolve()));
    const request = NodeHTTP.get(`${origin(server.httpServer)}/attachments/${threadId}/${attachmentId}.png`, {
      headers: { Authorization: "Bearer test-token" },
    });
    request.on("error", () => {});
    await entered.promise;
    request.destroy();
    await serverSideClose.promise;
    release.resolve();

    expect(await drainOutcome()).toBe("drained");
  });

  it("does not hold shutdown drain for a client that stops reading a large attachment", async () => {
    await writeStoredAttachment(Buffer.alloc(48 * 1024 * 1024, 1));
    const response = await new Promise<NodeHTTP.IncomingMessage>((resolve, reject) => {
      NodeHTTP.get(`${origin(server.httpServer)}/attachments/${threadId}/${attachmentId}.png`, {
        headers: { Authorization: "Bearer test-token" },
      }, resolve).on("error", reject);
    });
    response.pause();
    try {
      expect(response.statusCode).toBe(200);
      expect(await drainOutcome()).toBe("drained");
      expect(response.complete).toBe(false);
    } finally {
      response.destroy();
    }
  });

  it("publishes complete bytes while another Thread's RPC and scoped push finish behind an external copy barrier", async () => {
    const waiting = Promise.withResolvers<NodeHTTP.ServerResponse>();
    const barrier = NodeHTTP.createServer((_request, response) => waiting.resolve(response));
    await new Promise<void>((resolve) => barrier.listen(0, "127.0.0.1", resolve));
    const sourcePath = NodePath.join(directory, "capture.png");
    const otherSource = NodePath.join(directory, "other.png");
    await NodeFSPromises.writeFile(sourcePath, "complete image");
    await NodeFSPromises.writeFile(otherSource, "other image");
    const copyFile = NodeFSPromises.copyFile;
    vi.spyOn(NodeFSPromises, "copyFile").mockImplementation(async (from, to, mode) => {
      if (from === sourcePath) {
        await NodeFSPromises.writeFile(to, "partial");
        const response = await fetch(origin(barrier));
        await response.text();
      }
      await copyFile(from, to, mode);
    });
    let completed = false;
    const pending = attachments.persist(threadId, [{ id: attachmentId, name: "capture.png", mimeType: "image/png", sizeBytes: 999, sourcePath }])
      .then((result) => { completed = true; return result; });
    const held = await waiting.promise;
    try {
      const client = new WebSocket(`${origin(server.httpServer).replace("http:", "ws:")}/?token=test-token`);
      clients.push(client);
      await new Promise<void>((resolve, reject) => { client.once("open", resolve); client.once("error", reject); });
      const rpc = new Promise<unknown>((resolve) => client.once("message", (bytes) => resolve(JSON.parse(bytes.toString()))));
      client.send(JSON.stringify({ id: "other-request", method: "attachments.stageDraft", params: {
        threadId: otherThreadId,
        attachment: { id: "other", name: "other.png", mimeType: "image/png", sizeBytes: 999, sourcePath: otherSource },
      } }));
      const reply = await rpc;
      expect(reply).toMatchObject({ id: "other-request", result: { name: "other.png", mimeType: "image/png", sizeBytes: 11 } });
      const scopedPush = new Promise<unknown>((resolve) => client.once("message", (bytes) => resolve(JSON.parse(bytes.toString()))));
      for (const socket of server.wss.clients) subscribeClientToThread(socket, otherThreadId);
      const data = { threadId: otherThreadId, executionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", mode: "durable" };
      expect(broadcast("turn.savingStatus", data)).toEqual(data);
      expect(await scopedPush).toEqual({ type: "push", channel: "turn.savingStatus", data });
      const unpublished = await attachmentRequest();
      expect([unpublished.status, await unpublished.text()]).toEqual([404, "Not found"]);
      expect(completed).toBe(false);
    } finally {
      held.end("release");
      await pending.finally(async () => {
        barrier.closeAllConnections();
        await new Promise<void>((resolve) => barrier.close(() => resolve()));
      });
    }
    const published = await attachmentRequest();
    expect([published.status, await published.text()]).toEqual([200, "complete image"]);
  });
});
