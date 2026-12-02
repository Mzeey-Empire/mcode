import { Eye } from "lucide-react";
import { useState } from "react";
import type { PullRequestWatchEndReason, ThreadPullRequestWatch } from "@mcode/contracts/models/thread-pull-request";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger, type TooltipHandle } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { watchEndedLabel, WATCHING_EYE_TOOLTIP } from "./pull-request-watch";
import { unwatchThreadPullRequest } from "./thread-watch-actions";

/**
 * The PR tab's watching eye. It is a status that reads as a button: a click is an unwatch, which cancels any
 * pending terminal notice and keeps the link. It stays neutral because amber means checks are running.
 */
export function WatchingEyeButton({ threadId, number }: { threadId: string; number: number }) {
  const [pending, setPending] = useState(false);
  const stop = async (): Promise<void> => {
    if (pending) return;
    setPending(true);
    await unwatchThreadPullRequest(threadId, number);
    setPending(false);
  };
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-compact"
            className="text-muted"
            aria-label="Stop watching"
            aria-busy={pending || undefined}
            onClick={() => void stop()}
          />
        }
      >
        <Eye size={14} aria-hidden />
      </TooltipTrigger>
      <TooltipContent>{WATCHING_EYE_TOOLTIP}</TooltipContent>
    </Tooltip>
  );
}

/**
 * A row's quiet mark that its pull request is watched; it carries no action, so the row still opens the tab.
 * Rows share one tooltip root through `tooltip`, so hovering a row never builds a popup of its own.
 */
export function WatchingMark({ tooltip }: { tooltip: TooltipHandle<string> }) {
  return (
    <TooltipTrigger
      handle={tooltip}
      payload="Watching"
      render={<span role="img" aria-label="Watching" className="grid shrink-0 place-items-center text-muted" />}
    >
      <Eye aria-hidden className="size-3" />
    </TooltipTrigger>
  );
}

/**
 * The overview's watch status for one PR: a neutral eye while the watch is active, then Watch ended with its
 * stop reason in the tooltip and accessible name. It offers no control; the panel owns start and stop.
 */
export function OverviewWatchStatus({
  watch,
  beforeChecks,
}: {
  watch: ThreadPullRequestWatch | null | undefined;
  /** Whether the line's checks summary follows. It brings its own left padding, so the status adds room only when none does. */
  beforeChecks: boolean;
}) {
  if (!watch) return null;
  return (
    <span className={cn("flex shrink-0 items-center gap-1.5", beforeChecks ? "-mr-0.5" : "pr-2")}>
      {watch.endedReason === null ? <ActiveWatchEye /> : <WatchEnded reason={watch.endedReason} />}
    </span>
  );
}

function ActiveWatchEye() {
  return (
    <Tooltip>
      <TooltipTrigger render={<span role="img" aria-label="Watching" className="grid shrink-0 place-items-center text-muted" />}>
        <Eye aria-hidden className="size-3" />
      </TooltipTrigger>
      <TooltipContent>Watching: checks and reviews wake the agent</TooltipContent>
    </Tooltip>
  );
}

function WatchEnded({ reason }: { reason: PullRequestWatchEndReason }) {
  const label = watchEndedLabel(reason);
  return (
    <Tooltip>
      <TooltipTrigger render={<span role="status" aria-label={label} className="shrink-0 whitespace-nowrap text-caption text-muted" />}>
        Watch ended
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}
