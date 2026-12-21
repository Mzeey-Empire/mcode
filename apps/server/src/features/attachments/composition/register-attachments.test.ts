import { afterEach, describe, expect, it, vi } from "vitest";
import * as NodeFSPromises from "node:fs/promises";
import { createAttachmentServices } from "./register-attachments.js";
import { projectRootTestFixture } from "../../projects/composition/project-root-test-support.js";

vi.mock("node:fs/promises", { spy: true });

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("attachment construction", () => {
  it("keeps server consumers on the explicitly built draft-lease owner", async () => {
    const { root, construction } = await projectRootTestFixture();
    expect(construction.workspace.mock.calls[0]?.[0].attachments).toBe(root.attachments);
    expect(construction.cleanup.mock.calls[0]?.[0].attachments).toBe(root.attachments);
  });

  it("builds a usable service without metadata or acquiring storage", async () => {
    vi.stubGlobal("Reflect", Object.create(Reflect, {
      getMetadata: { value: () => { throw new Error("Metadata unavailable"); } },
      getOwnMetadata: { value: () => { throw new Error("Metadata unavailable"); } },
    }));
    const attachments = createAttachmentServices();

    expect(NodeFSPromises.mkdir).not.toHaveBeenCalled();
    await expect(attachments.persist("thread-without-attachments", []))
      .resolves.toEqual({ stored: [], persisted: [] });
    await expect(attachments.stageDraft("../unsafe", {
      id: "image", name: "image.png", mimeType: "image/png", sizeBytes: 4, sourcePath: "unused.png",
    })).rejects.toThrow(Error);
    expect(NodeFSPromises.mkdir).not.toHaveBeenCalled();
  });
});
