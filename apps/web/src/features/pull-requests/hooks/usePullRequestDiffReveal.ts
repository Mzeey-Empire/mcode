import type { PullRequestFile } from "@mcode/contracts/pull-requests";
import type { CodeViewHandle } from "@pierre/diffs/react";
import { useEffect, type RefObject } from "react";
import {
  findThreadAnnotation,
  pullRequestPatchState,
  type PullRequestCodeAnnotation,
  type PullRequestCodeItem,
} from "@/features/pull-requests/lib/pull-request-code-items";
import type { PullRequestPatchLaneState } from "@/features/pull-requests/state/pullRequestCodeStore";

/** Where the diff should scroll to: a file's header, or a review thread under its line. */
export interface PullRequestDiffTarget {
  /** Distinguishes two requests for the same place, so asking again scrolls again. */
  nonce: number;
  path: string;
  /** When set, the review thread to reveal. */
  threadId?: string;
}

type Handle = CodeViewHandle<PullRequestCodeAnnotation, undefined>;

/** Inputs of {@link usePullRequestDiffReveal}. */
export interface PullRequestDiffRevealInput {
  target: PullRequestDiffTarget | null;
  files: readonly PullRequestFile[];
  filesByPath: ReadonlyMap<string, PullRequestFile>;
  expandedPaths: Readonly<Record<string, true>>;
  items: readonly PullRequestCodeItem[];
  patchLanes: readonly (PullRequestPatchLaneState | null)[];
  evictedPatchPaths: ReadonlySet<string>;
  handleRef: RefObject<Handle | null>;
  containerRef: RefObject<HTMLElement | null>;
  onTargetSettled: (nonce: number) => void;
}

function scrollToFile(handle: Handle | null, path: string): void {
  handle?.scrollTo({ type: "item", id: path, align: "start" });
}

function focusThread(container: HTMLElement | null, threadId: string): void {
  requestAnimationFrame(() => {
    const nodes = container?.querySelectorAll<HTMLElement>("[data-provider-node-id]");
    const node = nodes ? [...nodes].find((candidate) => candidate.dataset.providerNodeId === threadId) : undefined;
    node?.setAttribute("tabindex", "-1");
    node?.focus({ preventScroll: true });
  });
}

/** True once the thread is scrolled to. False while its file is folded or its patch has not arrived. */
function revealThread(input: PullRequestDiffRevealInput, file: PullRequestFile, threadId: string): boolean {
  const { handleRef, containerRef } = input;
  const index = input.files.indexOf(file);
  if (!input.expandedPaths[file.path]) return false;
  const state = pullRequestPatchState(file, input.patchLanes[index] ?? null, input.evictedPatchPaths.has(file.path));
  // Until the patch is in, every thread of the file waits at its top, so its real line is not known yet.
  if (state === "idle" || state === "loading") return false;
  const placement = findThreadAnnotation(input.items[index], threadId);
  // Line 0 is the file's own slot, which sits at the top of the file rather than under a line.
  if (!placement || placement.lineNumber === 0) scrollToFile(handleRef.current, file.path);
  else {
    handleRef.current?.scrollTo({
      type: "line",
      id: file.path,
      lineNumber: placement.lineNumber,
      side: placement.side,
      align: "center",
    });
  }
  if (placement) focusThread(containerRef.current, threadId);
  return true;
}

/** Scrolls to a requested file or review thread, and reports the request placed once it has. */
export function usePullRequestDiffReveal(input: PullRequestDiffRevealInput): void {
  const { target, filesByPath, files, expandedPaths, items, patchLanes, evictedPatchPaths } = input;
  const { handleRef, containerRef, onTargetSettled } = input;
  useEffect(() => {
    if (!target) return;
    const file = filesByPath.get(target.path);
    if (!file) return;
    const placed = target.threadId
      ? revealThread(
          { target, files, filesByPath, expandedPaths, items, patchLanes, evictedPatchPaths, handleRef, containerRef, onTargetSettled },
          file,
          target.threadId,
        )
      : (scrollToFile(handleRef.current, target.path), true);
    if (placed) onTargetSettled(target.nonce);
  }, [containerRef, evictedPatchPaths, expandedPaths, files, filesByPath, handleRef, items, onTargetSettled, patchLanes, target]);
}
