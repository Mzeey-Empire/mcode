import { z } from "zod";
import { lazySchema } from "./utils/lazySchema.js";

const MEBIBYTE = 1_024 * 1_024;

/** Image types `gh pr comment --attach` uploads, by lowercase file extension. */
export const PULL_REQUEST_ATTACHMENT_IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "gif", "svg"] as const;

/** Video types `gh pr comment --attach` uploads, by lowercase file extension. Audio has no supported path. */
export const PULL_REQUEST_ATTACHMENT_VIDEO_EXTENSIONS = ["mp4", "mov", "webm"] as const;

/** Most files one comment carries. GitHub CLI allows 50; the capsule stays readable at ten. */
export const PULL_REQUEST_ATTACHMENT_MAX_FILES = 10;

/** Largest image or GIF GitHub accepts. */
export const PULL_REQUEST_ATTACHMENT_IMAGE_MAX_BYTES = 10 * MEBIBYTE;

/** Largest video GitHub accepts for a repository owned by an account on a Free plan. */
export const PULL_REQUEST_ATTACHMENT_VIDEO_FREE_MAX_BYTES = 10 * MEBIBYTE;

/** Largest video GitHub accepts for a repository owned by an account on a paid plan. */
export const PULL_REQUEST_ATTACHMENT_VIDEO_PAID_MAX_BYTES = 100 * MEBIBYTE;

/**
 * Bytes per upload frame. The socket refuses frames above 45 MiB, so a 100 MB video is sent as several
 * frames the server appends to one staged file.
 */
export const PULL_REQUEST_ATTACHMENT_CHUNK_BYTES = 8 * MEBIBYTE;

const MAX_CHUNK_COUNT = Math.ceil(PULL_REQUEST_ATTACHMENT_VIDEO_PAID_MAX_BYTES / PULL_REQUEST_ATTACHMENT_CHUNK_BYTES);

/** What an attachment renders as in the comment. */
export type PullRequestAttachmentKind = "image" | "video";

/** The plan tier of the account that owns the repository, which sets the video limit. */
export type PullRequestAttachmentPlan = "free" | "paid";

/** Words for the picker's accepted types, shown when a file is refused. */
export const PULL_REQUEST_ATTACHMENT_ACCEPTED_TYPES_MESSAGE =
  "Only images (PNG, JPG, GIF, SVG) and video (MP4, MOV, WEBM) can be attached.";

/** Extension of a file name in lowercase, or an empty string when it has none. */
function fileExtension(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  return dot < 0 ? "" : fileName.slice(dot + 1).toLowerCase();
}

/** Classify a file by its extension, or return null for a type GitHub cannot attach from the comment box. */
export function pullRequestAttachmentKind(fileName: string): PullRequestAttachmentKind | null {
  const extension = fileExtension(fileName);
  if ((PULL_REQUEST_ATTACHMENT_IMAGE_EXTENSIONS as readonly string[]).includes(extension)) return "image";
  if ((PULL_REQUEST_ATTACHMENT_VIDEO_EXTENSIONS as readonly string[]).includes(extension)) return "video";
  return null;
}

/** File picker `accept` value covering exactly the supported types, so audio is not offered. */
export const PULL_REQUEST_ATTACHMENT_PICKER_ACCEPT = [
  ...PULL_REQUEST_ATTACHMENT_IMAGE_EXTENSIONS,
  ...PULL_REQUEST_ATTACHMENT_VIDEO_EXTENSIONS,
].map((extension) => `.${extension}`).join(",");

/** Byte limit for one attachment, given its kind and the owner's plan. */
export function pullRequestAttachmentLimitBytes(
  kind: PullRequestAttachmentKind,
  plan: PullRequestAttachmentPlan,
): number {
  if (kind === "image") return PULL_REQUEST_ATTACHMENT_IMAGE_MAX_BYTES;
  return plan === "paid"
    ? PULL_REQUEST_ATTACHMENT_VIDEO_PAID_MAX_BYTES
    : PULL_REQUEST_ATTACHMENT_VIDEO_FREE_MAX_BYTES;
}

/** The sentence a refused file shows: which file, which limit, and where the video limit comes from. */
export function pullRequestAttachmentLimitMessage(
  fileName: string,
  kind: PullRequestAttachmentKind,
  plan: PullRequestAttachmentPlan,
): string {
  const limit = pullRequestAttachmentLimitBytes(kind, plan) / MEBIBYTE;
  if (kind === "image") return `${fileName} is over the ${limit} MB limit for images and GIFs.`;
  return plan === "paid"
    ? `${fileName} is over the ${limit} MB video limit.`
    : `${fileName} is over the ${limit} MB video limit on Free plans (paid plans allow ${PULL_REQUEST_ATTACHMENT_VIDEO_PAID_MAX_BYTES / MEBIBYTE} MB).`;
}

/** Number of upload frames a file of this size needs. */
export function pullRequestAttachmentChunkCount(sizeBytes: number): number {
  return Math.max(1, Math.ceil(sizeBytes / PULL_REQUEST_ATTACHMENT_CHUNK_BYTES));
}

/** Header sent before each binary frame of a staged attachment upload. */
export const PullRequestStageAttachmentRequestSchema = lazySchema(() =>
  z.object({
    /** Client-chosen id that names the staged file in later frames and in the comment request. */
    uploadId: z.string().uuid(),
    /** Account that owns the pull request's repository; its plan sets the video limit. */
    owner: z.string().min(1).max(100),
    /** Name the user picked. Only its extension is trusted; the server stores a sanitised copy. */
    fileName: z.string().min(1).max(255),
    sizeBytes: z.number().int().positive().max(PULL_REQUEST_ATTACHMENT_VIDEO_PAID_MAX_BYTES),
    index: z.number().int().nonnegative().max(MAX_CHUNK_COUNT),
    count: z.number().int().positive().max(MAX_CHUNK_COUNT),
  }),
);

/** Header sent before each binary frame of a staged attachment upload. */
export type PullRequestStageAttachmentRequest = z.infer<
  ReturnType<typeof PullRequestStageAttachmentRequestSchema>
>;

/** A file the server holds ready for the next comment. */
export const PullRequestStagedAttachmentSchema = lazySchema(() =>
  z.object({
    id: z.string().uuid(),
    name: z.string().min(1).max(255),
    kind: z.enum(["image", "video"]),
    sizeBytes: z.number().int().positive(),
  }),
);

/** A file the server holds ready for the next comment. */
export type PullRequestStagedAttachment = z.infer<ReturnType<typeof PullRequestStagedAttachmentSchema>>;

/** Answer to one upload frame: the staged file after the last frame, null while more are expected. */
export const PullRequestStageAttachmentResultSchema = lazySchema(() =>
  z.union([
    z.object({ ok: z.literal(true), attachment: PullRequestStagedAttachmentSchema().nullable() }),
    z.object({
      ok: z.literal(false),
      error: z.object({
        code: z.enum(["invalid_input", "remote_unavailable"]),
        message: z.string().min(1).max(512),
      }),
    }),
  ]),
);

/** Answer to one upload frame: the staged file after the last frame, null while more are expected. */
export type PullRequestStageAttachmentResult = z.infer<
  ReturnType<typeof PullRequestStageAttachmentResultSchema>
>;

/** One staged file a comment request attaches, named by the id the upload returned. */
export const PullRequestCommentAttachmentSchema = lazySchema(() => z.object({ id: z.string().uuid() }));

/** One staged file a comment request attaches, named by the id the upload returned. */
export type PullRequestCommentAttachment = z.infer<ReturnType<typeof PullRequestCommentAttachmentSchema>>;
