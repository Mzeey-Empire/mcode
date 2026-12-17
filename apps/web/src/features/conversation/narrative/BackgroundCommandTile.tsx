import { SquareTerminal } from "lucide-react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useStamp } from "@/features/subagents/live-duration";
import { formatLiveDuration } from "@/features/subagents/subagent-status";
import { cn } from "@/lib/utils";
import type { StillRunningMember } from "./outlived-work";

/** Props for {@link BackgroundCommandTile}. */
export interface BackgroundCommandTileProps {
  readonly command: Extract<StillRunningMember, { kind: "command" }>;
  /** The shared clock; a finished command ignores it, so its time stays frozen. */
  readonly now: number;
}

/**
 * A background command that outlived the turn: the terminal mark, its command in mono, and how long it has run.
 * It has no thread to open and no preview card, so it is not a button. A command longer than the row fades at the
 * edge and shows in full in a tooltip on hover; the group's accessible name already carries it for a screen reader.
 */
export function BackgroundCommandTile({ command, now }: BackgroundCommandTileProps) {
  const finished = command.finishedAt !== undefined;
  const stamp = useStamp();
  const end = command.finishedAt === undefined ? now : stamp(command.finishedAt);
  const time = formatLiveDuration(end - stamp(Date.parse(command.startedAt)));
  const status = finished ? "Finished" : "Running";
  return (
    <div role="group" aria-label={`${command.label}, ${status}, ${time}`}
      className="flex w-full min-w-0 items-center gap-2.5 rounded-lg border border-border px-3 py-2">
      <SquareTerminal aria-hidden strokeWidth={1.5} className={cn("size-6 shrink-0", finished ? "text-muted" : "text-ink")} />
      <Tooltip>
        <TooltipTrigger render={<span className={cn("min-w-0 flex-1 text-fade font-mono text-sm whitespace-nowrap", finished ? "text-muted" : "text-ink")}>{command.label}</span>} />
        <TooltipContent className="max-w-[min(40rem,90vw)] font-mono text-xs break-all">{command.label}</TooltipContent>
      </Tooltip>
      {/* Both words sit in the status column, so a running row reads as plainly as a finished one. */}
      <span aria-hidden className="shrink-0 text-xs font-medium whitespace-nowrap text-muted">{status}</span>
      <span className="w-12 shrink-0 text-right font-mono text-xs tabular-nums text-muted">{time}</span>
      <span role="status" className="sr-only">{status}</span>
    </div>
  );
}
