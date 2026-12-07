import type { DiffLineAnnotation, FileDiffMetadata } from "@pierre/diffs";
import type { CodeViewItem } from "@pierre/diffs/react";
import type {
  PullRequestFile,
  PullRequestPatchResult,
  PullRequestReviewThread,
} from "@mcode/contracts/pull-requests";
import { placeholderFileDiff } from "@/components/diff/pierre-code-view-shared";
import type {
  PullRequestPatchLaneState,
  PullRequestPatchSuccess,
} from "@/features/pull-requests/state/pullRequestCodeStore";
import {
  getPullRequestThreadCoordinate,
  type PullRequestDiffCoordinate,
} from "./pull-request-diff-coordinates";

/** Patch states the Code tab can represent without assuming a successful response. */
export type PullRequestDiffPatchState =
  | "idle"
  | "loading"
  | "error"
  | "evicted"
  | "available"
  | "generated"
  | "binary"
  | "unavailable"
  | "too_large";

/** Why a file shows a note in place of code. */
export type PullRequestCodeNoticeState =
  | Exclude<PullRequestDiffPatchState, "available" | "generated">
  | "empty"
  | "unreadable";

/** A non-code state shown at the top of an expanded file. */
export interface PullRequestCodeNotice {
  state: PullRequestCodeNoticeState;
  message: string;
  path: string;
}

/** The local-draft fields the Code tab needs to place a draft in a diff. */
export interface PullRequestDiffDraftLike {
  localId: string;
  path: string;
  coordinate: PullRequestDiffCoordinate | null;
  outdated: boolean;
}

/** Remote threads and local drafts that share one place in a diff. */
export interface PullRequestDiffConversation {
  path: string;
  threads: readonly PullRequestReviewThread[];
  drafts: readonly PullRequestDiffDraftLike[];
}

/**
 * What one library annotation draws. A line annotation holds a conversation. The annotation at line 0 is the
 * file's own slot: it holds the file's note, and the conversations that have no line to sit on.
 */
export interface PullRequestCodeAnnotation {
  notice: PullRequestCodeNotice | null;
  conversation: PullRequestDiffConversation | null;
}

/** One changed file as the library's viewer takes it. */
export type PullRequestCodeItem = CodeViewItem<PullRequestCodeAnnotation>;

/** One file and its independently loaded data. */
export interface PullRequestCodeFileInput {
  file: PullRequestFile;
  expanded: boolean;
  patchState: PullRequestDiffPatchState;
  patchResult: PullRequestPatchResult | null;
  errorMessage?: string | null;
  threads: readonly PullRequestReviewThread[];
  drafts: readonly PullRequestDiffDraftLike[];
}

/**
 * The state of one file's patch, from its lane in the code store. A file with no lane has not been asked for, so
 * it is idle unless GitHub already said its patch is not text.
 */
export function pullRequestPatchState(
  file: PullRequestFile,
  lane: PullRequestPatchLaneState | null,
): PullRequestDiffPatchState {
  if (!lane) {
    return file.patchStatus === "available" || file.patchStatus === "generated" ? "idle" : file.patchStatus;
  }
  switch (lane.status) {
    case "idle":
    case "loading":
    case "error":
    case "evicted":
      return lane.status;
    case "ready":
      return lane.result.status;
  }
}

/** The patch a lane holds, or null while it holds none. */
export function readyPatchResult(lane: PullRequestPatchLaneState | null): PullRequestPatchSuccess | null {
  return lane?.status === "ready" ? lane.result : null;
}

/** Why a lane's read failed, or null when it did not. */
export function failedPatchMessage(lane: PullRequestPatchLaneState | null): string | null {
  return lane?.status === "error" ? lane.error.message : null;
}

const NOTICE_MESSAGES: Record<PullRequestCodeNoticeState, string> = {
  idle: "Patch not loaded",
  loading: "Loading patch",
  error: "Patch unavailable",
  evicted: "Patch unloaded to stay within the review memory limit.",
  binary: "Binary file. Text diff unavailable.",
  unavailable: "Provider did not return a text patch.",
  too_large: "Patch exceeds the review limit.",
  empty: "No changed lines in this patch.",
  unreadable: "Patch could not be read.",
};

/** The note that says an open file's patch is on its way, in the words the ready view uses while a read runs. */
export function pullRequestPatchLoadingNotice(path: string): PullRequestCodeNotice {
  return { state: "loading", message: NOTICE_MESSAGES.loading, path };
}

function noticeMessage(state: PullRequestCodeNoticeState, errorMessage?: string | null): string {
  return state === "error" && errorMessage ? errorMessage : NOTICE_MESSAGES[state];
}

/**
 * GitHub returns a file's patch as bare hunks, but the library reads a git diff, so the header git would have
 * written goes on top. The old and new names and the file mode lines are what let it tell an added, deleted
 * or renamed file from an edit.
 */
export function buildPullRequestFilePatch(
  file: Pick<PullRequestFile, "path" | "previousPath" | "changeType">,
  patch: string,
): string {
  const oldPath = file.previousPath ?? file.path;
  const added = file.changeType === "added";
  const deleted = file.changeType === "deleted";
  const header = [`diff --git a/${oldPath} b/${file.path}`];
  if (added) header.push("new file mode 100644");
  else if (deleted) header.push("deleted file mode 100644");
  else if (file.previousPath !== null && file.previousPath !== file.path) {
    // GitHub does not return the similarity. Only 100 against less matters: the library reads 100 as a rename
    // that changed nothing, so a rename with hunks has to say less.
    header.push(
      `similarity index ${patch.trim() === "" ? 100 : 90}%`,
      `rename from ${file.previousPath}`,
      `rename to ${file.path}`,
    );
  }
  header.push(added ? "--- /dev/null" : `--- a/${oldPath}`, deleted ? "+++ /dev/null" : `+++ b/${file.path}`);
  return `${header.join("\n")}\n${patch}${patch.endsWith("\n") ? "" : "\n"}`;
}

type LibrarySide = "additions" | "deletions";

function librarySide(side: "left" | "right"): LibrarySide {
  return side === "left" ? "deletions" : "additions";
}

function lineInDiff(fileDiff: FileDiffMetadata, side: LibrarySide, line: number): boolean {
  return fileDiff.hunks.some((hunk) =>
    side === "additions"
      ? line >= hunk.additionStart && line < hunk.additionStart + hunk.additionCount
      : line >= hunk.deletionStart && line < hunk.deletionStart + hunk.deletionCount,
  );
}

type LineCoordinate = PullRequestDiffCoordinate & { line: number };

function hasCurrentLine(coordinate: PullRequestDiffCoordinate | null): coordinate is LineCoordinate {
  return coordinate !== null && coordinate.subjectType !== "file" && coordinate.line !== null;
}

/**
 * The line a conversation sits under, or null when it has none in this diff. The library draws an annotation
 * only on a line its hunks hold, so a conversation whose current line is outside them, or that has none, goes
 * to the file's own slot. Its original line is never used: that number counts lines of the older file it was
 * written on, so it can match an unrelated line of this diff.
 */
function conversationLine(
  coordinate: PullRequestDiffCoordinate | null,
  fileDiff: FileDiffMetadata | null,
): { side: LibrarySide; line: number } | null {
  if (!fileDiff || !hasCurrentLine(coordinate)) return null;
  const current = { side: librarySide(coordinate.side ?? "right"), line: coordinate.line };
  return lineInDiff(fileDiff, current.side, current.line) ? current : null;
}

interface ConversationGroup {
  side: LibrarySide;
  line: number;
  threads: PullRequestReviewThread[];
  drafts: PullRequestDiffDraftLike[];
}

/**
 * The side the library draws a file's own annotations on. It leaves out additions-side ones for a deleted file
 * and deletions-side ones for a new file, so a note or conversation on the wrong side would not show at all.
 */
function fileSlotSide(fileDiff: FileDiffMetadata): LibrarySide {
  return fileDiff.type === "deleted" ? "deletions" : "additions";
}

function groupConversations(
  input: PullRequestCodeFileInput,
  fileDiff: FileDiffMetadata | null,
  fileSide: LibrarySide,
): { lines: Map<string, ConversationGroup>; fileSlot: ConversationGroup } {
  const lines = new Map<string, ConversationGroup>();
  const fileSlot: ConversationGroup = { side: fileSide, line: 0, threads: [], drafts: [] };
  const groupAt = (target: { side: LibrarySide; line: number } | null): ConversationGroup => {
    if (!target) return fileSlot;
    const key = `${target.side}:${target.line}`;
    let group = lines.get(key);
    if (!group) {
      group = { ...target, threads: [], drafts: [] };
      lines.set(key, group);
    }
    return group;
  };
  for (const thread of input.threads) {
    const target = conversationLine(getPullRequestThreadCoordinate(thread), fileDiff);
    groupAt(target).threads.push(thread);
  }
  for (const draft of input.drafts) {
    const target = conversationLine(draft.coordinate, fileDiff);
    groupAt(target).drafts.push(draft);
  }
  return { lines, fileSlot };
}

/** What is wrong with a patch whose text is in hand: nothing, no lines in it, or text the library could not read. */
function textPatchState(patch: string, fileDiff: FileDiffMetadata | null): PullRequestCodeNoticeState | null {
  if (fileDiff === null) return patch.trim() === "" ? "empty" : "unreadable";
  return fileDiff.hunks.length === 0 ? "empty" : null;
}

function noticeState(
  input: PullRequestCodeFileInput,
  fileDiff: FileDiffMetadata | null,
): PullRequestCodeNoticeState | null {
  const { patchResult } = input;
  if (patchResult?.ok === true && (patchResult.status === "available" || patchResult.status === "generated")) {
    return textPatchState(patchResult.patch, fileDiff);
  }
  const reported = patchResult?.ok === true ? patchResult.status : input.patchState;
  return reported === "available" || reported === "generated" ? "error" : reported;
}

function noticeFor(
  input: PullRequestCodeFileInput,
  fileDiff: FileDiffMetadata | null,
): PullRequestCodeNotice | null {
  const state = noticeState(input, fileDiff);
  return state ? { state, message: noticeMessage(state, input.errorMessage), path: input.file.path } : null;
}

/**
 * Builds the viewer item for one file. An unexpanded file is only its header. An expanded file whose patch is
 * not ready, or holds no lines, is an empty diff with a note at its top, so the note and the file's own
 * conversations share one slot.
 */
export function buildPullRequestCodeItem(
  input: PullRequestCodeFileInput,
  fileDiff: FileDiffMetadata | null,
): PullRequestCodeItem {
  const { file } = input;
  if (!input.expanded) {
    return { type: "diff", id: file.path, collapsed: true, fileDiff: placeholderFileDiff(file), annotations: [] };
  }
  const notice = noticeFor(input, fileDiff);
  const shown = notice ? null : fileDiff;
  const drawn = shown ?? placeholderFileDiff(file);
  const { lines, fileSlot } = groupConversations(input, shown, fileSlotSide(drawn));
  const annotations: DiffLineAnnotation<PullRequestCodeAnnotation>[] = [];
  const hasFileSlot = notice !== null || fileSlot.threads.length > 0 || fileSlot.drafts.length > 0;
  if (hasFileSlot) {
    const conversation =
      fileSlot.threads.length + fileSlot.drafts.length > 0
        ? { path: file.path, threads: fileSlot.threads, drafts: fileSlot.drafts }
        : null;
    annotations.push({ side: fileSlot.side, lineNumber: 0, metadata: { notice, conversation } });
  }
  for (const group of lines.values()) {
    annotations.push({
      side: group.side,
      lineNumber: group.line,
      metadata: { notice: null, conversation: { path: file.path, threads: group.threads, drafts: group.drafts } },
    });
  }
  return {
    type: "diff",
    id: file.path,
    collapsed: false,
    fileDiff: drawn,
    annotations,
  };
}

/**
 * Everything on an item that changes what it draws. The viewer keeps an item's old record until its version
 * changes, so the version has to follow this. A draft's body is left out: its editor reads the store itself.
 */
export function pullRequestCodeItemSignature(item: PullRequestCodeItem): string {
  if (item.type !== "diff") return "";
  const annotations = (item.annotations ?? [])
    .map((annotation) => {
      const { notice, conversation } = annotation.metadata ?? { notice: null, conversation: null };
      const threads = (conversation?.threads ?? [])
        .map((thread) =>
          [thread.providerNodeId, thread.updatedAt, thread.totalCount, thread.isResolved, thread.isOutdated].join("."),
        )
        .join(",");
      const drafts = (conversation?.drafts ?? []).map((draft) => draft.localId).join(",");
      return [annotation.side, annotation.lineNumber, notice?.message ?? "", threads, drafts].join(":");
    })
    .join(";");
  // A parsed diff carries a cache key that is new for every parse; the empty placeholder has none.
  return [item.collapsed ? 1 : 0, item.fileDiff.cacheKey ?? "", annotations].join("|");
}

/** Outdated conversations on files the comparison no longer holds, grouped by file. */
export function buildOrphanConversations(
  threads: readonly PullRequestReviewThread[],
  drafts: readonly PullRequestDiffDraftLike[],
): PullRequestDiffConversation[] {
  const byPath = new Map<string, { threads: PullRequestReviewThread[]; drafts: PullRequestDiffDraftLike[] }>();
  const groupOf = (path: string) => {
    let group = byPath.get(path);
    if (!group) {
      group = { threads: [], drafts: [] };
      byPath.set(path, group);
    }
    return group;
  };
  for (const thread of threads) groupOf(thread.path).threads.push(thread);
  for (const draft of drafts) groupOf(draft.path).drafts.push(draft);
  return [...byPath.entries()].map(([path, group]) => ({ path, ...group }));
}

function newFileLine(fileDiff: FileDiffMetadata, line: number): string | undefined {
  for (const hunk of fileDiff.hunks) {
    if (line >= hunk.additionStart && line < hunk.additionStart + hunk.additionCount) {
      return fileDiff.additionLines[hunk.additionLineIndex + (line - hunk.additionStart)]?.replace(/\r?\n$/, "");
    }
  }
  return undefined;
}

/** The new-file lines a thread's suggested change would replace, or null when the diff does not hold them. */
export function suggestionTargetLines(
  fileDiff: FileDiffMetadata | undefined,
  thread: PullRequestReviewThread,
): readonly string[] | null {
  if (!fileDiff || thread.side !== "right" || thread.line === null) return null;
  const lines: string[] = [];
  for (let line = thread.startLine ?? thread.line; line <= thread.line; line += 1) {
    const text = newFileLine(fileDiff, line);
    if (text === undefined) return null;
    lines.push(text);
  }
  return lines;
}

/** Where a review thread sits in the built items, for scrolling to it. */
export function findThreadAnnotation(
  item: PullRequestCodeItem | undefined,
  threadId: string,
): { side: LibrarySide; lineNumber: number } | null {
  if (item?.type !== "diff") return null;
  for (const annotation of item.annotations ?? []) {
    const found = annotation.metadata?.conversation?.threads.some((thread) => thread.providerNodeId === threadId);
    if (found) return { side: annotation.side, lineNumber: annotation.lineNumber };
  }
  return null;
}

/**
 * The line a right-side comment held in the file before this change, or null for an added line. GitHub keeps
 * it as the comment's original line, which is how a thread finds its place again after the file changes.
 */
export function originalLineOf(
  fileDiff: FileDiffMetadata | undefined,
  side: LibrarySide,
  line: number,
): number | null {
  if (side === "deletions") return line;
  for (const hunk of fileDiff?.hunks ?? []) {
    const found = originalLineInHunk(hunk, line);
    if (found !== undefined) return found;
  }
  return null;
}

/** The old line of a new-file line inside one hunk, null for an added line, undefined when the hunk does not hold it. */
function originalLineInHunk(hunk: FileDiffMetadata["hunks"][number], line: number): number | null | undefined {
  let added = hunk.additionStart;
  let deleted = hunk.deletionStart;
  for (const content of hunk.hunkContent) {
    const isContext = content.type === "context";
    const addedCount = isContext ? content.lines : content.additions;
    if (line >= added && line < added + addedCount) return isContext ? deleted + (line - added) : null;
    added += addedCount;
    deleted += isContext ? content.lines : content.deletions;
  }
  return undefined;
}
