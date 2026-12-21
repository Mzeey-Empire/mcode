/**
 * @internal
 * Builds ACP {@link ContentBlock} arrays for Cursor from composer text, optional
 * attachments, and user-scope instructions (same sources as {@link buildCursorPrompt}).
 */

import * as NodeFSPromises from "node:fs/promises";
import type { AttachmentMeta } from "@mcode/contracts/models/attachment";
import { isVirtualBrowserContextAttachment } from "@mcode/contracts/models/attachment";
import type { ContentBlock } from "@agentclientprotocol/sdk";
import {
  buildCursorPrompt,
  readCursorUserInstructions,
} from "./cursor-prompt.js";

/**
 * Assembles prompt blocks for `session/prompt`, embedding images when readable
 * from disk; non-image attachments stay as inline text notes without raw paths.
 *
 * @param message - User-visible message for this turn (may include branch replay text).
 * @param attachments - Persisted attachment metadata with `sourcePath` for images.
 * @param userInstructions - Precomposed instructions string (layered AGENTS files, skill index).
 * When omitted, falls back to {@link readCursorUserInstructions} (~/.cursor/AGENTS.md only).
 */
export async function buildCursorAcpPromptBlocks(
  message: string,
  attachments?: AttachmentMeta[],
  userInstructions?: string,
): Promise<ContentBlock[]> {
  const instructions = userInstructions ?? await readCursorUserInstructions();
  const blocks: ContentBlock[] = [];
  const unreadableNotes: string[] = [];

  const nonImageAttachments =
    attachments?.filter(
      (att) =>
        !att.mimeType.startsWith("image/") && !isVirtualBrowserContextAttachment(att.mimeType),
    ) ?? [];

  const imageAttachments = (attachments ?? []).filter(
    (att) => att.mimeType.startsWith("image/") && !isVirtualBrowserContextAttachment(att.mimeType),
  );
  for (const att of imageAttachments) {
    try {
      const buf = await NodeFSPromises.readFile(att.sourcePath);
      blocks.push({
        type: "image",
        mimeType: att.mimeType,
        data: buf.toString("base64"),
      });
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error)) throw error;
      unreadableNotes.push(
        `[Attached image unreadable: ${att.name.replace(/[\x00-\x1f\x7f]/g, "")}]`,
      );
    }
  }

  const textBody = buildCursorPrompt(message, nonImageAttachments, instructions);
  blocks.push({
    type: "text",
    text:
      unreadableNotes.length > 0
        ? `${unreadableNotes.join("\n\n")}\n\n${textBody}`
        : textBody,
  });
  return blocks;
}
