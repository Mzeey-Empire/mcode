import type { PullRequestReviewThread } from "@mcode/contracts/pull-requests";
import { MessageCircle } from "lucide-react";
import { memo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import type {
  PullRequestDiffDraftLike,
  PullRequestDiffInlineRow,
} from "@/features/pull-requests/lib/pull-request-diff-row-model";
import { usePullRequestReviewDraftStore } from "@/features/pull-requests/state/pullRequestReviewDraftStore";
import { PullRequestReviewThread as PullRequestReviewThreadView } from "./PullRequestReviewThread";
import { usePullRequestCodeThreadContext } from "./pullRequestCodeThreadContext";

/** Props for one measured inline review-thread row. */
export interface PullRequestInlineThreadProps {
  row: PullRequestDiffInlineRow;
  /** The lines a thread's suggested change would replace, or null when the diff does not hold them. */
  getRemovedLines: (thread: PullRequestReviewThread) => readonly string[] | null;
  onUpdateDraft: (localId: string, body: string) => boolean;
  onRemoveDraft: (localId: string) => void;
  onRestoreFocus: (lineKey: string | null) => void;
}

function coordinateLabel(
  subjectType: "file" | "line",
  side: "left" | "right" | null,
  line: number | null,
  originalLine: number | null,
): string {
  if (subjectType === "file") return "Comment on file";
  const targetLine = line ?? originalLine;
  if (targetLine === null) return "Comment on line";
  return `Comment on line ${side === "left" ? "L" : "R"}${targetLine}`;
}

function rowTargetLabel(row: PullRequestDiffInlineRow): string {
  if (!row.coordinate) return `Comment on ${row.path}`;
  return coordinateLabel(
    row.coordinate.subjectType,
    row.coordinate.side ?? row.coordinate.originalSide,
    row.coordinate.line,
    row.coordinate.originalLine,
  );
}

function DraftEditor({
  draft,
  targetLabel,
  originLineKey,
  onUpdateDraft,
  onRemoveDraft,
  onRestoreFocus,
}: {
  draft: PullRequestDiffDraftLike;
  targetLabel: string;
  originLineKey: string | null;
  onUpdateDraft: (localId: string, body: string) => boolean;
  onRemoveDraft: (localId: string) => void;
  onRestoreFocus: (lineKey: string | null) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const body = usePullRequestReviewDraftStore(
    (state) => state.drafts[draft.localId]?.body ?? "",
  );

  const removeAndRestore = (): void => {
    onRemoveDraft(draft.localId);
    requestAnimationFrame(() => onRestoreFocus(originLineKey));
  };

  return (
    <div
      className="rounded-lg bg-hover/55 p-3 ring-1 ring-inset ring-border/60"
      data-draft-id={draft.localId}
    >
      <div className="flex min-w-0 items-center gap-2">
        <MessageCircle
          aria-hidden
          className="size-4 shrink-0 text-muted"
        />
        <span className="text-sm font-medium text-ink">
          Local comment
        </span>
        {draft.outdated ? (
          <Badge variant="ghost" size="compact">
            Outdated
          </Badge>
        ) : null}
        <span className="ml-auto min-w-0 text-fade font-mono text-xs text-muted">
          {targetLabel}
        </span>
      </div>
      <Textarea
        aria-label="Review draft"
        autoFocus={body.length === 0}
        value={body}
        placeholder="Request change"
        className="mt-3 min-h-20 resize-none border-border/50 bg-background/60 px-3 py-2.5 text-sm leading-5 shadow-none"
        onChange={(event) => {
          setError(
            onUpdateDraft(draft.localId, event.target.value)
              ? null
              : "Draft exceeds the local review limit.",
          );
        }}
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          removeAndRestore();
        }}
      />
      {error && (
        <p role="alert" className="mt-1 text-xs text-destructive">
          {error}
        </p>
      )}
      <div className="mt-2.5 flex justify-end gap-1.5">
        <Button
          type="button"
          variant="ghost"
          size="compact"
          className="text-xs text-muted"
          onClick={removeAndRestore}
        >
          Discard
        </Button>
        <Button
          type="button"
          variant="secondary"
          size="compact"
          className="text-xs"
          onClick={() => onRestoreFocus(originLineKey)}
        >
          Done
        </Button>
      </div>
    </div>
  );
}

function PullRequestInlineThreadComponent({
  row,
  getRemovedLines,
  onUpdateDraft,
  onRemoveDraft,
  onRestoreFocus,
}: PullRequestInlineThreadProps) {
  const context = usePullRequestCodeThreadContext();
  return (
    <section
      aria-label="Inline review comments"
      className="mx-3 my-2 min-w-0 max-w-4xl space-y-3"
      data-inline-placement={row.placement}
    >
      {row.threads.map((thread) => (
        <PullRequestReviewThreadView
          key={thread.providerNodeId}
          item={thread}
          identity={context.identity}
          expected={context.expected}
          mutationTransport={context.mutationTransport}
          readTransport={context.readTransport}
          onRefresh={context.onRefresh}
          onSendToAgent={context.onSendToAgent}
          suggestions={{ removedLines: getRemovedLines(thread) }}
          boxed
        />
      ))}
      {row.drafts.map((draft) => (
        <DraftEditor
          key={draft.localId}
          draft={draft}
          targetLabel={rowTargetLabel(row)}
          originLineKey={row.anchorLineKey}
          onUpdateDraft={onUpdateDraft}
          onRemoveDraft={onRemoveDraft}
          onRestoreFocus={onRestoreFocus}
        />
      ))}
    </section>
  );
}

/** Measured inline remote conversation and session-local review-draft editor. */
export const PullRequestInlineThread = memo(PullRequestInlineThreadComponent);

PullRequestInlineThread.displayName = "PullRequestInlineThread";
