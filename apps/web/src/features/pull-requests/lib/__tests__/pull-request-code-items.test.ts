import type { PullRequestFile, PullRequestPatchResult, PullRequestReviewThread } from "@mcode/contracts/pull-requests";
import { parsePatchFiles, type FileDiffMetadata } from "@pierre/diffs";
import { describe, expect, it } from "vitest";
import {
  buildOrphanConversations,
  buildPullRequestCodeItem,
  buildPullRequestFilePatch,
  findThreadAnnotation,
  originalLineOf,
  pullRequestCodeItemSignature,
  suggestionTargetLines,
  type PullRequestCodeFileInput,
  type PullRequestDiffDraftLike,
} from "../pull-request-code-items";

const PATCH = [
  "@@ -1,3 +1,4 @@",
  " const a = 1;",
  "-const b = 2;",
  "+const b = 3;",
  "+const c = 4;",
  " export {};",
].join("\n");

function file(overrides: Partial<PullRequestFile> = {}): PullRequestFile {
  return {
    locator: "locator_a",
    path: "src/a.ts",
    previousPath: null,
    changeType: "modified",
    additions: 2,
    deletions: 1,
    changes: 3,
    blobOid: "a".repeat(40),
    patchStatus: "available",
    ...overrides,
  };
}

function parse(target: PullRequestFile, patch = PATCH): FileDiffMetadata {
  const parsed = parsePatchFiles(buildPullRequestFilePatch(target, patch)).flatMap((entry) => entry.files)[0];
  if (!parsed) throw new Error("patch did not parse");
  return parsed;
}

function thread(overrides: Partial<PullRequestReviewThread> = {}): PullRequestReviewThread {
  return {
    kind: "review_thread",
    providerNodeId: "thread-1",
    path: "src/a.ts",
    line: 2,
    startLine: null,
    side: "right",
    startSide: null,
    originalLine: 2,
    originalStartLine: null,
    subjectType: "line",
    commitOid: "c".repeat(40),
    headOid: "c".repeat(40),
    isResolved: false,
    isOutdated: false,
    createdAt: "2026-07-11T10:00:00.000Z",
    updatedAt: "2026-07-11T10:00:00.000Z",
    totalCount: 1,
    comments: [],
    ...overrides,
  };
}

function available(patch: string): PullRequestPatchResult {
  return {
    ok: true,
    locator: "locator_a",
    path: "src/a.ts",
    previousPath: null,
    changeType: "modified",
    blobOid: "a".repeat(40),
    baseOid: "b".repeat(40),
    headOid: "c".repeat(40),
    status: "available",
    patch,
    parsedLineCount: 5,
    fetchedAt: "2026-07-11T10:00:00.000Z",
    staleAt: "2026-07-11T10:10:00.000Z",
  };
}

function input(overrides: Partial<PullRequestCodeFileInput> = {}): PullRequestCodeFileInput {
  return {
    file: file(),
    expanded: true,
    patchState: "available",
    patchResult: available(PATCH),
    threads: [],
    drafts: [],
    ...overrides,
  };
}

function slots(item: ReturnType<typeof buildPullRequestCodeItem>): string[] {
  return item.type === "diff" ? (item.annotations ?? []).map((a) => `${a.side}:${a.lineNumber}`) : [];
}

describe("buildPullRequestFilePatch", () => {
  it.each([
    ["added", { changeType: "added" as const }, "new"],
    ["deleted", { changeType: "deleted" as const }, "deleted"],
    ["renamed", { changeType: "renamed" as const, previousPath: "src/old.ts" }, "rename-changed"],
    ["modified", {}, "change"],
  ])("lets the library tell a %s file from the rest", (_label, overrides, type) => {
    const parsed = parse(file(overrides));

    expect(parsed.type).toBe(type);
    expect(parsed.name).toBe("src/a.ts");
    expect(parsed.hunks).toHaveLength(1);
  });

  it("keeps the old name of a renamed file", () => {
    expect(parse(file({ changeType: "renamed", previousPath: "src/old.ts" })).prevName).toBe("src/old.ts");
  });
});

describe("buildPullRequestCodeItem", () => {
  it("is only a header while the file is folded", () => {
    const item = buildPullRequestCodeItem(input({ expanded: false }), parse(file()));

    expect(item).toMatchObject({ id: "src/a.ts", collapsed: true });
    expect(slots(item)).toEqual([]);
  });

  it("puts a thread under its current line, on the side it was written on", () => {
    const item = buildPullRequestCodeItem(input({ threads: [thread({ line: 3 })] }), parse(file()));

    expect(slots(item)).toEqual(["additions:3"]);
  });

  it("puts a thread on a removed line under the old side", () => {
    const removed = thread({ line: 2, side: "left", originalLine: 2 });

    expect(slots(buildPullRequestCodeItem(input({ threads: [removed] }), parse(file())))).toEqual(["deletions:2"]);
  });

  it("shows a thread whose current line is outside the diff at the top of its file, not under its original line", () => {
    // Line 3 is inside a current hunk, but as an original line it counts lines of an older file, so matching it
    // by number would hang the thread under code it never touched.
    const moved = thread({ line: 40, originalLine: 3, isOutdated: true });

    expect(slots(buildPullRequestCodeItem(input({ threads: [moved] }), parse(file())))).toEqual(["additions:0"]);
  });

  it("shows an outdated thread with no line left at the top of its file", () => {
    const lost = thread({ line: null, originalLine: 90, isOutdated: true });

    const item = buildPullRequestCodeItem(input({ threads: [lost] }), parse(file()));

    expect(slots(item)).toEqual(["additions:0"]);
    expect(findThreadAnnotation(item, "thread-1")).toEqual({ side: "additions", lineNumber: 0 });
  });

  it("keeps a thread with no current line at the top of its file even when its original line is inside a current hunk", () => {
    // Line 3 of the new file is an added line in PATCH. The thread was written on line 3 of an older file, so
    // matching it by number would hang it under code it never touched.
    const lost = thread({ line: null, originalLine: 3, isOutdated: true });

    const item = buildPullRequestCodeItem(input({ threads: [lost] }), parse(file()));

    expect(slots(item)).toEqual(["additions:0"]);
  });

  it("puts a deleted file's own conversations on the side the library draws for it", () => {
    const gone = file({ changeType: "deleted" });
    const lost = thread({ line: null, originalLine: 1, isOutdated: true });

    const item = buildPullRequestCodeItem(input({ file: gone, threads: [lost] }), parse(gone));
    const waiting = buildPullRequestCodeItem(input({ file: gone, patchState: "loading", patchResult: null }), null);

    expect(slots(item)).toEqual(["deletions:0"]);
    expect(slots(waiting)).toEqual(["deletions:0"]);
    expect(findThreadAnnotation(item, "thread-1")).toEqual({ side: "deletions", lineNumber: 0 });
  });

  it("shares one slot between a thread and a draft on the same line", () => {
    const draft: PullRequestDiffDraftLike = {
      localId: "draft-1",
      path: "src/a.ts",
      outdated: false,
      coordinate: {
        subjectType: "line",
        side: "right",
        startSide: "right",
        line: 2,
        startLine: 2,
        originalSide: "right",
        originalStartSide: "right",
        originalLine: null,
        originalStartLine: null,
        commitOid: "c".repeat(40),
        headOid: "c".repeat(40),
      },
    };

    const item = buildPullRequestCodeItem(input({ threads: [thread()], drafts: [draft] }), parse(file()));

    expect(slots(item)).toEqual(["additions:2"]);
    expect(item.type === "diff" && item.annotations?.[0]?.metadata?.conversation).toMatchObject({
      threads: [{ providerNodeId: "thread-1" }],
      drafts: [{ localId: "draft-1" }],
    });
  });

  it.each([
    ["idle", { patchState: "idle" as const, patchResult: null }, "Patch not loaded"],
    ["loading", { patchState: "loading" as const, patchResult: null }, "Loading patch"],
    ["evicted", { patchState: "evicted" as const, patchResult: null }, "Patch unloaded to stay within the review memory limit."],
    ["failed", { patchState: "error" as const, patchResult: null, errorMessage: "Boom" }, "Boom"],
    ["failed without a reason", { patchState: "error" as const, patchResult: null }, "Patch unavailable"],
    ["binary", { patchState: "binary" as const, patchResult: null }, "Binary file. Text diff unavailable."],
    ["unavailable", { patchState: "unavailable" as const, patchResult: null }, "Provider did not return a text patch."],
    ["too large", { patchState: "too_large" as const, patchResult: null }, "Patch exceeds the review limit."],
  ])("tells the reader why an open file with a %s patch has no code", (_label, overrides, message) => {
    const item = buildPullRequestCodeItem(input(overrides), null);

    expect(item.type === "diff" && item.annotations?.[0]?.metadata?.notice).toMatchObject({ message });
    expect(item.type === "diff" && item.fileDiff.hunks).toHaveLength(0);
  });

  it("says a patch with no changed lines is empty", () => {
    const empty = file();
    const item = buildPullRequestCodeItem(
      input({ patchResult: available("") }),
      parsePatchFiles(buildPullRequestFilePatch(empty, ""))[0]?.files[0] ?? null,
    );

    expect(item.type === "diff" && item.annotations?.[0]?.metadata?.notice).toMatchObject({
      message: "No changed lines in this patch.",
    });
  });

  it("keeps a thread at the top of a file whose patch is not drawn", () => {
    const item = buildPullRequestCodeItem(
      input({ patchState: "loading", patchResult: null, threads: [thread()] }),
      null,
    );

    const [slot] = item.type === "diff" ? (item.annotations ?? []) : [];
    expect(slot?.lineNumber).toBe(0);
    expect(slot?.metadata).toMatchObject({
      notice: { message: "Loading patch" },
      conversation: { threads: [{ providerNodeId: "thread-1" }] },
    });
  });
});

describe("pullRequestCodeItemSignature", () => {
  it("does not change for the same patch and conversations, so the library keeps its drawn item", () => {
    const diff = parse(file());
    const first = buildPullRequestCodeItem(input({ threads: [thread()] }), diff);
    const second = buildPullRequestCodeItem(input({ threads: [thread()] }), diff);

    expect(pullRequestCodeItemSignature(second)).toBe(pullRequestCodeItemSignature(first));
  });

  it("changes when a thread is updated or a note changes", () => {
    const diff = parse(file());
    const before = pullRequestCodeItemSignature(buildPullRequestCodeItem(input({ threads: [thread()] }), diff));
    const replied = buildPullRequestCodeItem(
      input({ threads: [thread({ totalCount: 2, updatedAt: "2026-07-11T11:00:00.000Z" })] }),
      diff,
    );
    const noted = buildPullRequestCodeItem(input({ patchState: "loading", patchResult: null }), null);

    expect(pullRequestCodeItemSignature(replied)).not.toBe(before);
    expect(pullRequestCodeItemSignature(noted)).not.toBe(before);
  });
});

describe("suggestionTargetLines", () => {
  it("reads the new-file lines a suggestion would replace", () => {
    const diff = parse(file());

    expect(suggestionTargetLines(diff, thread({ line: 3, startLine: 2 }))).toEqual(["const b = 3;", "const c = 4;"]);
  });

  it("gives up when the diff does not hold every line", () => {
    const diff = parse(file());

    expect(suggestionTargetLines(diff, thread({ line: 40 }))).toBeNull();
    expect(suggestionTargetLines(diff, thread({ side: "left" }))).toBeNull();
    expect(suggestionTargetLines(undefined, thread())).toBeNull();
  });
});

describe("originalLineOf", () => {
  it("maps a context line to the line it had before, and an added line to none", () => {
    const diff = parse(file());

    expect(originalLineOf(diff, "additions", 4)).toBe(3);
    expect(originalLineOf(diff, "additions", 2)).toBeNull();
    expect(originalLineOf(diff, "deletions", 2)).toBe(2);
  });
});

describe("buildOrphanConversations", () => {
  it("groups threads and drafts by the file that left the diff", () => {
    const draft: PullRequestDiffDraftLike = { localId: "draft-1", path: "src/gone.ts", coordinate: null, outdated: true };

    const groups = buildOrphanConversations([thread({ path: "src/gone.ts" }), thread({ providerNodeId: "t2", path: "src/other.ts" })], [draft]);

    expect(groups.map((group) => group.path)).toEqual(["src/gone.ts", "src/other.ts"]);
    expect(groups[0]).toMatchObject({ threads: [{ providerNodeId: "thread-1" }], drafts: [{ localId: "draft-1" }] });
  });
});
