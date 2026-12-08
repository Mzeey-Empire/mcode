import {
  PULL_REQUEST_ATTACHMENT_ACCEPTED_TYPES_MESSAGE,
  PULL_REQUEST_ATTACHMENT_CHUNK_BYTES,
  PULL_REQUEST_ATTACHMENT_MAX_FILES,
  type PullRequestStageAttachmentRequest,
} from "@mcode/contracts/pull-request-attachments";
import { describe, expect, it, vi } from "vitest";
import type { PullRequestAttachmentTransport } from "@/transport/pull-request-mutations";
import { checkPullRequestCommentFile, uploadPullRequestCommentFile } from "../pull-request-comment-files";

const MEBIBYTE = 1_024 * 1_024;
const STAGED_ID = "11111111-1111-4111-8111-111111111111";

/** A file that reports a size without holding that many bytes, so limit checks stay cheap. */
function fileOfSize(name: string, sizeBytes: number): File {
  const file = new File([new Uint8Array(1)], name);
  Object.defineProperty(file, "size", { value: sizeBytes });
  return file;
}

function stagedAnswer(sizeBytes: number) {
  return { ok: true, attachment: { id: STAGED_ID, name: "clip.mp4", kind: "video", sizeBytes } } as const;
}

describe("checkPullRequestCommentFile", () => {
  it("accepts images and video within their limits", () => {
    expect(checkPullRequestCommentFile(fileOfSize("shot.png", 2 * MEBIBYTE), 0)).toBeNull();
    expect(checkPullRequestCommentFile(fileOfSize("loop.GIF", 10 * MEBIBYTE), 0)).toBeNull();
    expect(checkPullRequestCommentFile(fileOfSize("demo.mp4", 100 * MEBIBYTE), 0)).toBeNull();
  });

  it("refuses audio and unknown types with the accepted-types message", () => {
    expect(checkPullRequestCommentFile(fileOfSize("note.mp3", 1_000), 0)).toBe(
      PULL_REQUEST_ATTACHMENT_ACCEPTED_TYPES_MESSAGE,
    );
    expect(checkPullRequestCommentFile(fileOfSize("archive.zip", 1_000), 0)).toBe(
      PULL_REQUEST_ATTACHMENT_ACCEPTED_TYPES_MESSAGE,
    );
    expect(checkPullRequestCommentFile(fileOfSize("no-extension", 1_000), 0)).toBe(
      PULL_REQUEST_ATTACHMENT_ACCEPTED_TYPES_MESSAGE,
    );
  });

  it("names the file and the limit when an image is over 10 MB", () => {
    const message = checkPullRequestCommentFile(fileOfSize("big.png", 10 * MEBIBYTE + 1), 0);

    expect(message).toContain("big.png");
    expect(message).toContain("10 MB");
  });

  it("refuses a video over the paid-plan limit and leaves the Free-plan check to the server", () => {
    expect(checkPullRequestCommentFile(fileOfSize("long.mov", 100 * MEBIBYTE + 1), 0)).toContain("100 MB");
    expect(checkPullRequestCommentFile(fileOfSize("mid.mov", 50 * MEBIBYTE), 0)).toBeNull();
  });

  it("refuses an empty file", () => {
    expect(checkPullRequestCommentFile(fileOfSize("empty.png", 0), 0)).toContain("empty");
  });

  it("refuses an eleventh file", () => {
    const file = fileOfSize("one-more.png", 1_000);

    expect(checkPullRequestCommentFile(file, PULL_REQUEST_ATTACHMENT_MAX_FILES - 1)).toBeNull();
    expect(checkPullRequestCommentFile(file, PULL_REQUEST_ATTACHMENT_MAX_FILES)).toContain(
      `${PULL_REQUEST_ATTACHMENT_MAX_FILES} files`,
    );
  });
});

describe("uploadPullRequestCommentFile", () => {
  it("sends a small file in one frame and returns the staged id", async () => {
    const stage = vi.fn().mockResolvedValue(stagedAnswer(3));
    const transport: PullRequestAttachmentTransport = { stage };

    const result = await uploadPullRequestCommentFile(transport, new File(["abc"], "shot.png"), "Mzeey-Empire");

    expect(result).toEqual({ ok: true, id: STAGED_ID });
    expect(stage).toHaveBeenCalledOnce();
    const [header, bytes] = stage.mock.calls[0] as [PullRequestStageAttachmentRequest, ArrayBuffer];
    expect(header).toMatchObject({ owner: "Mzeey-Empire", fileName: "shot.png", sizeBytes: 3, index: 0, count: 1 });
    expect(new TextDecoder().decode(bytes)).toBe("abc");
  });

  it("splits a large file into frames that share one upload id and add up to the whole file", async () => {
    const size = PULL_REQUEST_ATTACHMENT_CHUNK_BYTES * 2 + 5;
    const file = new File([new Uint8Array(size)], "clip.mp4");
    const frames: Array<{ header: PullRequestStageAttachmentRequest; byteLength: number }> = [];
    const transport: PullRequestAttachmentTransport = {
      stage: vi.fn().mockImplementation(async (header: PullRequestStageAttachmentRequest, bytes: ArrayBuffer) => {
        frames.push({ header, byteLength: bytes.byteLength });
        return header.index === header.count - 1 ? stagedAnswer(size) : { ok: true, attachment: null };
      }),
    };

    const result = await uploadPullRequestCommentFile(transport, file, "Mzeey-Empire");

    expect(result).toEqual({ ok: true, id: STAGED_ID });
    expect(frames.map((frame) => frame.header.index)).toEqual([0, 1, 2]);
    expect(new Set(frames.map((frame) => frame.header.uploadId)).size).toBe(1);
    expect(frames.every((frame) => frame.header.count === 3)).toBe(true);
    expect(frames.map((frame) => frame.byteLength)).toEqual([
      PULL_REQUEST_ATTACHMENT_CHUNK_BYTES,
      PULL_REQUEST_ATTACHMENT_CHUNK_BYTES,
      5,
    ]);
  });

  it("stops at the first refused frame and shows the server's reason", async () => {
    const stage = vi.fn().mockResolvedValue({
      ok: false,
      error: { code: "invalid_input", message: "clip.mp4 is over the 10 MB video limit on Free plans." },
    });
    const file = new File([new Uint8Array(PULL_REQUEST_ATTACHMENT_CHUNK_BYTES * 2)], "clip.mp4");

    const result = await uploadPullRequestCommentFile({ stage }, file, "Mzeey-Empire");

    expect(result).toEqual({ ok: false, message: "clip.mp4 is over the 10 MB video limit on Free plans." });
    expect(stage).toHaveBeenCalledOnce();
  });

  it("reports a dropped connection as a failed upload instead of throwing", async () => {
    const stage = vi.fn().mockRejectedValue(new Error("socket closed"));

    const result = await uploadPullRequestCommentFile({ stage }, new File(["abc"], "shot.png"), "Mzeey-Empire");

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.message).toContain("shot.png");
  });

  it("fails when the last frame comes back without a staged file", async () => {
    const stage = vi.fn().mockResolvedValue({ ok: true, attachment: null });

    const result = await uploadPullRequestCommentFile({ stage }, new File(["abc"], "shot.png"), "Mzeey-Empire");

    expect(result.ok).toBe(false);
  });
});
