import type { PullRequestFile, PullRequestReviewThread } from "@mcode/contracts/pull-requests";
import { parsePatchFiles } from "@pierre/diffs";
import { CodeView } from "@pierre/diffs/react";
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  buildPullRequestCodeItem,
  buildPullRequestFilePatch,
  type PullRequestCodeAnnotation,
  type PullRequestCodeFileInput,
} from "../pull-request-code-items";

// jsdom has neither observer the library's virtualizer constructs. Reporting every item as visible is enough
// here: the test is about which annotation slots the library draws, not about scrolling.
class MockIntersectionObserver {
  constructor(private readonly callback: IntersectionObserverCallback) {}
  observe(target: Element) {
    this.callback([{ target, isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
  }
  unobserve() {}
  disconnect() {}
}
class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
beforeAll(() => {
  vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);
  vi.stubGlobal("ResizeObserver", MockResizeObserver);
});
afterEach(cleanup);

function fileOf(changeType: PullRequestFile["changeType"]): PullRequestFile {
  return {
    locator: "locator_a",
    path: "src/a.ts",
    previousPath: changeType === "renamed" ? "src/old.ts" : null,
    changeType,
    additions: 0,
    deletions: 0,
    changes: 0,
    blobOid: "a".repeat(40),
    patchStatus: "available",
  };
}

function waitingInput(file: PullRequestFile): PullRequestCodeFileInput {
  return { file, expanded: true, patchState: "loading", patchResult: null, threads: [], drafts: [] };
}

/**
 * Draws the item with the real library and returns the annotations it left without a slot. React always puts an
 * annotation's content in the light DOM, but the library only gives it a `<slot>` to show through when it draws
 * that annotation's row, so a content node with no matching slot is invisible to the reader.
 */
async function annotationsWithoutSlot(item: ReturnType<typeof buildPullRequestCodeItem>): Promise<string[]> {
  const view = render(
    <div style={{ height: 600, width: 800 }}>
      <CodeView<PullRequestCodeAnnotation, undefined>
        disableWorkerPool
        items={[item]}
        options={{ theme: "github-light", diffStyle: "unified" }}
        renderAnnotation={(annotation) => <p>{annotation.metadata?.notice?.message}</p>}
      />
    </div>,
  );
  const library = () => view.container.querySelector("diffs-container");
  // The library draws on a later frame, so wait for its first slot before reading which ones it made.
  await waitFor(() => expect(library()?.shadowRoot?.querySelector("slot") ?? null).not.toBeNull());
  const slots = new Set([...(library()?.shadowRoot?.querySelectorAll("slot") ?? [])].map((slot) => slot.name));
  const contents = [...(library()?.querySelectorAll("[slot]") ?? [])].map((node) => node.getAttribute("slot") ?? "");
  expect(contents.length).toBeGreaterThan(0);
  return contents.filter((name) => !slots.has(name));
}

describe("a file's own note drawn by the real library", () => {
  it.each(["added", "deleted", "modified", "renamed"] as const)(
    "shows the note of a %s file whose patch has not arrived",
    async (changeType) => {
      const item = buildPullRequestCodeItem(waitingInput(fileOf(changeType)), null);

      expect(await annotationsWithoutSlot(item)).toEqual([]);
    },
  );
});

describe("a deleted file's conversations drawn by the real library", () => {
  it("shows an outdated thread that has no line left", async () => {
    const file = fileOf("deleted");
    const patch = "@@ -1,2 +0,0 @@\n-const a = 1;\n-export {};";
    const fileDiff = parsePatchFiles(buildPullRequestFilePatch(file, patch)).flatMap((entry) => entry.files)[0] ?? null;
    const outdated: PullRequestReviewThread = {
      kind: "review_thread",
      providerNodeId: "thread-1",
      path: file.path,
      line: null,
      startLine: null,
      side: "left",
      startSide: null,
      originalLine: 1,
      originalStartLine: null,
      subjectType: "line",
      commitOid: "c".repeat(40),
      headOid: "c".repeat(40),
      isResolved: false,
      isOutdated: true,
      createdAt: "2026-07-11T10:00:00.000Z",
      updatedAt: "2026-07-11T10:00:00.000Z",
      totalCount: 1,
      comments: [],
    };
    const item = buildPullRequestCodeItem(
      {
        file,
        expanded: true,
        patchState: "available",
        patchResult: {
          ok: true,
          locator: file.locator,
          path: file.path,
          previousPath: null,
          changeType: "deleted",
          blobOid: file.blobOid,
          baseOid: "b".repeat(40),
          headOid: "c".repeat(40),
          status: "available",
          patch,
          parsedLineCount: 3,
          fetchedAt: "2026-07-11T10:00:00.000Z",
          staleAt: "2026-07-11T10:10:00.000Z",
        },
        threads: [outdated],
        drafts: [],
      },
      fileDiff,
    );

    expect(await annotationsWithoutSlot(item)).toEqual([]);
  });
});
