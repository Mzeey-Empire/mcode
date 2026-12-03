import type { PullRequestReviewThread } from "@mcode/contracts/pull-requests";
import { MessageCircle } from "lucide-react";
import { memo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import type {
  PullRequestDiffConversation,
  PullRequestDiffDraftLike,
} from "@/features/pull-requests/lib/pull-request-code-items";
import { usePullRequestReviewDraftStore } from "@/features/pull-requests/state/pullRequestReviewDraftStore";
import { PullRequestReviewThread as PullRequestReviewThreadView } from "./PullRequestReviewThread";
import { usePullRequestCodeThreadContext } from "./pullRequestCodeThreadContext";

/** Props for the remote threads and local drafts that share one place in a diff. */
export interface PullRequestInlineThreadProps {
  conversation: PullRequestDiffConversation;
  /** The lines a thread's suggested change would replace, or null when the diff does not hold them. */
  getRemovedLines: (thread: PullRequestReviewThread) => readonly string[] | null;
  onUpdateDraft: (localId: string, body: string) => boolean;
  onRemoveDraft: (localId: string) => void;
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

function draftTargetLabel(draft: PullRequestDiffDraftLike): string {
  const { coordinate } = draft;
  if (!coordinate) return `Comment on ${draft.path}`;
  return coordinateLabel(
    coordinate.subjectType,
    coordinate.side ?? coordinate.originalSide,
    coordinate.line,
    coordinate.originalLine,
  );
}

function DraftEditor({
  draft,
  onUpdateDraft,
  onRemoveDraft,
}: {
  draft: PullRequestDiffDraftLike;
  onUpdateDraft: (localId: string, body: string) => boolean;
  onRemoveDraft: (localId: string) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const body = usePullRequestReviewDraftStore(
    (state) => state.drafts[draft.localId]?.body ?? "",
  );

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
          {draftTargetLabel(draft)}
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
          onRemoveDraft(draft.localId);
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
          onClick={() => onRemoveDraft(draft.localId)}
        >
          Discard
        </Button>
        <Button
          type="button"
          variant="secondary"
          size="compact"
          className="text-xs"
          // The draft saves as it is typed, so Done only leaves the field.
          onClick={(event) => event.currentTarget.closest<HTMLElement>("[data-draft-id]")?.querySelector("textarea")?.blur()}
        >
          Done
        </Button>
      </div>
    </div>
  );
}

function PullRequestInlineThreadComponent({
  conversation,
  getRemovedLines,
  onUpdateDraft,
  onRemoveDraft,
}: PullRequestInlineThreadProps) {
  const context = usePullRequestCodeThreadContext();
  return (
    <section
      aria-label="Inline review comments"
      // The library draws annotations inside its code block, so they inherit its monospace face. Only code is meant to be mono.
      className="mx-3 my-2 min-w-0 max-w-4xl space-y-3 font-sans"
    >
      {conversation.threads.map((thread) => (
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
      {conversation.drafts.map((draft) => (
        <DraftEditor
          key={draft.localId}
          draft={draft}
          onUpdateDraft={onUpdateDraft}
          onRemoveDraft={onRemoveDraft}
        />
      ))}
    </section>
  );
}

/** Remote conversation and session-local review-draft editors drawn under one diff line. */
export const PullRequestInlineThread = memo(PullRequestInlineThreadComponent);

PullRequestInlineThread.displayName = "PullRequestInlineThread";
