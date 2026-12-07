import { PULL_REQUEST_MUTATION_BODY_MAX_BYTES } from "@mcode/contracts/pull-requests";
import { ArrowUp } from "lucide-react";
import { useState, type KeyboardEvent } from "react";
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
import { usePullRequestMutationStore } from "@/features/pull-requests/state/pullRequestMutationStore";
import { PullRequestMutationError } from "./PullRequestMutationError";
import { RemoteMarkdown } from "./RemoteMarkdown";
import { useThreadMutationLane, type ThreadMutationOptions } from "./useThreadMutationLane";

const textEncoder = new TextEncoder();

/** Props for the inline reply capsule under a review thread. */
export interface PullRequestThreadReplyCapsuleProps extends Omit<ThreadMutationOptions, "effect"> {
  /** Names the file in the field's label. */
  location: string;
  /** Closes the capsule, after a reply is posted or when the user cancels. */
  onClose: () => void;
}

/**
 * Inline reply to a review thread, shaped like the chat composer: one rounded capsule with a text-button
 * Preview and a round send arrow. Ctrl or Cmd+Enter sends and Escape cancels.
 */
export function PullRequestThreadReplyCapsule({
  location,
  onClose,
  ...options
}: PullRequestThreadReplyCapsuleProps) {
  const lane = useThreadMutationLane({ ...options, effect: "threadReply" });
  const [body, setBody] = useState("");
  const [previewing, setPreviewing] = useState(false);
  const bytes = textEncoder.encode(body).byteLength;
  const canSend = lane.ready && body.trim().length > 0 && bytes <= PULL_REQUEST_MUTATION_BODY_MAX_BYTES;
  const label = `Reply to thread on ${location}`;

  const send = async (): Promise<void> => {
    if (!canSend || !options.expected) return;
    const result = await usePullRequestMutationStore.getState().replyToThread(
      {
        identity: options.identity,
        expected: options.expected,
        threadProviderNodeId: options.threadId,
        body,
      },
      { mutationTransport: options.mutationTransport, readTransport: options.readTransport },
    );
    if (result.ok) onClose();
  };

  const retry = async (): Promise<void> => {
    const result = await lane.retry();
    if (result?.ok) onClose();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
    } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void send();
    }
  };

  return (
    <section aria-label={label} aria-busy={lane.submitting || undefined} className="mt-3">
      <div
        className={cn(
          "flex flex-col focus-within:border-primary/70",
          COMPOSER_CAPSULE_SURFACE_CLASS,
          COMPOSER_CAPSULE_TALL_RADIUS_CLASS,
        )}
      >
        {previewing ? (
          <div aria-label="Reply preview" className="min-h-16 px-4 pt-3">
            {body.trim() ? <RemoteMarkdown content={body} /> : <p className="text-sm text-muted">Nothing to preview</p>}
          </div>
        ) : (
          <Textarea
            autoFocus
            aria-label={label}
            value={body}
            rows={2}
            disabled={lane.submitting || lane.error !== null}
            placeholder="Reply"
            className="min-h-16 max-h-48 resize-none border-0 bg-transparent px-4 pb-1 pt-3 text-sm shadow-none focus-visible:border-transparent focus-visible:outline-0 focus-visible:ring-0 dark:bg-transparent"
            onChange={(event) => setBody(event.target.value)}
            onKeyDown={handleKeyDown}
          />
        )}
        <div className="flex items-center gap-1 px-2 pb-2">
          <Button
            type="button"
            variant="ghost"
            size="compact"
            className="text-xs text-muted"
            aria-pressed={previewing}
            onClick={() => setPreviewing((current) => !current)}
          >
            Preview
          </Button>
          <Button type="button" variant="ghost" size="compact" className="ml-auto text-xs text-muted" onClick={onClose}>
            Cancel
          </Button>
          <SendReplyButton canSend={canSend} submitting={lane.submitting} onSend={send} />
        </div>
      </div>
      {bytes > PULL_REQUEST_MUTATION_BODY_MAX_BYTES ? (
        <p role="alert" className="mt-2 text-xs text-destructive">
          Reply is over the {PULL_REQUEST_MUTATION_BODY_MAX_BYTES.toLocaleString()} byte limit.
        </p>
      ) : null}
      {lane.error ? (
        <div className="mt-3">
          <PullRequestMutationError
            error={lane.error}
            busy={lane.submitting}
            onRetry={() => void retry()}
            onRefresh={() => void lane.refresh()}
          />
        </div>
      ) : null}
    </section>
  );
}

function SendReplyButton({
  canSend,
  submitting,
  onSend,
}: {
  canSend: boolean;
  submitting: boolean;
  onSend: () => Promise<void>;
}) {
  const button = (
    <Button
      type="button"
      variant="default"
      shape="round"
      size="icon-compact"
      className={cn("ml-0.5", !canSend && !submitting && COMPOSER_SEND_EMPTY_CLASS)}
      aria-label="Send reply"
      disabled={!canSend}
      onClick={() => void onSend()}
    >
      {submitting ? <Spinner size={16} aria-hidden /> : <ArrowUp aria-hidden />}
    </Button>
  );

  return (
    <Tooltip>
      <TooltipTrigger render={canSend ? button : <span className="inline-flex">{button}</span>} />
      <TooltipContent>Send reply</TooltipContent>
    </Tooltip>
  );
}
