import * as NodeFS from "node:fs";
import * as NodeFSPromises from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeEvents from "node:events";
import { Effect, ManagedRuntime } from "effect";
import { makeBoundaryRunner } from "@mcode/shared/effect";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ app: {}, clipboard: {}, ipcMain: {}, protocol: {} }));

import { DesktopAttachments, makeDesktopAttachmentsLayer, type AttachmentsFeatureDependencies } from "../index.js";
import type { AttachmentProtocolRequest } from "../protocol/handler.js";
import { createTempAttachmentStore } from "../staging/temp-store.js";

const roots: string[] = [];
const runtimes: { dispose(): Promise<void> }[] = [];

async function createRoot() {
  const root = await NodeFSPromises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "mcode-attachment-scope-"));
  roots.push(root);
  return root;
}

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function createSubject(root: string, overrides: Partial<AttachmentsFeatureDependencies> = {}) {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  let protocolHandler: ((request: AttachmentProtocolRequest) => Response | Promise<Response>) | undefined;
  const removed = deferred();
  const runtime = ManagedRuntime.make(makeDesktopAttachmentsLayer({
    getTempDirectory: () => root,
    attachmentsDirectory: NodePath.join(root, "durable"),
    clipboard: { readImage: () => ({ isEmpty: () => true, toJPEG: () => new Uint8Array() }) },
    ipc: {
      handle: (channel, handler) => { handlers.set(channel, handler); },
      removeHandler: (channel) => { handlers.delete(channel); },
    },
    protocol: {
      handle: (_scheme, handler) => { protocolHandler = handler; },
      unhandle: () => { protocolHandler = undefined; removed.resolve(); },
    },
    ...overrides,
  }));
  runtimes.push(runtime);
  const runner = makeBoundaryRunner(runtime);
  await runner.run(Effect.flatMap(DesktopAttachments, (attachments) => attachments.register(runner)));
  return {
    runtime, handlers, removed: removed.promise,
    request: (url: string) => {
      if (!protocolHandler) throw new Error("Protocol is not registered");
      return protocolHandler({ url });
    },
    save: (bytes: Uint8Array) => {
      const handler = handlers.get("save-clipboard-file");
      if (!handler) throw new Error("Save handler is not registered");
      return handler({}, bytes, "text/plain", "note.txt");
    },
  };
}

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
  await Promise.all(roots.splice(0).map((root) => NodeFSPromises.rm(root, { recursive: true, force: true })));
});

describe("attachment scope ownership", () => {
  it("removes each instance's files across two stores without deleting shared-root files", async () => {
    const root = await createRoot();
    const first = await createSubject(root);
    const second = await createSubject(root);
    await first.save(Uint8Array.from([1, 2]));
    await first.save(Uint8Array.from([3, 4]));
    await second.save(Uint8Array.from([5, 6]));
    await second.save(Uint8Array.from([7, 8]));
    const directory = NodePath.join(root, "mcode-attachments");
    await NodeFSPromises.writeFile(NodePath.join(directory, "unrelated.txt"), "keep");

    await first.runtime.dispose();
    const survivors = await NodeFSPromises.readdir(directory);
    expect(survivors).toHaveLength(3);
    const bytes = await Promise.all(survivors.filter((name) => name !== "unrelated.txt").map((name) => NodeFSPromises.readFile(NodePath.join(directory, name))));
    expect(bytes).toEqual(expect.arrayContaining([Buffer.from([5, 6]), Buffer.from([7, 8])]));
    await second.runtime.dispose();
    expect(await NodeFSPromises.readdir(directory)).toEqual(["unrelated.txt"]);
    expect(await NodeFSPromises.readFile(NodePath.join(directory, "unrelated.txt"), "utf8")).toBe("keep");
  });

  it("drains a write accepted before runtime disposal and refuses later IPC admission", async () => {
    const root = await createRoot();
    const started = deferred();
    const release = deferred();
    let completed = false;
    const subject = await createSubject(root, { writeFile: async (handle, bytes) => {
      started.resolve();
      await release.promise;
      await handle.writeFile(bytes);
      completed = true;
    } });
    const retainedHandler = subject.handlers.get("save-clipboard-file");
    if (!retainedHandler) throw new Error("Missing save handler");
    const saving = Promise.allSettled([subject.save(Uint8Array.from([9, 10]))]);
    await started.promise;
    const disposing = subject.runtime.dispose();
    await subject.removed;
    try {
      expect(completed).toBe(false);
      await expect(retainedHandler({}, Uint8Array.from([11]), "text/plain", "late.txt")).rejects.toThrow();
    } finally {
      release.resolve();
      await disposing;
      await saving;
    }
    expect(completed).toBe(true);
    expect(await NodeFSPromises.readdir(NodePath.join(root, "mcode-attachments"))).toEqual([]);
  });

  it("refuses staging once store disposal starts and tolerates already consumed files", async () => {
    const root = await createRoot();
    const store = createTempAttachmentStore({ getTempDirectory: () => root });
    const staged = await store.stage(Uint8Array.from([1]), "text/plain");
    await NodeFSPromises.unlink(staged.sourcePath);
    const disposal = store.dispose();
    await expect(store.stage(Uint8Array.from([2]), "text/plain")).rejects.toThrow();
    await disposal;
    await store.dispose();
    expect(await NodeFSPromises.readdir(NodePath.join(root, "mcode-attachments"))).toEqual([]);
  });

  it("closes an open protocol response body and releases its native file handle", async () => {
    const root = await createRoot();
    const directory = NodePath.join(root, "durable", "abc-def");
    await NodeFSPromises.mkdir(directory, { recursive: true });
    const file = NodePath.join(directory, "abc.txt");
    await NodeFSPromises.writeFile(file, Buffer.alloc(1024 * 1024, 7));
    let stream: NodeFS.ReadStream | undefined;
    const subject = await createSubject(root, { createReadStream: (path) => {
      stream = NodeFS.createReadStream(path, { highWaterMark: 1 });
      return stream;
    } });
    const response = await subject.request("mcode-attachment://abc-def/abc.txt");
    expect(response.status).toBe(200);
    if (!response.body || !stream) throw new Error("Missing response stream");
    if (stream.pending) await NodeEvents.once(stream, "open");
    const reader = response.body.getReader();
    const closed = reader.closed.then(() => "ended", () => "closed");
    expect(await reader.read()).toEqual({ done: false, value: Uint8Array.from([7]) });
    expect(stream.closed).toBe(false);
    await subject.runtime.dispose();
    expect(await closed).toBe("closed");
    expect(stream.closed).toBe(true);
    expect(stream.fd).toBeNull();
    expect((await NodeFSPromises.stat(file)).size).toBe(1024 * 1024);
  });

  it("removes all IPC handlers and the protocol registration on disposal", async () => {
    const subject = await createSubject(await createRoot());
    expect([...subject.handlers.keys()].sort()).toEqual(["read-clipboard-image", "read-staged-draft-image", "save-clipboard-file"]);
    await subject.runtime.dispose();
    expect([...subject.handlers.keys()]).toEqual([]);
    expect(() => subject.request("mcode-attachment://abc/abc.txt")).toThrow();
  });

  it("preserves rejected IPC errors and malformed/missing protocol responses through the runner", async () => {
    const subject = await createSubject(await createRoot());
    const save = subject.handlers.get("save-clipboard-file");
    if (!save) throw new Error("Missing save handler");
    await expect(save({}, "untrusted", "text/plain", "note.txt")).rejects.toThrow();
    expect((await subject.request("invalid")).status).toBe(400);
    expect((await subject.request("mcode-attachment://abc/abc.txt")).status).toBe(404);
  });
});
