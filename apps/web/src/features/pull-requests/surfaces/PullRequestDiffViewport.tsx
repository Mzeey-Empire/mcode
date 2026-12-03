import type {
  PullRequestBoundedDataMarker,
  PullRequestFile,
  PullRequestIdentity,
  PullRequestReviewThread,
} from "@mcode/contracts/pull-requests";
import type { FileDiffMetadata } from "@pierre/diffs";
import { CodeView, type CodeViewHandle, type CodeViewReactOptions } from "@pierre/diffs/react";
import { MessageSquare } from "lucide-react";
import { useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { useShallow } from "zustand/shallow";
import { PierreWorkerPool, WhileWorkerPoolStarting } from "@/components/diff/PierreWorkerPool";
import { DIFF_UNSAFE_CSS, labelExpandButtons } from "@/components/diff/pierre-code-view-shared";
import { Button } from "@/components/ui/button";
import { usePullRequestCodeItems } from "@/features/pull-requests/hooks/usePullRequestCodeItems";
import {
  usePullRequestDiffReveal,
  type PullRequestDiffTarget,
} from "@/features/pull-requests/hooks/usePullRequestDiffReveal";
import {
  originalLineOf,
  pullRequestPatchLoadingNotice,
  suggestionTargetLines,
  type PullRequestCodeAnnotation,
  type PullRequestCodeItem,
  type PullRequestCodeNotice,
  type PullRequestDiffConversation,
} from "@/features/pull-requests/lib/pull-request-code-items";
import { usePullRequestCodeStore } from "@/features/pull-requests/state/pullRequestCodeStore";
import { usePullRequestReviewDraftStore } from "@/features/pull-requests/state/pullRequestReviewDraftStore";
import { usePullRequestViewedStore } from "@/features/pull-requests/state/pullRequestViewedStore";
import { useShikiTheme } from "@/hooks/useTheme";
import type { PullRequestTransport } from "@/transport/pull-requests";
import { PULL_REQUEST_FILE_HEADER_PX, PullRequestFileHeader } from "./PullRequestFileHeader";
import { PullRequestInlineThread } from "./PullRequestInlineThread";
import { usePullRequestCodeThreadContext } from "./pullRequestCodeThreadContext";

export type { PullRequestDiffTarget };

const EMPTY_EXPANDED_PATHS: Readonly<Record<string, true>> = {};
const NO_REVIEW_THREADS: readonly PullRequestReviewThread[] = [];
/** Space under the last file, so its last line is not flush with the pane edge. */
const BOTTOM_CLEARANCE_PX = 24;

/** Props for the store-backed, immutable-snapshot pull request diff viewport. */
export interface PullRequestDiffViewportProps {
  identity: PullRequestIdentity;
  identityKey: string;
  baseOid: string;
  headOid: string;
  /** The single commit being compared, or null for All commits. */
  commitOid?: string | null;
  /** True when comparing the net change since the viewer's last review, which holds no threads or drafts either. */
  sinceReview?: boolean;
  files: readonly PullRequestFile[];
  reviewThreads: readonly PullRequestReviewThread[];
  commentsComplete: boolean;
  commentsBounded: PullRequestBoundedDataMarker | null;
  activePath: string | null;
  isNarrow: boolean;
  transport?: PullRequestTransport;
  /** Scroll request from the file tree or from Show in Code. */
  target?: PullRequestDiffTarget | null;
  onTargetSettled?: (nonce: number) => void;
  onActivePathChange(path: string): void;
}

function sameIdentity(left: PullRequestIdentity, right: PullRequestIdentity): boolean {
  return (
    left.provider === right.provider &&
    left.repositoryNodeId === right.repositoryNodeId &&
    left.number === right.number
  );
}

function noop(): void {}

function PullRequestDiffNotices({
  commitMode,
  commentsComplete,
  commentsBounded,
  draftError,
  narrowSplit,
}: {
  commitMode: boolean;
  commentsComplete: boolean;
  commentsBounded: PullRequestBoundedDataMarker | null;
  draftError: string | null;
  /** Split was chosen but the pane is too narrow for it. */
  narrowSplit: boolean;
}) {
  return (
    <>
      {commitMode && (
        <p role="status" className="bg-page/70 px-3 py-1.5 text-xs text-muted">
          Review threads show under All commits.
        </p>
      )}
      {!commitMode && !commentsComplete && (
        <p role="status" className="flex items-center gap-2 bg-page/70 px-3 py-1.5 text-xs text-muted">
          <MessageSquare size={12} aria-hidden className="text-primary/75" />
          {commentsBounded
            ? "Review threads are bounded. Some inline conversations may be missing."
            : "Review thread index is incomplete."}
        </p>
      )}
      {draftError && (
        <p role="alert" className="bg-destructive/8 px-3 py-1.5 text-xs text-destructive">
          {draftError}
        </p>
      )}
      {narrowSplit && (
        <p role="status" className="bg-page/65 px-3 py-2 text-xs text-muted">
          Split view needs a wider pane. Showing unified diff.
        </p>
      )}
    </>
  );
}

function PatchNotice({
  notice,
  onReloadPatch,
}: {
  notice: PullRequestCodeNotice;
  onReloadPatch: (path: string) => void;
}) {
  const reloadable = notice.state === "evicted" || notice.state === "error";
  return (
    <div className="flex items-center gap-2 bg-background/45 px-4 py-2 font-sans text-xs text-muted">
      <p role="status" className="min-w-0 flex-1">
        {notice.message}
      </p>
      {reloadable && (
        <Button
          type="button"
          variant="ghost"
          size="compact"
          className="shrink-0 rounded-none"
          onClick={() => onReloadPatch(notice.path)}
        >
          {notice.state === "error" ? "Retry patch" : "Load patch again"}
        </Button>
      )}
    </div>
  );
}

/** The most files the placeholder lists; the library draws them all once its workers are up. */
const PENDING_FILE_LIMIT = 50;

/**
 * The note under an open file while the library cannot draw it. A patch that is idle, loading or already read
 * has no code to show yet, because the workers that draw it are not up, so each says it is loading. Any other
 * note is a settled answer the library draws the same way later.
 */
function pendingFileNotice(item: PullRequestCodeItem): PullRequestCodeNotice | null {
  if (item.type !== "diff" || item.collapsed) return null;
  const notice = item.annotations?.find((annotation) => annotation.lineNumber === 0)?.metadata?.notice ?? null;
  if (notice && notice.state !== "idle" && notice.state !== "loading") return notice;
  return pullRequestPatchLoadingNotice(item.id);
}

/**
 * What the pane draws while the library cannot: each file's header, and under an open file the note that says
 * where its patch stands. The library draws nothing until its workers are up, which on a large pull request is
 * seconds of blank pane under a header that already counts the files. The open file's patch can be read before
 * then, so a file with no note is not a file with nothing to wait for.
 */
function PullRequestDiffPending({
  items,
  renderHeader,
  onReloadPatch,
}: {
  items: readonly PullRequestCodeItem[];
  renderHeader: (path: string, expanded: boolean) => ReactNode;
  onReloadPatch: (path: string) => void;
}) {
  return (
    <div className="absolute inset-0 overflow-hidden bg-background">
      {items.slice(0, PENDING_FILE_LIMIT).map((item) => {
        const notice = pendingFileNotice(item);
        return (
          <div key={item.id}>
            {renderHeader(item.id, item.type === "diff" && !item.collapsed)}
            {notice ? <PatchNotice notice={notice} onReloadPatch={onReloadPatch} /> : null}
          </div>
        );
      })}
    </div>
  );
}

function EmptyDiff() {
  return (
    <div className="px-4 py-12 text-center">
      <span aria-hidden className="font-mono text-lg text-muted/40">
        ∅
      </span>
      <p className="mt-1 text-xs text-muted">No files selected</p>
    </div>
  );
}

function useViewedMarks(): {
  viewedPaths: Readonly<Record<string, true>>;
  viewedPending: Readonly<Record<string, true>>;
  viewedErrors: Readonly<Record<string, string>>;
} {
  const viewedPaths = usePullRequestViewedStore((state) => state.viewed);
  const viewedPending = usePullRequestViewedStore((state) => state.pending);
  const writeErrors = usePullRequestViewedStore((state) => state.writeErrors);
  const viewedErrors = useMemo(
    () => Object.fromEntries(Object.entries(writeErrors).map(([path, error]) => [path, error.message])),
    [writeErrors],
  );
  return { viewedPaths, viewedPending, viewedErrors };
}

function useActiveSnapshotView() {
  const activeSnapshotKey = usePullRequestCodeStore((state) => state.activeSnapshotKey);
  const activeEntry = usePullRequestCodeStore((state) =>
    state.activeSnapshotKey ? (state.entries[state.activeSnapshotKey] ?? null) : null,
  );
  const viewMode = activeEntry?.viewMode ?? "unified";
  const expandedPaths = usePullRequestCodeStore(
    useShallow((state) =>
      state.activeSnapshotKey
        ? (state.entries[state.activeSnapshotKey]?.expandedPaths ?? EMPTY_EXPANDED_PATHS)
        : EMPTY_EXPANDED_PATHS,
    ),
  );
  return { activeSnapshotKey, activeEntry, viewMode, expandedPaths };
}

interface ComparisonShape {
  identity: PullRequestIdentity;
  baseOid: string;
  headOid: string;
  commitOid: string | null;
  sinceReview: boolean;
}

function entryMatchesComparison(entry: ComparisonShape | null, want: ComparisonShape): boolean {
  if (!entry || !sameIdentity(entry.identity, want.identity)) return false;
  return (
    entry.baseOid === want.baseOid &&
    entry.headOid === want.headOid &&
    entry.commitOid === want.commitOid &&
    entry.sinceReview === want.sinceReview
  );
}

/** How the pane draws: threads only under All commits, and split only when the pane is wide enough. */
function viewShape(commitOid: string | null, sinceReview: boolean, isNarrow: boolean, viewMode: "unified" | "split") {
  return {
    // A thread sits on the head it was written against, so a single commit's or a net range's diff holds none of them.
    commitMode: commitOid !== null || sinceReview,
    effectiveMode: isNarrow ? ("unified" as const) : viewMode,
    narrowSplit: isNarrow && viewMode === "split",
  };
}

type HoveredLine = { lineNumber: number; side: "deletions" | "additions" } | undefined;

/**
 * Store-backed pull request Code diff. The library's CodeView owns virtualizing, highlighting, hunk bands and
 * the unified or split layout; this component feeds it one item per file and draws the file header, patch
 * notes, review threads and local drafts inside it.
 */
export function PullRequestDiffViewport({
  identity,
  identityKey,
  baseOid,
  headOid,
  commitOid = null,
  sinceReview = false,
  files,
  reviewThreads: allReviewThreads,
  commentsComplete,
  commentsBounded,
  activePath,
  isNarrow,
  transport,
  target = null,
  onTargetSettled = noop,
  onActivePathChange,
}: PullRequestDiffViewportProps) {
  const threadContext = usePullRequestCodeThreadContext();
  const { viewedPaths, viewedPending, viewedErrors } = useViewedMarks();
  const { activeSnapshotKey, activeEntry, viewMode, expandedPaths } = useActiveSnapshotView();
  const entryMatches = entryMatchesComparison(activeEntry, { identity, baseOid, headOid, commitOid, sinceReview });
  const { commitMode, effectiveMode, narrowSplit } = viewShape(commitOid, sinceReview, isNarrow, viewMode);
  const handleRef = useRef<CodeViewHandle<PullRequestCodeAnnotation, undefined>>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const shikiTheme = useShikiTheme();
  const [draftError, setDraftError] = useState<string | null>(null);

  const built = usePullRequestCodeItems({
    files,
    reviewThreads: commitMode ? NO_REVIEW_THREADS : allReviewThreads,
    commitMode,
    identityKey,
    activeEntry,
    entryMatches,
    expandedPaths,
    snapshotScope: activeSnapshotKey ?? `${identityKey}:${baseOid}:${headOid}`,
  });
  const filesByPath = useMemo(() => new Map(files.map((file) => [file.path, file] as const)), [files]);

  usePullRequestDiffReveal({
    target,
    files,
    filesByPath,
    expandedPaths,
    items: built.items,
    patchLanes: built.patchLanes,
    handleRef,
    containerRef: scrollerRef,
    onTargetSettled,
  });

  const loadPatch = useCallback(
    (path: string): void => {
      const file = filesByPath.get(path);
      if (!entryMatches || !file || !expandedPaths[path]) return;
      void usePullRequestCodeStore.getState().ensurePatch(file, transport);
    },
    [entryMatches, expandedPaths, filesByPath, transport],
  );
  // A header reports once per mount, open or comparison switch, so a later change of what load needs does not refetch every mounted file.
  const loadPatchRef = useRef(loadPatch);
  loadPatchRef.current = loadPatch;
  const onFileShown = useCallback((path: string) => loadPatchRef.current(path), []);

  const toggleFile = useCallback(
    (path: string): void => {
      const wasExpanded = Boolean(expandedPaths[path]);
      usePullRequestCodeStore.getState().toggleFileExpanded(path);
      onActivePathChange(path);
      const file = filesByPath.get(path);
      if (!wasExpanded && file) void usePullRequestCodeStore.getState().ensurePatch(file, transport);
    },
    [expandedPaths, filesByPath, onActivePathChange, transport],
  );

  const reloadPatch = useCallback(
    (path: string): void => {
      const file = filesByPath.get(path);
      if (!file) return;
      void usePullRequestCodeStore.getState().ensurePatch(file, transport);
    },
    [filesByPath, transport],
  );

  const changeViewed = useCallback(
    (path: string, viewed: boolean): void => {
      const { expected } = threadContext;
      if (!expected) return;
      const code = usePullRequestCodeStore.getState();
      const wasOpen = Boolean(expandedPaths[path]);
      // Viewed folds the file at once, as on GitHub; if GitHub refuses, the file opens again with its mark undone.
      if (viewed && wasOpen) code.collapsePaths([path]);
      void usePullRequestViewedStore
        .getState()
        .setViewed({ path, viewed, expected })
        .then((saved) => {
          if (saved || !viewed || !wasOpen) return;
          usePullRequestCodeStore.getState().revealPath(path);
        });
    },
    [expandedPaths, threadContext],
  );

  const snapshot = useMemo(
    () => ({ identityKey: built.draftIdentityKey, baseOid, headOid }),
    [baseOid, built.draftIdentityKey, headOid],
  );
  const { fileDiffsByPath } = built;
  const createDraft = useCallback(
    (path: string, hovered: HoveredLine): void => {
      if (!hovered) return;
      const side = hovered.side === "deletions" ? "left" : "right";
      const originalLine = originalLineOf(fileDiffsByPath.get(path), hovered.side, hovered.lineNumber);
      const result = usePullRequestReviewDraftStore.getState().createDraft({
        snapshot,
        kind: "inline",
        path,
        coordinate: {
          subjectType: "line",
          path,
          side,
          startSide: side,
          line: hovered.lineNumber,
          startLine: hovered.lineNumber,
          originalLine,
          originalStartLine: originalLine,
          commitOid: headOid,
        },
      });
      setDraftError(result.ok ? null : "Local review draft limit reached.");
    },
    [fileDiffsByPath, headOid, snapshot],
  );

  const updateDraft = useCallback((localId: string, body: string): boolean => {
    return usePullRequestReviewDraftStore.getState().updateDraft(localId, body).ok;
  }, []);
  const removeDraft = useCallback((localId: string): void => {
    usePullRequestReviewDraftStore.getState().removeDraft(localId);
  }, []);

  const options = useMemo<CodeViewReactOptions<PullRequestCodeAnnotation, undefined>>(
    () => ({
      theme: shikiTheme,
      themeType: shikiTheme === "github-dark" ? "dark" : "light",
      diffStyle: effectiveMode,
      overflow: "scroll",
      lineDiffType: "word-alt",
      diffIndicators: "classic",
      stickyHeaders: true,
      enableGutterUtility: !commitMode,
      layout: { paddingTop: 0, paddingBottom: BOTTOM_CLEARANCE_PX, gap: 0 },
      itemMetrics: { diffHeaderHeight: PULL_REQUEST_FILE_HEADER_PX },
      hunkSeparators: "line-info-basic",
      unsafeCSS: DIFF_UNSAFE_CSS,
      onPostRender: (node) => labelExpandButtons(node),
    }),
    [commitMode, effectiveMode, shikiTheme],
  );

  const renderFileHeader = (path: string, expanded: boolean): ReactNode => {
    const file = filesByPath.get(path);
    if (!file) return null;
    return (
      <PullRequestFileHeader
        file={file}
        expanded={expanded}
        active={file.path === activePath}
        conversationCount={built.conversationCounts.get(file.path) ?? 0}
        viewed={Boolean(viewedPaths[file.path])}
        viewedPending={threadContext.expected === null || Boolean(viewedPending[file.path])}
        viewedError={viewedErrors[file.path]}
        onToggle={toggleFile}
        onViewedChange={changeViewed}
        comparisonKey={entryMatches ? activeSnapshotKey : null}
        onShown={onFileShown}
      />
    );
  };

  const renderConversation = (conversation: PullRequestDiffConversation, fileDiff: FileDiffMetadata | undefined) => (
    <PullRequestInlineThread
      conversation={conversation}
      getRemovedLines={(thread) => suggestionTargetLines(fileDiff, thread)}
      onUpdateDraft={updateDraft}
      onRemoveDraft={removeDraft}
    />
  );

  return (
    <section aria-label="Pull request Code diff" className="flex min-h-0 flex-1 flex-col bg-background">
      <PullRequestDiffNotices
        commitMode={commitMode}
        commentsComplete={commentsComplete}
        commentsBounded={commentsBounded}
        draftError={draftError}
        narrowSplit={narrowSplit}
      />
      {built.isEmpty ? (
        <EmptyDiff />
      ) : (
        <PierreWorkerPool>
          <div className="relative flex min-h-0 flex-1 flex-col">
            <CodeView
              ref={handleRef}
              containerRef={scrollerRef}
              items={built.items}
              options={options}
              className="min-h-0 flex-1 overflow-y-auto"
              renderCustomHeader={(item) => renderFileHeader(item.id, !item.collapsed)}
              renderAnnotation={(annotation, item) => {
                const meta = annotation.metadata;
                const fileDiff = item.type === "diff" ? item.fileDiff : undefined;
                return (
                  <>
                    {meta?.notice ? <PatchNotice notice={meta.notice} onReloadPatch={reloadPatch} /> : null}
                    {meta?.conversation ? renderConversation(meta.conversation, fileDiff) : null}
                  </>
                );
              }}
              renderGutterUtility={
                commitMode
                  ? undefined
                  : (getHoveredLine, item) => (
                      <button
                        type="button"
                        aria-label={`Add comment on line in ${item.id}`}
                        className="relative z-(--layer-sticky) flex h-5 w-5 items-center justify-center rounded-md bg-ink text-background transition-colors hover:bg-ink/90"
                        // The library's line-number span overlaps the utility slot, and a press on it would start a line selection.
                        onPointerDown={(event) => event.stopPropagation()}
                        onMouseDown={(event) => event.stopPropagation()}
                        onClick={() => createDraft(item.id, getHoveredLine() as HoveredLine)}
                      >
                        +
                      </button>
                    )
              }
              renderCodeViewFooter={() =>
                built.orphans.length > 0 ? (
                  <div className="space-y-2 py-2">
                    {built.orphans.map((conversation) => (
                      <section key={conversation.path} aria-label={`Outdated conversations on ${conversation.path}`}>
                        <p className="px-3 font-mono text-caption text-muted">{conversation.path}</p>
                        {renderConversation(conversation, undefined)}
                      </section>
                    ))}
                  </div>
                ) : null
              }
            />
            <WhileWorkerPoolStarting>
              <PullRequestDiffPending items={built.items} renderHeader={renderFileHeader} onReloadPatch={reloadPatch} />
            </WhileWorkerPoolStarting>
          </div>
        </PierreWorkerPool>
      )}
    </section>
  );
}
