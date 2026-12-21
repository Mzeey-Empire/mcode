import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCursorAcpPromptBlocks } from "../cursor-acp-prompt.js";

describe("buildCursorAcpPromptBlocks", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await NodeFSPromises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cursor-acp-prompt-"));
  });

  afterEach(async () => {
    await NodeFSPromises.rm(directory, { recursive: true, force: true });
  });

  it("embeds complete image bytes in order and reports unreadable images before the prompt", async () => {
    const image = NodePath.join(directory, "image.png");
    await NodeFSPromises.writeFile(image, Buffer.from([0, 1, 2, 255]));
    const blocks = await buildCursorAcpPromptBlocks("Do work.", [
      { id: "image", name: "image.png", mimeType: "image/png", sizeBytes: 4, sourcePath: image },
      { id: "missing", name: "bad\n.png", mimeType: "image/png", sizeBytes: 1, sourcePath: NodePath.join(directory, "missing") },
    ], "Project rules.");
    expect(blocks).toEqual([
      { type: "image", mimeType: "image/png", data: "AAEC/w==" },
      { type: "text", text: "[Attached image unreadable: bad.png]\n\n<user-instructions>\nProject rules.\n</user-instructions>\n\nDo work." },
    ]);
  });
});
