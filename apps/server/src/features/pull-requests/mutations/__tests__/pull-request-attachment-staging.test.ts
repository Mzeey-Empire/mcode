import * as NodeFSPromises from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  PULL_REQUEST_ATTACHMENT_CHUNK_BYTES,
  PULL_REQUEST_ATTACHMENT_IMAGE_MAX_BYTES,
  PULL_REQUEST_ATTACHMENT_VIDEO_FREE_MAX_BYTES,
  PULL_REQUEST_ATTACHMENT_VIDEO_PAID_MAX_BYTES,
  pullRequestAttachmentChunkCount,
  type PullRequestAttachmentPlan,
  type PullRequestStageAttachmentRequest,
} from "@mcode/contracts/pull-request-attachments";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Effect, Layer, ManagedRuntime } from "effect";
import { makeBoundaryRunner } from "@mcode/shared/effect";
import { PullRequestAttachmentStaging, safeFileName } from "../pull-request-attachment-staging.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return { ...original, rm: vi.fn(original.rm) };
});

const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MP4_HEAD = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from("ftypisom")]);
const UPLOAD_ID = "11111111-1111-4111-8111-111111111111";

function fileOf(head: Buffer, sizeBytes: number): Buffer {
  return Buffer.concat([head, Buffer.alloc(Math.max(0, sizeBytes - head.byteLength), 7)]);
}

describe("PullRequestAttachmentStaging", () => {
  let root: string;
  let plan: PullRequestAttachmentPlan;
  let planFor: ReturnType<typeof vi.fn>;
  let clock: number;
  let staging: PullRequestAttachmentStaging;

  beforeEach(async () => {
    root = await NodeFSPromises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "mcode-staging-test-"));
    plan = "free";
    clock = 1_000;
    planFor = vi.fn(async () => plan);
    staging = new PullRequestAttachmentStaging({ root, planFor, now: () => clock });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await NodeFSPromises.rm(root, { recursive: true, force: true });
  });

  it("releases an unfinished upload while its owning runtime is disposing", async () => {
    const runtime = ManagedRuntime.make(Layer.effectDiscard(Effect.acquireRelease(
      Effect.sync(() => staging),
      (owned) => Effect.promise(() => owned.dispose()),
    )));
    staging = new PullRequestAttachmentStaging({ root, planFor, runner: makeBoundaryRunner(runtime) });
    expect(await staging.accept({
      uploadId: UPLOAD_ID, owner: "acme", fileName: "a.png",
      sizeBytes: PULL_REQUEST_ATTACHMENT_CHUNK_BYTES + 1, index: 0, count: 2,
    }, fileOf(PNG_HEAD, PULL_REQUEST_ATTACHMENT_CHUNK_BYTES))).toEqual({ ok: true, attachment: null });

    await runtime.dispose();

    expect(await NodeFSPromises.readdir(root)).toEqual([]);
    expect(staging.resolve([UPLOAD_ID])).toBeNull();
  });

  it("admits exactly 64 of 80 simultaneous uploads", async () => {
    const results = await Promise.all(Array.from({ length: 80 }, (_, i) => upload("image.png", PNG_HEAD, { uploadId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}` })));
    expect(results.filter(([result]) => result?.ok)).toHaveLength(64);
    expect((await NodeFSPromises.readdir(root)).length).toBe(64);
  });

  it("reclaims 64 expired uploads before admitting another upload", async () => {
    await Promise.all(Array.from({ length: 64 }, (_, i) => upload("image.png", PNG_HEAD, { uploadId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}` })));
    clock += 2 * 60 * 60_000 + 1;
    expect(await upload("new.png", PNG_HEAD)).toMatchObject([{ ok: true, attachment: { sizeBytes: 8 } }]);
    expect(await NodeFSPromises.readdir(root)).toEqual([UPLOAD_ID]);
  });

  it("admits new uploads while an expired upload's folder cannot be deleted yet", async () => {
    await upload("old.png", PNG_HEAD);
    clock += 2 * 60 * 60_000 + 1;
    vi.mocked(NodeFSPromises.rm).mockRejectedValueOnce(new Error("EBUSY"));
    const freshId = "33333333-3333-4333-8333-333333333333";
    expect(await upload("new.png", PNG_HEAD, { uploadId: freshId })).toMatchObject([{ ok: true }]);
    expect(await upload("again.png", PNG_HEAD, { uploadId: "44444444-4444-4444-8444-444444444444" })).toMatchObject([{ ok: true }]);
    expect((await NodeFSPromises.readdir(root)).sort()).toEqual([freshId, "44444444-4444-4444-8444-444444444444"]);
  });

  it("appends exactly one of two concurrent duplicate non-first frames", async () => {
    const sizeBytes = PULL_REQUEST_ATTACHMENT_CHUNK_BYTES + 10;
    const request = { uploadId: UPLOAD_ID, owner: "acme", fileName: "image.png", sizeBytes, count: 2 };
    await staging.accept({ ...request, index: 0 }, fileOf(PNG_HEAD, PULL_REQUEST_ATTACHMENT_CHUNK_BYTES));
    const appendFile = NodeFSPromises.appendFile;
    const sizes: number[] = [];
    vi.spyOn(NodeFSPromises, "appendFile").mockImplementation(async (...args) => {
      await appendFile(...args);
      sizes.push((await NodeFSPromises.stat(NodePath.join(root, UPLOAD_ID, "image.png"))).size);
    });
    const results = await Promise.all([
      staging.accept({ ...request, index: 1 }, Buffer.alloc(10)),
      staging.accept({ ...request, index: 1 }, Buffer.alloc(10)),
    ]);
    expect(results.map((result) => result.ok)).toEqual([true, false]);
    expect(sizes).toEqual([sizeBytes]);
    expect(await NodeFSPromises.readdir(root)).toEqual([]);
  });

  it("refuses a duplicate first frame without changing the declared file size", async () => {
    const results = await Promise.all([upload("image.png", PNG_HEAD), upload("image.png", PNG_HEAD)]);
    expect(results.map(([result]) => result?.ok)).toEqual([true, false]);
    const file = staging.resolve([UPLOAD_ID])?.[0];
    expect(await NodeFSPromises.readFile(file!.path)).toEqual(PNG_HEAD);
  });

  it("waits for the shared purge and preserves another process's fresh folder", async () => {
    clock = Date.now();
    const stale = NodePath.join(root, "stale");
    const fresh = NodePath.join(root, "fresh");
    await NodeFSPromises.mkdir(stale);
    await NodeFSPromises.mkdir(fresh);
    await NodeFSPromises.writeFile(NodePath.join(fresh, "live.png"), PNG_HEAD);
    const old = new Date(clock - 3 * 60 * 60_000);
    await NodeFSPromises.utimes(stale, old, old);
    const remove = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    let resume = () => {};
    let entered = () => {};
    const purging = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    vi.mocked(NodeFSPromises.rm).mockImplementation(async (path, options) => {
      if (path === stale) { entered(); await gate; }
      return remove.rm(path, options);
    });
    const first = upload("one.png", PNG_HEAD);
    await purging;
    const second = upload("two.png", PNG_HEAD, { uploadId: "22222222-2222-4222-8222-222222222222" });
    resume();
    expect((await Promise.all([first, second])).map(([result]) => result?.ok)).toEqual([true, true]);
    expect((await NodeFSPromises.readdir(root)).sort()).toEqual([UPLOAD_ID, "22222222-2222-4222-8222-222222222222", "fresh"].sort());
    expect(await NodeFSPromises.readFile(NodePath.join(fresh, "live.png"))).toEqual(PNG_HEAD);
    expect(staging.resolve([UPLOAD_ID, "22222222-2222-4222-8222-222222222222"])?.length).toBe(2);
  });

  it("retries a failed startup cleanup on the next upload instead of refusing every upload", async () => {
    clock = Date.now();
    const stale = NodePath.join(root, "stale");
    await NodeFSPromises.mkdir(stale);
    const old = new Date(clock - 3 * 60 * 60_000);
    await NodeFSPromises.utimes(stale, old, old);
    vi.mocked(NodeFSPromises.rm).mockRejectedValueOnce(new Error("EBUSY"));
    const [refused] = await upload("one.png", PNG_HEAD);
    expect(refused?.ok).toBe(false);
    const [accepted] = await upload("two.png", PNG_HEAD, { uploadId: "22222222-2222-4222-8222-222222222222" });
    expect(accepted?.ok).toBe(true);
    expect(await NodeFSPromises.readdir(root)).toEqual(["22222222-2222-4222-8222-222222222222"]);
  });

  /** Upload a whole file as the client does, one frame per chunk, returning each frame's answer. */
  async function upload(
    fileName: string,
    bytes: Buffer,
    overrides: Partial<PullRequestStageAttachmentRequest> = {},
  ) {
    const count = pullRequestAttachmentChunkCount(bytes.byteLength);
    const answers = [];
    for (let index = 0; index < count; index += 1) {
      const frame = bytes.subarray(
        index * PULL_REQUEST_ATTACHMENT_CHUNK_BYTES,
        (index + 1) * PULL_REQUEST_ATTACHMENT_CHUNK_BYTES,
      );
      answers.push(await staging.accept(
        { uploadId: UPLOAD_ID, owner: "acme", fileName, sizeBytes: bytes.byteLength, index, count, ...overrides },
        frame,
      ));
    }
    return answers;
  }

  it("stages an image under the server root and resolves it by id", async () => {
    const [answer] = await upload("screenshot.png", fileOf(PNG_HEAD, 2_048));

    expect(answer).toEqual({
      ok: true,
      attachment: { id: UPLOAD_ID, name: "screenshot.png", kind: "image", sizeBytes: 2_048 },
    });
    const [file] = staging.resolve([UPLOAD_ID])!;
    expect(file!.path).toBe(NodePath.join(root, UPLOAD_ID, "screenshot.png"));
    expect((await NodeFSPromises.readFile(file!.path)).byteLength).toBe(2_048);
  });

  it("joins a multi-frame video and answers null until the last frame", async () => {
    plan = "paid";
    const size = PULL_REQUEST_ATTACHMENT_CHUNK_BYTES * 2 + 100;

    const answers = await upload("demo.mp4", fileOf(MP4_HEAD, size));

    expect(answers.map((answer) => answer.ok && answer.attachment !== null)).toEqual([false, false, true]);
    expect((await NodeFSPromises.stat(staging.resolve([UPLOAD_ID])![0]!.path)).size).toBe(size);
  });

  it("refuses a file that is not an image or video, including audio", async () => {
    for (const fileName of ["song.mp3", "notes.txt", "archive.zip", "noextension"]) {
      const [answer] = await upload(fileName, Buffer.from("data"));
      expect(answer).toMatchObject({ ok: false, error: { code: "invalid_input", message: expect.stringContaining("Only images") } });
    }
    // A refused type never reaches the disk, so the root is not even created.
    expect(await NodeFSPromises.readdir(root).catch(() => [])).toEqual([]);
  });

  it("refuses an image over 10 MB before reading any byte of it", async () => {
    const [answer] = await staging.accept(
      { uploadId: UPLOAD_ID, owner: "acme", fileName: "big.gif", sizeBytes: PULL_REQUEST_ATTACHMENT_IMAGE_MAX_BYTES + 1, index: 0, count: 2 },
      Buffer.alloc(10),
    ).then((result) => [result]);

    expect(answer).toMatchObject({ ok: false, error: { message: "big.gif is over the 10 MB limit for images and GIFs." } });
    expect(staging.resolve([UPLOAD_ID])).toBeNull();
  });

  it.each([
    ["free", PULL_REQUEST_ATTACHMENT_VIDEO_FREE_MAX_BYTES, "demo.mp4 is over the 10 MB video limit on Free plans (paid plans allow 100 MB)."],
    ["paid", PULL_REQUEST_ATTACHMENT_VIDEO_PAID_MAX_BYTES, "demo.mp4 is over the 100 MB video limit."],
  ] as const)("holds a video to the %s plan limit named in the refusal", async (tier, limit, message) => {
    plan = tier;

    const overLimit = await staging.accept(
      { uploadId: UPLOAD_ID, owner: "acme", fileName: "demo.mp4", sizeBytes: limit + 1, index: 0, count: pullRequestAttachmentChunkCount(limit + 1) },
      Buffer.alloc(10),
    );

    expect(overLimit).toMatchObject({ ok: false, error: { message } });
    expect(planFor).toHaveBeenCalledWith("acme", expect.any(AbortSignal));
  });

  it("does not read a plan for an image", async () => {
    await upload("a.png", fileOf(PNG_HEAD, 64));
    expect(planFor).not.toHaveBeenCalled();
  });

  it("refuses a file whose bytes do not match its extension and removes it", async () => {
    const [answer] = await upload("fake.png", Buffer.from("this is plain text, not a PNG"));

    expect(answer).toMatchObject({ ok: false, error: { message: "fake.png is not a valid .png file." } });
    expect(staging.resolve([UPLOAD_ID])).toBeNull();
    expect(await NodeFSPromises.readdir(root)).toEqual([]);
  });

  it("accepts an SVG by content and refuses a mislabeled one", async () => {
    const [good] = await upload("logo.svg", Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>'));
    expect(good).toMatchObject({ ok: true });
    const [bad] = await upload("evil.svg", Buffer.from("<html></html>"), { uploadId: "22222222-2222-4222-8222-222222222222" });
    expect(bad).toMatchObject({ ok: false });
  });

  it.each([
    ["a parent-directory name", "../../outside.png", "outside.png"],
    ["a Windows path", "C:\\Users\\victim\\secret.png", "secret.png"],
    ["a name with the gh alt-text separator", "a#b.png", "a_b.png"],
    ["a Windows device name", "CON.png", "_CON.png"],
    ["only an extension", ".png", "attachment.png"],
    ["control characters", "a\nb\u0000c.png", "a_b_c.png"],
  ])("never lets %s leave the staging directory", async (_label, clientName, storedName) => {
    expect(safeFileName(clientName, "png")).toBe(storedName);

    const [answer] = await upload(clientName, fileOf(PNG_HEAD, 64));

    expect(answer).toMatchObject({ ok: true, attachment: { name: storedName } });
    const stagedPath = staging.resolve([UPLOAD_ID])![0]!.path;
    expect(NodePath.dirname(stagedPath)).toBe(NodePath.join(root, UPLOAD_ID));
    expect(await NodeFSPromises.readdir(root)).toEqual([UPLOAD_ID]);
  });

  it("refuses frames that arrive out of order, overrun the declared size, or reopen an upload", async () => {
    const size = PULL_REQUEST_ATTACHMENT_CHUNK_BYTES + 10;
    const request = { uploadId: UPLOAD_ID, owner: "acme", fileName: "a.mp4", sizeBytes: size, count: 2 };
    plan = "paid";

    expect(await staging.accept({ ...request, index: 1 }, Buffer.alloc(10)))
      .toMatchObject({ ok: false, error: { message: expect.stringContaining("no longer open") } });
    expect(await staging.accept({ ...request, index: 0 }, fileOf(MP4_HEAD, PULL_REQUEST_ATTACHMENT_CHUNK_BYTES))).toMatchObject({ ok: true, attachment: null });
    expect(await staging.accept({ ...request, index: 0 }, Buffer.alloc(10)))
      .toMatchObject({ ok: false, error: { message: expect.stringContaining("already exists") } });
  });

  it("discards an upload that overruns its declared size", async () => {
    plan = "paid";
    const request = { uploadId: UPLOAD_ID, owner: "acme", fileName: "a.mp4", sizeBytes: 64, index: 0, count: 1 };

    expect(await staging.accept(request, fileOf(MP4_HEAD, 65))).toMatchObject({ ok: false, error: { message: expect.stringContaining("larger than it declared") } });
    expect(await NodeFSPromises.readdir(root)).toEqual([]);
  });

  it("refuses a count that does not match the size", async () => {
    const answer = await staging.accept(
      { uploadId: UPLOAD_ID, owner: "acme", fileName: "a.png", sizeBytes: 64, index: 0, count: 3 },
      fileOf(PNG_HEAD, 64),
    );
    expect(answer).toMatchObject({ ok: false });
  });

  it("does not resolve an unfinished, unknown, or released upload", async () => {
    plan = "paid";
    await staging.accept(
      { uploadId: UPLOAD_ID, owner: "acme", fileName: "a.mp4", sizeBytes: PULL_REQUEST_ATTACHMENT_CHUNK_BYTES + 1, index: 0, count: 2 },
      fileOf(MP4_HEAD, PULL_REQUEST_ATTACHMENT_CHUNK_BYTES),
    );
    expect(staging.resolve([UPLOAD_ID])).toBeNull();
    expect(staging.resolve(["33333333-3333-4333-8333-333333333333"])).toBeNull();

    const other = "44444444-4444-4444-8444-444444444444";
    await upload("b.png", fileOf(PNG_HEAD, 64), { uploadId: other });
    expect(staging.resolve([other])).not.toBeNull();
    await staging.release([other]);
    expect(staging.resolve([other])).toBeNull();
    expect(await NodeFSPromises.readdir(root)).not.toContain(other);
  });

  it("expires a staged file after two hours and sweeps it when the next upload starts", async () => {
    await upload("a.png", fileOf(PNG_HEAD, 64));
    clock += 2 * 60 * 60_000 + 1;
    expect(staging.resolve([UPLOAD_ID])).toBeNull();

    await upload("b.png", fileOf(PNG_HEAD, 64), { uploadId: "55555555-5555-4555-8555-555555555555" });

    expect(await NodeFSPromises.readdir(root)).toEqual(["55555555-5555-4555-8555-555555555555"]);
  });

  it("removes stale uploads a previous server process left behind", async () => {
    await NodeFSPromises.mkdir(NodePath.join(root, "old-upload"), { recursive: true });
    await NodeFSPromises.writeFile(NodePath.join(root, "old-upload", "x.png"), "x");
    clock = Date.now();
    const old = new Date(clock - 3 * 60 * 60_000);
    await NodeFSPromises.utimes(NodePath.join(root, "old-upload"), old, old);

    await upload("a.png", fileOf(PNG_HEAD, 64));

    expect(await NodeFSPromises.readdir(root)).toEqual([UPLOAD_ID]);
  });
});
