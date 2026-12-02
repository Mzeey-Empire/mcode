import { PULL_REQUEST_ATTACHMENT_PICKER_ACCEPT } from "@mcode/contracts/pull-request-attachments";
import { PULL_REQUEST_MUTATION_BODY_MAX_BYTES, type PullRequestCapability } from "@mcode/contracts/pull-requests";
import { ArrowUp, Plus, X } from "lucide-react";
import { useRef } from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  COMPOSER_CAPSULE_SURFACE_CLASS,
  COMPOSER_CAPSULE_TALL_RADIUS_CLASS,
  COMPOSER_SEND_EMPTY_CLASS,
} from "@/lib/composer-capsule-style";
import { cn } from "@/lib/utils";
import type { PullRequestCommentFile } from "@/features/pull-requests/state/pullRequestMutationStore";
import { PullRequestMutationError } from "./PullRequestMutationError";
import { RemoteMarkdown } from "./RemoteMarkdown";
import { useCommentDock, type CommentDock, type CommentDockOptions } from "./useCommentDock";

const MEBIBYTE = 1_024 * 1_024;

/** Props for the comment box docked above the merge bar. */
export interface PullRequestCommentDockProps extends Omit<CommentDockOptions, "capability"> {
  /** Permission to post issue comments. */
  capability: PullRequestCapability | null | undefined;
  /** Whether this CLI and host can upload images and video with a comment; the + shows only when it can. */
  attachmentsCapability: PullRequestCapability | null | undefined;
}

/**
 * The one comment box of a pull request, shaped like the chat composer: a single round line at rest that grows
 * to about ten lines as the user writes, then offers Preview and Cancel. A round + attaches images and video
 * where GitHub's CLI can upload them. Ctrl or Cmd+Enter sends.
 */
export function PullRequestCommentDock({ attachmentsCapability, ...options }: PullRequestCommentDockProps) {
  const dock = useCommentDock(options);
  const { identity } = options;
  const label = `Comment on #${identity.number}`;
  const status = dock.localError ?? dock.unavailableReason ?? (dock.accepted ? "Comment posted." : null);

  return (
    <section
      aria-label="Add a comment"
      aria-busy={dock.submitting || undefined}
      className="relative z-(--layer-sticky) shrink-0 px-3 pb-3 pt-2 before:pointer-events-none before:absolute before:inset-x-0 before:-top-4 before:h-4 before:bg-gradient-to-t before:from-page before:to-transparent"
    >
      <div className="mx-auto w-full max-w-5xl">
        <DockCapsule dock={dock} label={label} canAttach={attachmentsCapability?.allowed === true} />
        <DockStatus dock={dock} status={status} />
      </div>
    </section>
  );
}

function DockCapsule({ dock, label, canAttach }: { dock: CommentDock; label: string; canAttach: boolean }) {
  const tall = dock.expanded || dock.files.length > 0;
  return (
    <div
      data-slot="pull-request-comment-dock"
      data-expanded={dock.expanded}
      className={cn(
        "group/dock focus-within:border-primary/70",
        COMPOSER_CAPSULE_SURFACE_CLASS,
        tall ? COMPOSER_CAPSULE_TALL_RADIUS_CLASS : "rounded-full",
      )}
      onKeyDown={dock.handleKeyDown}
    >
      {dock.files.length > 0 ? <DockFiles files={dock.files} disabled={dock.submitting} onRemove={dock.removeFile} /> : null}
      <div
        className={cn(
          "grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-1 py-[5px] pr-[5px] pl-1.5 [grid-template-areas:'L_E_R']",
          "group-data-[expanded=true]/dock:gap-y-0.5 group-data-[expanded=true]/dock:pt-1.5",
          "group-data-[expanded=true]/dock:[grid-template-areas:'E_E_E'_'L_._R']",
        )}
      >
        <DockLeft dock={dock} canAttach={canAttach} />
        <DockField dock={dock} label={label} />
        <DockRight dock={dock} />
      </div>
    </div>
  );
}

function DockField({ dock, label }: { dock: CommentDock; label: string }) {
  if (dock.previewing) {
    return (
      <div aria-label="Comment preview" className="min-h-8 px-2.5 py-1.5 [grid-area:E]">
        {dock.body.trim() ? <RemoteMarkdown content={dock.body} /> : <p className="text-sm text-muted">Nothing to preview</p>}
      </div>
    );
  }
  return (
    <Textarea
      ref={dock.fieldRef}
      aria-label={label}
      value={dock.body}
      rows={1}
      disabled={dock.inputDisabled}
      placeholder={label}
      className={cn(
        "min-h-0 resize-none border-0 bg-transparent px-2.5 py-1 text-sm shadow-none [grid-area:E] focus-visible:border-transparent focus-visible:outline-0 focus-visible:ring-0 dark:bg-transparent",
        // One line until the draft has text; about ten lines (13rem) once it does.
        "max-h-7 overflow-hidden group-data-[expanded=true]/dock:max-h-52 group-data-[expanded=true]/dock:overflow-y-auto",
      )}
      onChange={(event) => dock.setDraft(event.target.value)}
    />
  );
}

function DockLeft({ dock, canAttach }: { dock: CommentDock; canAttach: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="flex min-w-0 items-center gap-1 [grid-area:L]">
      {canAttach ? (
        <>
          <input
            ref={input}
            type="file"
            multiple
            hidden
            accept={PULL_REQUEST_ATTACHMENT_PICKER_ACCEPT}
            aria-label="Choose images or video"
            data-testid="pull-request-comment-file-input"
            onChange={dock.pickFiles}
          />
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-compact"
                  aria-label="Attach images or video"
                  disabled={dock.inputDisabled}
                  className="size-8 shrink-0 rounded-full text-muted hover:bg-hover hover:text-ink disabled:opacity-50"
                  onClick={() => input.current?.click()}
                >
                  <Plus size={16} aria-hidden />
                </Button>
              }
            />
            <TooltipContent>Attach images or video</TooltipContent>
          </Tooltip>
        </>
      ) : null}
      {dock.expanded ? (
        <Button
          type="button"
          variant="ghost"
          size="compact"
          className="text-xs text-muted"
          aria-pressed={dock.previewing}
          onClick={dock.togglePreview}
        >
          Preview
        </Button>
      ) : null}
    </div>
  );
}

function DockRight({ dock }: { dock: CommentDock }) {
  const send = (
    <Button
      type="button"
      variant="default"
      shape="round"
      size="icon-compact"
      className={cn("ml-0.5", !dock.canSend && !dock.submitting && COMPOSER_SEND_EMPTY_CLASS)}
      aria-label={dock.submitting ? "Sending comment" : "Send comment"}
      disabled={!dock.canSend}
      onClick={() => void dock.send()}
    >
      {dock.submitting ? <Spinner size={16} aria-hidden /> : <ArrowUp aria-hidden />}
    </Button>
  );
  return (
    <div className="flex items-center gap-1 [grid-area:R]">
      {dock.expanded ? (
        <Button type="button" variant="ghost" size="compact" className="text-xs text-muted" onClick={dock.cancel}>
          Cancel
        </Button>
      ) : null}
      <Tooltip>
        <TooltipTrigger render={dock.canSend ? send : <span className="inline-flex">{send}</span>} />
        <TooltipContent>Send comment</TooltipContent>
      </Tooltip>
    </div>
  );
}

function DockFiles({
  files,
  disabled,
  onRemove,
}: {
  files: readonly PullRequestCommentFile[];
  disabled: boolean;
  onRemove: (key: string) => void;
}) {
  return (
    <ul aria-label="Attached files" className="flex flex-wrap gap-1.5 px-3 pt-2.5">
      {files.map((entry) => (
        <li
          key={entry.key}
          className="flex min-w-0 max-w-56 items-center gap-1.5 rounded-full bg-hover/60 py-0.5 pr-1 pl-2.5 text-xs text-ink"
        >
          <span className="min-w-0 text-fade">{entry.file.name}</span>
          <span className="shrink-0 font-mono tabular-nums text-muted">{formatMegabytes(entry.file.size)}</span>
          <Button
            type="button"
            variant="ghost"
            size="icon-compact"
            className="size-5 shrink-0 rounded-full text-muted"
            aria-label={`Remove ${entry.file.name}`}
            disabled={disabled}
            onClick={() => onRemove(entry.key)}
          >
            <X size={12} aria-hidden />
          </Button>
        </li>
      ))}
    </ul>
  );
}

function DockStatus({ dock, status }: { dock: CommentDock; status: string | null }) {
  return (
    <>
      {dock.overLimit ? (
        <p role="alert" className="mt-2 px-1 text-xs text-destructive">
          Comment is over the {PULL_REQUEST_MUTATION_BODY_MAX_BYTES.toLocaleString()} byte limit.
        </p>
      ) : null}
      {status ? (
        <p role={dock.localError ? "alert" : "status"} className="mt-2 px-1 text-xs text-muted">
          {status}
        </p>
      ) : null}
      {dock.displayedError ? (
        <div className="mt-3">
          <PullRequestMutationError
            error={dock.displayedError}
            busy={dock.submitting}
            onRetry={() => void dock.retry()}
            onRefresh={() => void dock.refresh()}
          />
        </div>
      ) : null}
    </>
  );
}

function formatMegabytes(bytes: number): string {
  return `${(bytes / MEBIBYTE).toFixed(1)} MB`;
}
