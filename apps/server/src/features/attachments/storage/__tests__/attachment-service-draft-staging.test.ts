import * as NodeFS from "node:fs";
import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AttachmentService } from "../attachment-service.js";
import { Clock, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { runWithLayer } from "../../../../../../../packages/shared/src/effect/testing.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const filesystem = await importOriginal<typeof NodeFSPromises>();
  return { ...filesystem, copyFile: vi.fn(filesystem.copyFile) };
});

const day = 24 * 60 * 60 * 1000;
let directory: string;
let service: AttachmentService;
const threadId = "draft-test";

beforeEach(() => {
  vi.mocked(NodeFSPromises.copyFile).mockImplementation(NodeFS.promises.copyFile);
  directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-draft-test-"));
  vi.stubEnv("MCODE_DATA_DIR", directory);
  service = new AttachmentService();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  NodeFS.rmSync(directory, { recursive: true, force: true });
});

function source(name = "capture.png") {
  const sourcePath = NodePath.join(directory, name);
  NodeFS.writeFileSync(sourcePath, Buffer.from([137, 80, 78, 71]));
  return { id: "source", name, mimeType: "image/png", sizeBytes: 999, sourcePath };
}
function stagedPath(id: string) {
  return NodePath.join(directory, "attachments", threadId, "draft", `${id}.png`);
}

describe("durable draft images", () => {
  it("removes partial persistence and rejects with the original filesystem error", async () => {
    const first = source("first.png");
    const second = { ...source("second.png"), id: "second" };
    const failure = Object.assign(new Error("storage full"), { code: "ENOSPC" });
    const copied = Promise.withResolvers<void>();
    vi.mocked(NodeFSPromises.copyFile).mockImplementation(async (from, to, mode) => {
      if (from === second.sourcePath) {
        await copied.promise;
        throw failure;
      }
      await NodeFS.promises.copyFile(from, to, mode);
      copied.resolve();
    });

    await expect(service.persist(threadId, [first, second])).rejects.toBe(failure);
    expect(NodeFS.readdirSync(NodePath.join(directory, "attachments", threadId))).toEqual([]);
    expect(NodeFS.readFileSync(first.sourcePath)).toEqual(Buffer.from([137, 80, 78, 71]));
  });

  it("interrupts a staging write without leaving a staged file or lease", async () => {
    const attachment = source();
    const started = Promise.withResolvers<void>();
    const finishWrite = Promise.withResolvers<void>();
    let destination = "";
    vi.mocked(NodeFSPromises.copyFile).mockImplementation(async (from, to, mode) => {
      await NodeFS.promises.copyFile(from, to, mode);
      destination = String(to);
      started.resolve();
      await finishWrite.promise;
    });

    const elapsed = await runWithLayer(Effect.gen(function* () {
      const before = yield* Clock.currentTimeMillis;
      const staging = yield* Effect.forkChild(service.stageDraftEffect(threadId, attachment));
      yield* Effect.promise(() => started.promise);
      const interruption = yield* Effect.forkChild(Fiber.interrupt(staging), { startImmediately: true });
      const writer = yield* Effect.forkChild(Effect.sleep("1 second").pipe(Effect.andThen(Effect.sync(() => finishWrite.resolve()))));
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(writer);
      yield* Fiber.join(interruption);
      return (yield* Clock.currentTimeMillis) - before;
    }), TestClock.layer());

    expect(elapsed).toBe(1000);
    expect(NodeFS.readdirSync(NodePath.join(directory, "attachments", threadId, "draft"))).toEqual([]);
    // A file with the interrupted staging id must remain eligible for the expiry sweep.
    NodeFS.copyFileSync(attachment.sourcePath, destination);
    const expired = new Date(Date.now() - 31 * day);
    NodeFS.utimesSync(destination, expired, expired);
    expect(service.removeExpiredDraftImages()).toBe(1);
    expect(NodeFS.existsSync(destination)).toBe(false);
  });

  it("retains prior content and removes only request-owned files when a later copy fails", async () => {
    const prior = { ...source("prior.png"), id: "prior" };
    const first = await service.persist(threadId, [prior]);
    NodeFS.writeFileSync(prior.sourcePath, "replacement");
    const fresh = { ...source("fresh.png"), id: "fresh" };
    const broken = { ...source("broken.png"), id: "broken" };
    const copyFile = NodeFS.promises.copyFile;
    vi.mocked(NodeFSPromises.copyFile).mockImplementation(async (from, to, mode) => {
      if (from === broken.sourcePath) {
        await NodeFSPromises.writeFile(to, "partial");
        throw Object.assign(new Error("Copy device failed"), { code: "EIO" });
      }
      await copyFile(from, to, mode);
    });

    await expect(service.persist(threadId, [prior, fresh, broken])).rejects.toMatchObject({ code: "EIO" });
    expect(NodeFS.readFileSync(first.persisted[0]!.sourcePath)).toEqual(Buffer.from([137, 80, 78, 71]));
    expect(NodeFS.readdirSync(NodePath.join(directory, "attachments", threadId))).toEqual(["prior.png"]);
    expect(NodeFS.readFileSync(fresh.sourcePath)).toEqual(Buffer.from([137, 80, 78, 71]));
  });

  it("keeps published copies when a temporary source cannot be removed after publication", async () => {
    const temp = NodePath.join(directory, "temp", "attachments");
    NodeFS.mkdirSync(temp, { recursive: true });
    const firstBytes = Buffer.from("first image");
    const secondBytes = Buffer.from("second image");
    const first = { ...source("first.png"), id: "first", sourcePath: NodePath.join(temp, "first.png") };
    const second = { ...source("second.png"), id: "second", sourcePath: NodePath.join(temp, "second.png") };
    NodeFS.writeFileSync(first.sourcePath, firstBytes);
    NodeFS.writeFileSync(second.sourcePath, secondBytes);
    const unlink = NodeFSPromises.unlink;
    vi.spyOn(NodeFSPromises, "unlink").mockImplementation(async (path) => {
      if (path === second.sourcePath) throw Object.assign(new Error("File is in use"), { code: "EBUSY" });
      await unlink(path);
    });

    const result = await service.persist(threadId, [first, second]);

    expect(result.persisted.map((attachment) => NodeFS.readFileSync(attachment.sourcePath))).toEqual([firstBytes, secondBytes]);
    expect(NodeFS.existsSync(first.sourcePath)).toBe(false);
    expect(NodeFS.readFileSync(second.sourcePath)).toEqual(secondBytes);
  });

  it("rejects unleased and foreign drafts without consuming their files or metadata", async () => {
    const staged = await service.stageDraft(threadId, source());
    await expect(service.persistDraftImages(threadId, [staged.stagingId])).rejects.toThrow("must be leased");
    const release = service.leaseDraftImages("other-thread", [staged.stagingId]);
    try {
      await expect(service.persistDraftImages("other-thread", [staged.stagingId])).rejects.toMatchObject({ stagingId: staged.stagingId });
      expect(NodeFS.readFileSync(stagedPath(staged.stagingId))).toEqual(Buffer.from([137, 80, 78, 71]));
      expect(JSON.parse(NodeFS.readFileSync(stagedPath(staged.stagingId).replace(/\.png$/, ".json"), "utf8")))
        .toEqual({ stagingId: staged.stagingId, name: "capture.png", mimeType: "image/png", sizeBytes: 4 });
    } finally {
      release();
    }
  });

  it("survives source deletion and service restart; send and reference discard keep the staged file", async () => {
    const attachment = source();
    const staged = await service.stageDraft(threadId, attachment);
    expect(staged).toEqual({ stagingId: expect.stringMatching(/^[0-9a-f-]{36}$/), name: "capture.png", mimeType: "image/png", sizeBytes: 4 });
    expect(NodeFS.existsSync(attachment.sourcePath)).toBe(true);
    NodeFS.unlinkSync(attachment.sourcePath);
    service = new AttachmentService();
    const release = service.leaseDraftImages(threadId, [staged.stagingId]);
    const result = await service.persistDraftImages(threadId, [staged.stagingId]);
    release();
    await service.removeStoredAttachments(threadId, result.stored);
    expect(NodeFS.readFileSync(stagedPath(staged.stagingId))).toEqual(Buffer.from([137, 80, 78, 71]));
    expect(service.removeExpiredDraftImages(() => Date.now() + 29 * day)).toBe(0);
    expect(service.removeExpiredDraftImages(() => Date.now() + 31 * day)).toBe(1);
    expect(NodeFS.existsSync(stagedPath(staged.stagingId))).toBe(false);
  });

  it("removes only a source under a known Mcode temp folder", async () => {
    const temp = NodePath.join(directory, "temp", "attachments");
    NodeFS.mkdirSync(temp, { recursive: true });
    const attachment = source();
    const sourcePath = NodePath.join(temp, "capture.png");
    NodeFS.renameSync(attachment.sourcePath, sourcePath);
    const staged = await service.stageDraft(threadId, { ...attachment, sourcePath });
    expect(NodeFS.existsSync(sourcePath)).toBe(false);
    expect(NodeFS.readFileSync(stagedPath(staged.stagingId))).toEqual(Buffer.from([137, 80, 78, 71]));
  });

  it("keeps newer files and overlapping leases while sweeping expired images", async () => {
    const old = await service.stageDraft(threadId, source("old.png"));
    const leased = await service.stageDraft(threadId, source("leased.png"));
    const recent = await service.stageDraft(threadId, source("recent.png"));
    const now = Date.now();
    for (const id of [old.stagingId, leased.stagingId]) NodeFS.utimesSync(stagedPath(id), new Date(now - 31 * day), new Date(now - 31 * day));
    const first = service.leaseDraftImages(threadId, [leased.stagingId]);
    const second = service.leaseDraftImages(threadId, [leased.stagingId]);
    first();
    first();
    expect(service.removeExpiredDraftImages(() => now)).toBe(1);
    expect(NodeFS.existsSync(stagedPath(old.stagingId))).toBe(false);
    expect(NodeFS.existsSync(stagedPath(leased.stagingId))).toBe(true);
    expect(NodeFS.existsSync(stagedPath(recent.stagingId))).toBe(true);
    second();
    expect(NodeFS.existsSync(stagedPath(leased.stagingId))).toBe(true);
    expect(service.removeExpiredDraftImages(() => now)).toBe(1);
  });

  it("keeps an admitted message's snapshot when a later send of the same image fails on another", async () => {
    const staged = await service.stageDraft(threadId, source());
    const missing = await service.stageDraft(threadId, source("missing.png"));
    const admitted = service.leaseDraftImages(threadId, [staged.stagingId]);
    const first = await service.persistDraftImages(threadId, [staged.stagingId]);
    admitted();
    NodeFS.unlinkSync(stagedPath(missing.stagingId));
    const release = service.leaseDraftImages(threadId, [staged.stagingId, missing.stagingId]);
    await expect(service.persistDraftImages(threadId, [staged.stagingId, missing.stagingId])).rejects.toThrow();
    release();
    const messageFile = NodePath.join(directory, "attachments", threadId, `${first.stored[0]!.id}.png`);
    expect(NodeFS.existsSync(messageFile)).toBe(true);
  });

  it("ages a staged file from staging time, not from its source file", async () => {
    const attachment = source("old-capture.png");
    const sourceTime = new Date(Date.now() - 40 * day);
    NodeFS.utimesSync(attachment.sourcePath, sourceTime, sourceTime);
    const staged = await service.stageDraft(threadId, attachment);
    expect(service.removeExpiredDraftImages()).toBe(0);
    expect(NodeFS.existsSync(stagedPath(staged.stagingId))).toBe(true);
  });

  it("thread deletion removes draft storage", async () => {
    await service.stageDraft(threadId, source());
    service.removeForThread(threadId);
    expect(NodeFS.existsSync(NodePath.join(directory, "attachments", threadId))).toBe(false);
  });

  it("rejects traversal, unsupported MIME and oversized images", async () => {
    const attachment = source();
    await expect(service.stageDraft("../escape", attachment)).rejects.toThrow();
    await expect(service.stageDraft(threadId, { ...attachment, mimeType: "text/plain" })).rejects.toThrow();
    NodeFS.truncateSync(attachment.sourcePath, 50 * 1024 * 1024);
    await expect(service.stageDraft(threadId, attachment)).rejects.toThrow();
    expect(NodeFS.existsSync(NodePath.join(directory, "attachments"))).toBe(false);
  });
});
