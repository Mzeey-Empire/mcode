import {
  PULL_REQUEST_ATTACHMENT_ACCEPTED_TYPES_MESSAGE,
  PULL_REQUEST_ATTACHMENT_CHUNK_BYTES,
  PULL_REQUEST_ATTACHMENT_MAX_FILES,
  pullRequestAttachmentChunkCount,
  pullRequestAttachmentKind,
  pullRequestAttachmentLimitBytes,
  pullRequestAttachmentLimitMessage,
} from "@mcode/contracts/pull-request-attachments";
import type { PullRequestAttachmentTransport } from "@/transport/pull-request-mutations";

/**
 * Refuse a chosen file before any byte leaves the machine, or return null when it may be staged. The Free
 * plan's smaller video limit depends on the repository owner, so the server enforces it; this check holds
 * only the limits that apply to every plan.
 */
export function checkPullRequestCommentFile(file: File, chosenCount: number): string | null {
  const kind = pullRequestAttachmentKind(file.name);
  if (!kind) return PULL_REQUEST_ATTACHMENT_ACCEPTED_TYPES_MESSAGE;
  if (chosenCount >= PULL_REQUEST_ATTACHMENT_MAX_FILES) {
    return `A comment carries at most ${PULL_REQUEST_ATTACHMENT_MAX_FILES} files.`;
  }
  if (file.size === 0) return `${file.name} is empty.`;
  if (file.size > pullRequestAttachmentLimitBytes(kind, "paid")) {
    return pullRequestAttachmentLimitMessage(file.name, kind, "paid");
  }
  return null;
}

/** Outcome of sending one file to the server: its staged id, or the sentence to show the user. */
export type PullRequestCommentFileUpload = { ok: true; id: string } | { ok: false; message: string };

/** Send a file to the server in frames small enough for the socket, and return the id the comment names. */
export async function uploadPullRequestCommentFile(
  transport: PullRequestAttachmentTransport,
  file: File,
  owner: string,
): Promise<PullRequestCommentFileUpload> {
  const uploadId = crypto.randomUUID();
  const count = pullRequestAttachmentChunkCount(file.size);
  for (let index = 0; index < count; index += 1) {
    const start = index * PULL_REQUEST_ATTACHMENT_CHUNK_BYTES;
    const frame = file.slice(start, start + PULL_REQUEST_ATTACHMENT_CHUNK_BYTES);
    let answer;
    try {
      answer = await transport.stage(
        { uploadId, owner, fileName: file.name, sizeBytes: file.size, index, count },
        await frame.arrayBuffer(),
      );
    } catch {
      return { ok: false, message: `${file.name} could not be uploaded. Check the connection and try again.` };
    }
    if (!answer.ok) return { ok: false, message: answer.error.message };
    if (index === count - 1) {
      return answer.attachment
        ? { ok: true, id: answer.attachment.id }
        : { ok: false, message: `${file.name} could not be uploaded. Try again.` };
    }
  }
  return { ok: false, message: `${file.name} could not be uploaded. Try again.` };
}
