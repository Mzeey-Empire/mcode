import type {
  PullRequestBoundedDataMarker,
  PullRequestCommit,
  PullRequestDetail,
  PullRequestFile,
  PullRequestIdentity,
  PullRequestReviewThread,
} from "@mcode/contracts/pull-requests";
import { PULL_REQUEST_COMPARISON_FILE_LIMIT } from "@mcode/contracts/pull-requests";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import { ExternalLink, PanelLeft } from "lucide-react";
import { ErrorIcon } from "@/components/ui/icon-map";
import { Button, buttonVariants } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  selectPullRequestCodeCore,
  selectPullRequestCodeView,
} from "@/features/pull-requests/state/pull-request-code-selectors";
import {
  usePullRequestCodeStore,
} from "@/features/pull-requests/state/pullRequestCodeStore";
import { usePullRequestCodeRevealStore } from "@/features/pull-requests/state/pullRequestCodeRevealStore";
import {
  usePullRequestCommitsStore,
  type PullRequestSinceReviewBaseline,
} from "@/features/pull-requests/state/pullRequestCommitsStore";
import { usePullRequestDetailStore } from "@/features/pull-requests/state/pullRequestDetailStore";
import { usePullRequestFileTreeStore } from "@/features/pull-requests/state/pullRequestFileTreeStore";
import { usePullRequestReviewDraftStore } from "@/features/pull-requests/state/pullRequestReviewDraftStore";
import { usePullRequestStore } from "@/features/pull-requests/state/pullRequestStore";
import { usePullRequestViewedStore } from "@/features/pull-requests/state/pullRequestViewedStore";
import type { PullRequestMutationTransport } from "@/transport/pull-request-mutations";
import type { PullRequestTransport } from "@/transport/pull-requests";
import { cn } from "@/lib/utils";
import { useShallow } from "zustand/shallow";
import { PullRequestCodeFileTree } from "./PullRequestCodeFileTree";
import { PullRequestCommitPicker } from "./PullRequestCommitPicker";
import { PullRequestDiffViewport } from "./PullRequestDiffViewport";
import type { PullRequestDetailPlacement } from "./PullRequestDetailToolbar";
import { pullRequestMutationExpected } from "./PullRequestMutationError";
import { safePullRequestHttpUrl } from "./safePullRequestHttpUrl";
import type { PullRequestDiffTarget } from "./PullRequestVirtualDiff";
import {
  PullRequestCodeThreadProvider,
  type PullRequestCodeThreadContextValue,
} from "./pullRequestCodeThreadContext";

interface ReviewThreadPaginationRun {
  generation: number | null;
  pendingAppend: { cursor: string; generation: number } | null;
  successfulAppendCursors: Set<string>;
}

function selectPullRequestCodeComments(identityKey: string) {
  return (state: ReturnType<typeof usePullRequestDetailStore.getState>) => {
    const entry = state.entries[identityKey];
    if (!entry) {
      return {
        items: [],
        nextCursor: null,
        generation: 0,
        operationId: null,
        fetchedAt: null,
        boundedData: null,
        error: null,
      };
    }
    const lane = entry.lanes.comments;
    return {
      items: entry.comments,
      nextCursor: entry.commentsNextCursor,
      generation: lane.generation,
      operationId: lane.operationId,
      fetchedAt: lane.fetchedAt,
      boundedData: lane.boundedData,
      error: lane.error,
    };
  };
}

type PullRequestCodeComments = ReturnType<
  ReturnType<typeof selectPullRequestCodeComments>
>;

function resetReviewThreadPagination(
  run: ReviewThreadPaginationRun,
  setStalled: Dispatch<SetStateAction<boolean>>,
): void {
  run.generation = null;
  run.pendingAppend = null;
  run.successfulAppendCursors.clear();
  setStalled(false);
}

function beginReviewThreadPagination(
  identityKey: string,
  run: ReviewThreadPaginationRun,
  comments: PullRequestCodeComments,
  stalled: boolean,
  setStalled: Dispatch<SetStateAction<boolean>>,
  transport: PullRequestTransport | undefined,
): boolean {
  if (comments.fetchedAt !== null) return false;
  if (comments.operationId || comments.error) return true;
  run.generation = comments.generation + 1;
  run.pendingAppend = null;
  run.successfulAppendCursors.clear();
  if (stalled) setStalled(false);
  void usePullRequestDetailStore.getState().loadComments(identityKey, { transport });
  return true;
}

function reconcileReviewThreadPagination(
  run: ReviewThreadPaginationRun,
  comments: PullRequestCodeComments,
  stalled: boolean,
  setStalled: Dispatch<SetStateAction<boolean>>,
): void {
  const pendingAppend = run.pendingAppend;
  if (pendingAppend && pendingAppend.generation === comments.generation) {
    if (comments.operationId) return;
    run.pendingAppend = null;
    if (comments.error) return;
    run.successfulAppendCursors.add(pendingAppend.cursor);
    run.generation = comments.generation;
    return;
  }
  if (run.generation === null) {
    run.generation = comments.generation;
    return;
  }
  if (run.generation !== comments.generation) {
    run.generation = comments.generation;
    run.pendingAppend = null;
    run.successfulAppendCursors.clear();
    if (stalled) setStalled(false);
  }
}

function loadNextReviewThreadPage(
  identityKey: string,
  run: ReviewThreadPaginationRun,
  comments: PullRequestCodeComments,
  stalled: boolean,
  setStalled: Dispatch<SetStateAction<boolean>>,
  transport: PullRequestTransport | undefined,
): void {
  if (comments.operationId || comments.error) return;
  if (!comments.nextCursor) {
    run.successfulAppendCursors.clear();
    if (stalled) setStalled(false);
    return;
  }
  if (stalled) return;
  if (run.successfulAppendCursors.has(comments.nextCursor)) {
    setStalled(true);
    return;
  }
  const generation = comments.generation + 1;
  run.generation = generation;
  run.pendingAppend = { cursor: comments.nextCursor, generation };
  void usePullRequestDetailStore
    .getState()
    .loadComments(identityKey, { append: true, transport });
}

function useReviewThreadPagination(
  identityKey: string,
  baseOid: string,
  headOid: string,
  comments: PullRequestCodeComments,
  transport: PullRequestTransport | undefined,
): boolean {
  const runRef = useRef<ReviewThreadPaginationRun>({
    generation: null,
    pendingAppend: null,
    successfulAppendCursors: new Set(),
  });
  const [stalled, setStalled] = useState(false);

  useEffect(() => {
    resetReviewThreadPagination(runRef.current, setStalled);
  }, [baseOid, headOid, identityKey]);

  useEffect(() => {
    const run = runRef.current;
    if (
      beginReviewThreadPagination(identityKey, run, comments, stalled, setStalled, transport)
    ) {
      return;
    }
    reconcileReviewThreadPagination(run, comments, stalled, setStalled);
    loadNextReviewThreadPage(identityKey, run, comments, stalled, setStalled, transport);
  }, [comments, identityKey, stalled, transport]);

  return stalled;
}

/** Props for the lazy pull request Code panel. */
export interface PullRequestCodeProps {
  identity: PullRequestIdentity;
  identityKey: string;
  baseOid: string;
  headOid: string;
  isNarrow: boolean;
  transport?: PullRequestTransport;
  detail: PullRequestDetail;
  /** Where the pull request is shown. The file tree starts shown on the screen and hidden in the panel. */
  placement?: PullRequestDetailPlacement;
  mutationTransport?: PullRequestMutationTransport;
  onRefresh?: () => Promise<boolean> | boolean;
  onSendToAgent?: PullRequestCodeThreadContextValue["onSendToAgent"];
}

function boundedFilesMessage(marker: PullRequestBoundedDataMarker): string {
  if (marker.reason === "catch_up_limit") {
    return "Search paused after four GitHub pages. More matching files may remain.";
  }
  if (marker.reason === "provider_limit") {
    return "GitHub's changed-file limit was reached. This Change stack is partial.";
  }
  if (marker.reason === "record_limit") {
    return "The changed-file record limit was reached. This Change stack is partial.";
  }
  if (marker.reason === "byte_limit") {
    return "The changed-file data limit was reached. This Change stack is partial.";
  }
  return "The changed-file read stopped before every file was loaded.";
}

type PullRequestCodeState = ReturnType<typeof selectPullRequestCodeCore>;

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

interface PullRequestCodeBarProps {
  placement: PullRequestDetailPlacement;
  treeVisible: boolean;
  selectedOid: string | null;
  selectedCommit: PullRequestCommit | null;
  /** The reviewed baseline while Since your last review is on screen. */
  sinceReview: PullRequestSinceReviewBaseline | null;
  headOid: string;
  viewedCount: number;
  totalFiles: number;
  onSelectCommit: (commitOid: string | null) => void;
  onSelectSinceReview: () => void;
}

function shortOid(oid: string): string {
  return oid.slice(0, 7);
}

/** How many commits Since your last review spans, from GitHub's own total rather than the capped commit list. */
function SinceReviewStat({ baseline, headOid }: { baseline: PullRequestSinceReviewBaseline; headOid: string }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            data-testid="pull-request-code-commit-stat"
            className="inline-flex shrink-0 items-center font-mono text-caption tabular-nums text-muted"
          />
        }
      >
        {plural(baseline.commitCount, "commit")}
      </TooltipTrigger>
      <TooltipContent>{`${shortOid(baseline.oid)} to ${shortOid(headOid)}`}</TooltipContent>
    </Tooltip>
  );
}

/**
 * The bar pinned above the diff: the file-tree toggle, the comparison picker, what the picked commit changes, and how
 * much of the pull request the viewer has marked Viewed. All commits has no stat of its own, because the pull request
 * header already states it.
 */
function PullRequestCodeBar({
  placement,
  treeVisible,
  selectedOid,
  selectedCommit,
  sinceReview,
  headOid,
  viewedCount,
  totalFiles,
  onSelectCommit,
  onSelectSinceReview,
}: PullRequestCodeBarProps) {
  const commitFiles = selectedCommit?.changedFiles ?? null;
  return (
    <div
      data-testid="pull-request-code-bar"
      className="flex h-10 shrink-0 items-center gap-2.5 border-b border-border/35 bg-background px-3"
    >
      <Button
        type="button"
        variant="ghost"
        size="icon-compact"
        className={cn("rounded-md text-muted", treeVisible && "bg-hover/60 text-ink")}
        aria-label={treeVisible ? "Hide file tree" : "Show file tree"}
        aria-pressed={treeVisible}
        onClick={() => usePullRequestFileTreeStore.getState().toggle(placement)}
      >
        <PanelLeft size={14} aria-hidden />
      </Button>
      <PullRequestCommitPicker
        selectedOid={selectedOid}
        sinceReviewSelected={sinceReview !== null}
        onSelect={onSelectCommit}
        onSelectSinceReview={onSelectSinceReview}
      />
      {sinceReview ? <SinceReviewStat baseline={sinceReview} headOid={headOid} /> : null}
      {selectedCommit ? (
        <span
          data-testid="pull-request-code-commit-stat"
          className="inline-flex shrink-0 items-center gap-1.5 font-mono text-caption tabular-nums text-muted"
        >
          {commitFiles === null ? null : plural(commitFiles, "file")}
          <span className="text-[var(--diff-add-strong)]">+{selectedCommit.additions}</span>
          <span className="text-[var(--diff-remove-strong)]">−{selectedCommit.deletions}</span>
        </span>
      ) : null}
      <span className="ml-auto shrink-0 text-caption tabular-nums text-muted">
        {viewedCount} of {totalFiles} viewed
      </span>
    </div>
  );
}

function PullRequestFilesErrorNotice({
  error,
  transport,
}: {
  error: NonNullable<PullRequestCodeState["filesLane"]>["error"] | null;
  transport?: PullRequestTransport;
}) {
  if (!error) return null;

  return (
    <div
      role="alert"
      className="flex min-h-8 items-center gap-2 bg-destructive/8 px-3 text-xs text-muted"
    >
      <ErrorIcon size={13} aria-hidden className="text-destructive/75" />
      <span className="min-w-0 flex-1 text-fade">{error.message}</span>
      <Button
        type="button"
        variant="ghost"
        size="compact"
        className="h-7 rounded-none text-xs"
        onClick={() => void usePullRequestCodeStore.getState().loadFiles({ transport })}
      >
        Retry
      </Button>
    </div>
  );
}

function PullRequestCommentsPaginationNotice({ stalled }: { stalled: boolean }) {
  if (!stalled) return null;

  return (
    <p
      role="status"
      className="flex min-h-8 items-center gap-2 bg-primary/6 px-3 text-xs text-muted"
    >
      <ErrorIcon size={13} aria-hidden className="text-primary/75" />
      Review thread loading stopped because GitHub repeated a page cursor. Some
      threads may be missing.
    </p>
  );
}

/**
 * GitHub's comparison lists at most 300 files and does not say whether it stopped there, so a full list may be missing
 * files. The viewer is sent to GitHub for the rest.
 */
function SinceReviewLimitNotice({
  baseline,
  headOid,
  pullRequestUrl,
}: {
  baseline: PullRequestSinceReviewBaseline | null;
  headOid: string;
  pullRequestUrl: string;
}) {
  if (!baseline || baseline.changedFiles < PULL_REQUEST_COMPARISON_FILE_LIMIT) return null;
  const pullRequest = safePullRequestHttpUrl(pullRequestUrl);
  return (
    <div role="status" className="flex min-h-8 shrink-0 items-center gap-2 bg-primary/6 px-3 text-xs text-muted">
      <ErrorIcon size={13} aria-hidden className="text-primary/75" />
      <span className="min-w-0 flex-1 text-fade">This list may be incomplete</span>
      {pullRequest ? (
        <a
          href={`${pullRequest}/files/${baseline.oid}..${headOid}`}
          target="_blank"
          rel="noopener noreferrer"
          className={cn(buttonVariants({ variant: "ghost", size: "compact" }), "h-7 rounded-none text-xs")}
        >
          <ExternalLink aria-hidden className="size-3.5" />
          Open on GitHub
        </a>
      ) : null}
    </div>
  );
}

function PullRequestFilesBoundedNotice({
  boundedData,
}: {
  boundedData: PullRequestBoundedDataMarker | null | undefined;
}) {
  if (!boundedData) return null;

  return (
    <p
      role="status"
      className="shrink-0 bg-primary/6 px-3 py-1.5 text-xs text-muted"
    >
      {boundedFilesMessage(boundedData)}
    </p>
  );
}

function PullRequestFilesMoreControl({
  loaded,
  lane,
  transport,
}: {
  loaded: number;
  lane: NonNullable<PullRequestCodeState["filesLane"]>;
  transport?: PullRequestTransport;
}) {
  if (!lane.nextCursor) return null;
  return (
    <div className="flex min-h-8 shrink-0 items-center gap-2 bg-background px-3 text-xs text-muted">
      <span className="min-w-0 flex-1 text-fade">{plural(loaded, "changed file")} loaded.</span>
      <Button
        type="button"
        variant="ghost"
        size="compact"
        className="h-7 rounded-none text-xs"
        disabled={lane.status === "loading"}
        onClick={() => void usePullRequestCodeStore.getState().loadFiles({ append: true, transport })}
      >
        Load more files
      </Button>
    </div>
  );
}

interface PullRequestCodeDiffBodyProps {
  code: PullRequestCodeState;
  activePath: string | null;
  snapshotIdentity: PullRequestIdentity;
  identityKey: string;
  baseOid: string;
  headOid: string;
  commitOid: string | null;
  sinceReview: boolean;
  reviewThreads: readonly PullRequestReviewThread[];
  commentsComplete: boolean;
  commentsBounded: PullRequestBoundedDataMarker | null;
  isNarrow: boolean;
  transport?: PullRequestTransport;
  hasOrphanContext: boolean;
  target: PullRequestDiffTarget | null;
  onTargetSettled: (nonce: number) => void;
}

function isInitialFilesLoad(code: PullRequestCodeState): boolean {
  return !code.entry || (code.filesLane?.status === "loading" && code.filesLane.fetchedAt === null);
}

function PullRequestCodeEmptyView({ compact }: { compact: boolean }) {
  return (
    <div
      className={cn(
        "flex items-center justify-center px-6 text-center",
        compact ? "shrink-0 py-4" : "min-h-0 flex-1",
      )}
    >
      <div>
        <span aria-hidden className="font-mono text-xl text-muted/40">
          ∅
        </span>
        <p role="status" className="mt-1 text-xs text-muted">
          No changed files match this view.
        </p>
      </div>
    </div>
  );
}

function PullRequestCodeDiffBody({
  code,
  activePath,
  snapshotIdentity,
  identityKey,
  baseOid,
  headOid,
  commitOid,
  sinceReview,
  reviewThreads,
  commentsComplete,
  commentsBounded,
  isNarrow,
  transport,
  hasOrphanContext,
  target,
  onTargetSettled,
}: PullRequestCodeDiffBodyProps) {
  if (isInitialFilesLoad(code)) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center gap-2 text-xs text-muted">
        <Spinner size={12} aria-hidden />
        <span role="status">Loading changed files</span>
      </div>
    );
  }
  const readyEmptyFileView = code.files.length === 0 && code.filesLane?.status === "ready";
  return (
    <>
      {readyEmptyFileView && <PullRequestCodeEmptyView compact={hasOrphanContext} />}
      {(!readyEmptyFileView || hasOrphanContext) && (
        <PullRequestDiffViewport
          identity={snapshotIdentity}
          identityKey={identityKey}
          baseOid={baseOid}
          headOid={headOid}
          commitOid={commitOid}
          sinceReview={sinceReview}
          files={code.files}
          reviewThreads={reviewThreads}
          commentsComplete={commentsComplete}
          commentsBounded={commentsBounded}
          activePath={activePath}
          isNarrow={isNarrow}
          transport={transport}
          target={target}
          onTargetSettled={onTargetSettled}
          onActivePathChange={(path) => usePullRequestCodeStore.getState().setActivePath(path)}
        />
      )}
    </>
  );
}

function usePullRequestCodeReviewContext(
  code: PullRequestCodeState,
  comments: PullRequestCodeComments,
) {
  const reviewThreads = useMemo(
    () =>
      comments.items.filter(
        (item): item is PullRequestReviewThread => item.kind === "review_thread",
      ),
    [comments.items],
  );
  const activeDraftIdentityKey = code.entry?.identityKey ?? null;
  const hasOutdatedDrafts = usePullRequestReviewDraftStore((state) => {
    if (activeDraftIdentityKey === null) return false;
    return state.order.some((localId) => {
      const draft = state.drafts[localId];
      return draft?.identityKey === activeDraftIdentityKey && draft.outdated;
    });
  });

  return {
    reviewThreads,
    hasOrphanContext:
      hasOutdatedDrafts || reviewThreads.some((thread) => thread.isOutdated),
    commentsComplete:
      comments.fetchedAt !== null &&
      comments.nextCursor === null &&
      comments.boundedData === null &&
      comments.error === null,
  };
}

/** The comparison the viewer picked, once the lists that name its base have loaded it. */
function useSelectedComparison(identityKey: string): {
  selectedOid: string | null;
  commit: PullRequestCommit | null;
  /** The reviewed baseline while Since your last review is picked and GitHub still offers it. */
  sinceReview: PullRequestSinceReviewBaseline | null;
  /** A comparison was picked and the read that names its base has not arrived. */
  resolving: boolean;
} {
  const choice = usePullRequestCommitsStore((state) => state.selected[identityKey] ?? null);
  const commits = usePullRequestCommitsStore((state) => state.commits);
  const complete = usePullRequestCommitsStore((state) => state.complete);
  const sinceReviewState = usePullRequestCommitsStore((state) => state.sinceReview);
  const selectedOid = choice?.kind === "commit" ? choice.oid : null;
  const wantsSinceReview = choice?.kind === "since_review";
  const commit = useMemo(
    () => (selectedOid ? (commits.find((item) => item.oid === selectedOid) ?? null) : null),
    [commits, selectedOid],
  );
  const sinceReview = wantsSinceReview && sinceReviewState.status === "ready" ? sinceReviewState.baseline : null;
  const sinceReviewSettled = sinceReviewState.status === "ready" || sinceReviewState.status === "error";
  useEffect(() => {
    // The commit left the pull request (a force-push): fall back to All commits instead of waiting for it forever.
    if (selectedOid && !commit && complete) usePullRequestCommitsStore.getState().select(identityKey, null);
  }, [commit, complete, identityKey, selectedOid]);
  useEffect(() => {
    // A force-push removed the reviewed commit, or a new head has nothing to review since: the option is gone.
    if (wantsSinceReview && sinceReviewSettled && !sinceReview) {
      usePullRequestCommitsStore.getState().select(identityKey, null);
    }
  }, [identityKey, sinceReview, sinceReviewSettled, wantsSinceReview]);
  return {
    selectedOid,
    commit,
    sinceReview,
    resolving: (selectedOid !== null && commit === null) || (wantsSinceReview && sinceReview === null),
  };
}

/**
 * Keep the Viewed marks and the commit list pointed at this pull request's head, and read them. Viewed marks belong to
 * the head whatever comparison is on screen.
 */
function usePullRequestCodeReads(
  viewerNodeId: string | null,
  identity: PullRequestIdentity,
  headOid: string,
): void {
  useEffect(() => {
    if (!viewerNodeId) return;
    usePullRequestCommitsStore.getState().activate({ viewerNodeId, identity, headOid });
    void usePullRequestCommitsStore.getState().loadMore();
    void usePullRequestCommitsStore.getState().loadSinceReview();
    usePullRequestViewedStore.getState().activate({ viewerNodeId, identity, headOid });
    void usePullRequestViewedStore.getState().load();
  }, [headOid, identity, viewerNodeId]);
}

/**
 * Fold the files already marked Viewed, once each: a file the viewer reopens afterwards stays open. Files that page in
 * later fold when they arrive.
 */
function useFoldViewedFiles(snapshotKey: string | null, files: readonly PullRequestFile[]): void {
  const loaded = usePullRequestViewedStore((state) => state.loaded);
  const viewed = usePullRequestViewedStore((state) => state.viewed);
  const foldedRef = useRef<{ snapshotKey: string | null; paths: Set<string> }>({
    snapshotKey: null,
    paths: new Set(),
  });
  useEffect(() => {
    if (!loaded || !snapshotKey) return;
    if (foldedRef.current.snapshotKey !== snapshotKey) foldedRef.current = { snapshotKey, paths: new Set() };
    const fresh = files.map((file) => file.path).filter((path) => viewed[path] && !foldedRef.current.paths.has(path));
    if (fresh.length === 0) return;
    for (const path of fresh) foldedRef.current.paths.add(path);
    usePullRequestCodeStore.getState().collapsePaths(fresh);
  }, [files, loaded, snapshotKey, viewed]);
}

function countViewedFiles(
  files: readonly PullRequestFile[],
  viewed: Readonly<Record<string, true>>,
  wholePullRequest: boolean,
): number {
  // All commits: every mark counts, even for files that have not paged in yet.
  if (wholePullRequest) return Object.keys(viewed).length;
  return files.filter((file) => viewed[file.path]).length;
}

function viewedProgress(
  commit: PullRequestCommit | null,
  sinceReview: PullRequestSinceReviewBaseline | null,
  pullRequestFiles: number,
  files: readonly PullRequestFile[],
  viewed: Readonly<Record<string, true>>,
): { totalFiles: number; viewedCount: number } {
  const wholePullRequest = commit === null && sinceReview === null;
  const totalFiles = commit
    ? (commit.changedFiles ?? files.length)
    : sinceReview
      ? sinceReview.changedFiles
      : pullRequestFiles;
  return { totalFiles, viewedCount: Math.min(totalFiles, countViewedFiles(files, viewed, wholePullRequest)) };
}

/** The oids the snapshot compares: a commit against its parent, the head against the reviewed commit, or the whole pull request. */
function comparisonOids(
  commit: PullRequestCommit | null,
  sinceReview: PullRequestSinceReviewBaseline | null,
  baseOid: string,
  headOid: string,
): { baseOid: string; headOid: string; commitOid: string | null; narrowed: boolean } {
  if (commit) return { baseOid: commit.parentOid, headOid: commit.oid, commitOid: commit.oid, narrowed: true };
  if (sinceReview) return { baseOid: sinceReview.oid, headOid, commitOid: null, narrowed: true };
  return { baseOid, headOid, commitOid: null, narrowed: false };
}

function threadCountsByPath(threads: readonly PullRequestReviewThread[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const thread of threads) counts[thread.path] = (counts[thread.path] ?? 0) + 1;
  return counts;
}

interface RevealParts {
  target: PullRequestDiffTarget | null;
  onTargetSettled: (nonce: number) => void;
  selectFile: (path: string) => void;
}

/**
 * File-tree picks and Show in Code requests, as one scroll target for the diff. A Show in Code request first needs the
 * All commits snapshot with the file loaded and open; it waits for the thread to arrive before asking for the thread.
 */
function usePullRequestCodeTarget(
  identityKey: string,
  code: PullRequestCodeState,
  reviewThreads: readonly PullRequestReviewThread[],
  commentsComplete: boolean,
  transport: PullRequestTransport | undefined,
): RevealParts {
  const request = usePullRequestCodeRevealStore((state) => state.request);
  const [picked, setPicked] = useState<PullRequestDiffTarget | null>(null);
  const pending = request && request.identityKey === identityKey ? request : null;
  const entry = code.entry;
  const wholePullRequest = entry !== null && entry.commitOid === null && !entry.sinceReview;

  useEffect(() => {
    if (!pending || !wholePullRequest) return;
    const file = code.files.find((item) => item.path === pending.path);
    if (!file) {
      if (code.filesLane?.nextCursor && code.filesLane.status !== "loading") {
        void usePullRequestCodeStore.getState().loadAllFiles(transport);
      } else if (code.filesLane?.status === "ready" && !code.filesLane.nextCursor) {
        usePullRequestCodeRevealStore.getState().settle(pending.nonce);
      }
      return;
    }
    usePullRequestCodeStore.getState().revealPath(file.path);
    void usePullRequestCodeStore.getState().ensurePatch(file, transport);
  }, [code.files, code.filesLane, pending, transport, wholePullRequest]);

  const target = useMemo<PullRequestDiffTarget | null>(() => {
    if (pending && wholePullRequest) {
      const known = reviewThreads.some((thread) => thread.providerNodeId === pending.threadId);
      if (known) return { nonce: pending.nonce, path: pending.path, threadId: pending.threadId };
      // The thread may still be on its way; once every thread has loaded, settle for the file.
      return commentsComplete ? { nonce: pending.nonce, path: pending.path } : null;
    }
    return picked;
  }, [commentsComplete, pending, picked, reviewThreads, wholePullRequest]);

  const onTargetSettled = useCallback((nonce: number): void => {
    usePullRequestCodeRevealStore.getState().settle(nonce);
    setPicked((current) => (current?.nonce === nonce ? null : current));
  }, []);

  const nonceRef = useRef(0);
  const selectFile = useCallback(
    (path: string): void => {
      const file = usePullRequestCodeStore.getState().entries[usePullRequestCodeStore.getState().activeSnapshotKey ?? ""]
        ?.files.find((item) => item.path === path);
      if (!file) return;
      usePullRequestCodeStore.getState().revealPath(path);
      void usePullRequestCodeStore.getState().ensurePatch(file, transport);
      nonceRef.current += 1;
      setPicked({ nonce: -nonceRef.current, path });
    },
    [transport],
  );
  return { target, onTargetSettled, selectFile };
}

interface CodeSnapshotInput {
  viewerNodeId: string | null;
  identity: PullRequestIdentity;
  baseOid: string;
  headOid: string;
  commitOid: string | null;
  sinceReview: boolean;
  /** A comparison was picked and the read that names its base has not arrived. */
  waiting: boolean;
  code: PullRequestCodeState;
  transport: PullRequestTransport | undefined;
}

function usePullRequestCodeSnapshot({
  viewerNodeId,
  identity,
  baseOid,
  headOid,
  commitOid,
  sinceReview,
  waiting,
  code,
  transport,
}: CodeSnapshotInput): void {
  useEffect(() => {
    if (viewerNodeId) return;
    void usePullRequestStore.getState().loadCapabilities(transport);
  }, [transport, viewerNodeId]);

  useEffect(() => {
    // A picked comparison waits for the read that names its base: a commit's parent, or the reviewed commit.
    if (!viewerNodeId || waiting) return;
    usePullRequestCodeStore
      .getState()
      .activateSnapshot({ viewerNodeId, identity, baseOid, headOid, commitOid, sinceReview }, transport);
    return () => {
      void usePullRequestCodeStore.getState().cancelActive(transport);
    };
  }, [baseOid, commitOid, headOid, identity, sinceReview, transport, viewerNodeId, waiting]);

  useEffect(() => {
    if (!code.entry || code.filesLane?.status !== "idle" || code.filesLane.fetchedAt !== null) return;
    void usePullRequestCodeStore.getState().loadFiles({ transport });
  }, [code.entry, code.filesLane, transport]);
}

interface CodeLayoutProps {
  placement: PullRequestDetailPlacement;
  treeVisible: boolean;
  code: PullRequestCodeState;
  activePath: string | null;
  viewed: Readonly<Record<string, true>>;
  threadCounts: Readonly<Record<string, number>>;
  onSelectFile: (path: string) => void;
  onLoadRemainingFiles: () => void;
  transport: PullRequestTransport | undefined;
  diffBody: PullRequestCodeDiffBodyProps;
}

function PullRequestCodeLayout({
  placement,
  treeVisible,
  code,
  activePath,
  viewed,
  threadCounts,
  onSelectFile,
  onLoadRemainingFiles,
  transport,
  diffBody,
}: CodeLayoutProps) {
  const filesLane = code.filesLane;
  return (
    <div className="flex min-h-0 flex-1">
      {treeVisible ? (
        <aside
          data-testid="pull-request-code-tree"
          className={cn(
            "flex min-h-0 shrink-0 flex-col border-r border-border/35 bg-background",
            placement === "panel" ? "w-[200px]" : "w-[240px]",
          )}
        >
          <PullRequestCodeFileTree
            files={code.files}
            activePath={activePath}
            viewedPaths={viewed}
            threadCounts={threadCounts}
            hasMoreFiles={Boolean(filesLane?.nextCursor)}
            onFilterActive={onLoadRemainingFiles}
            onSelect={onSelectFile}
          />
        </aside>
      ) : null}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-page">
        <PullRequestCodeDiffBody {...diffBody} />
        <PullRequestFilesBoundedNotice boundedData={filesLane?.boundedData} />
        {filesLane ? (
          <PullRequestFilesMoreControl loaded={code.files.length} lane={filesLane} transport={transport} />
        ) : null}
      </div>
    </div>
  );
}

/** Read-only Code shell for one pull request: All commits, or a single commit's own diff. */
export function PullRequestCode({
  identity,
  identityKey,
  baseOid,
  headOid,
  isNarrow,
  transport,
  detail,
  placement = "screen",
  mutationTransport,
  onRefresh,
  onSendToAgent,
}: PullRequestCodeProps) {
  const viewerNodeId = usePullRequestStore(
    (state) => state.viewer?.providerNodeId ?? null,
  );
  const snapshotIdentity = useMemo<PullRequestIdentity>(
    () => ({ ...identity }),
    [identity],
  );
  const code = usePullRequestCodeStore(useShallow(selectPullRequestCodeCore));
  const view = usePullRequestCodeStore(useShallow(selectPullRequestCodeView));
  const comments = usePullRequestDetailStore(
    useShallow(selectPullRequestCodeComments(identityKey)),
  );
  const treeVisible = usePullRequestFileTreeStore((state) => state.visible[placement]);
  const viewed = usePullRequestViewedStore((state) => state.viewed);
  const { selectedOid, commit, sinceReview, resolving } = useSelectedComparison(identityKey);
  const commentsPaginationStalled = useReviewThreadPagination(
    identityKey,
    baseOid,
    headOid,
    comments,
    transport,
  );
  const reviewContext = usePullRequestCodeReviewContext(code, comments);
  const { reviewThreads, hasOrphanContext, commentsComplete } = reviewContext;
  const expected = useMemo(() => pullRequestMutationExpected(detail), [detail]);
  const threadContext = useMemo<PullRequestCodeThreadContextValue>(
    () => ({ identity, expected, mutationTransport, readTransport: transport, onRefresh, onSendToAgent }),
    [expected, identity, mutationTransport, onRefresh, onSendToAgent, transport],
  );
  const { target, onTargetSettled, selectFile } = usePullRequestCodeTarget(
    identityKey,
    code,
    reviewThreads,
    commentsComplete,
    transport,
  );

  const {
    baseOid: comparisonBaseOid,
    headOid: comparisonHeadOid,
    commitOid,
    narrowed: narrowedComparison,
  } = comparisonOids(commit, sinceReview, baseOid, headOid);

  usePullRequestCodeReads(viewerNodeId, snapshotIdentity, headOid);
  useFoldViewedFiles(code.snapshotKey, code.files);
  usePullRequestCodeSnapshot({
    viewerNodeId,
    identity: snapshotIdentity,
    baseOid: comparisonBaseOid,
    headOid: comparisonHeadOid,
    commitOid,
    sinceReview: sinceReview !== null,
    waiting: resolving,
    code,
    transport,
  });

  const loadRemainingFiles = useCallback((): void => {
    void usePullRequestCodeStore.getState().loadAllFiles(transport);
  }, [transport]);
  const selectCommit = useCallback(
    (commitOidPicked: string | null): void =>
      usePullRequestCommitsStore.getState().select(identityKey, commitOidPicked),
    [identityKey],
  );
  const selectSinceReview = useCallback(
    (): void => usePullRequestCommitsStore.getState().selectSinceReview(identityKey),
    [identityKey],
  );
  const threadCounts = useMemo(
    () => (narrowedComparison ? {} : threadCountsByPath(reviewThreads)),
    [narrowedComparison, reviewThreads],
  );

  if (!viewerNodeId) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center gap-2 bg-page text-xs text-muted">
        <Spinner size={12} aria-hidden />
        <span role="status">Loading GitHub viewer context</span>
      </div>
    );
  }

  const filesLane = code.filesLane;
  const { totalFiles, viewedCount } = viewedProgress(
    commit,
    sinceReview,
    detail.changedFiles,
    code.files,
    viewed,
  );

  return (
    <PullRequestCodeThreadProvider value={threadContext}>
      <section
        data-testid="pull-request-code-root"
        aria-label="Pull request Code"
        className="flex min-h-0 flex-1 flex-col bg-page"
      >
        <PullRequestCodeBar
          placement={placement}
          treeVisible={treeVisible}
          selectedOid={selectedOid}
          selectedCommit={commit}
          sinceReview={sinceReview}
          headOid={headOid}
          viewedCount={viewedCount}
          totalFiles={totalFiles}
          onSelectCommit={selectCommit}
          onSelectSinceReview={selectSinceReview}
        />
        <PullRequestFilesErrorNotice error={filesLane?.error ?? null} transport={transport} />
        <PullRequestCommentsPaginationNotice stalled={commentsPaginationStalled} />
        <SinceReviewLimitNotice baseline={sinceReview} headOid={headOid} pullRequestUrl={detail.url} />

        <PullRequestCodeLayout
          placement={placement}
          treeVisible={treeVisible}
          code={code}
          activePath={view.activePath}
          viewed={viewed}
          threadCounts={threadCounts}
          onSelectFile={selectFile}
          onLoadRemainingFiles={loadRemainingFiles}
          transport={transport}
          diffBody={{
            code,
            activePath: view.activePath,
            snapshotIdentity,
            identityKey,
            baseOid: comparisonBaseOid,
            headOid: comparisonHeadOid,
            commitOid,
            sinceReview: sinceReview !== null,
            reviewThreads,
            commentsComplete,
            commentsBounded: comments.boundedData,
            isNarrow,
            transport,
            // A commit's or a range's own diff has no threads or drafts, so nothing is left orphaned.
            hasOrphanContext: hasOrphanContext && !narrowedComparison,
            target,
            onTargetSettled,
          }}
        />
      </section>
    </PullRequestCodeThreadProvider>
  );
}
