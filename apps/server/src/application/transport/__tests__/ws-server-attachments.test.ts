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
