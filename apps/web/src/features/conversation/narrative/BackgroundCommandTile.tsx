import { SquareTerminal } from "lucide-react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useStamp } from "@/features/subagents/live-duration";
import { formatLiveDuration } from "@/features/subagents/subagent-status";
import { cn } from "@/lib/utils";
import type { StillRunningMember } from "./outlived-work";

/** How much of a command's end stays on screen when the row is too narrow: enough for `echo REPLAY_DONE`'s last word. */
const COMMAND_TAIL_CHARS = 12;

/**
 * Splits a command so a narrow row can cut its middle: the head fades out and the tail stays, because
 * the end of a command (its last argument, a redirect, a name) is what tells two long commands apart. A command no longer
 * than the tail is one piece. Whitespace is collapsed to one space, as a one-line row would show it.
 */
export function splitCommandForDisplay(command: string): { readonly head: string; readonly tail: string } {
  const text = command.replace(/\s+/g, " ").trim();
  const letters = Array.from(text);
  if (letters.length <= COMMAND_TAIL_CHARS * 2) return { head: text, tail: "" };
  return { head: letters.slice(0, -COMMAND_TAIL_CHARS).join(""), tail: letters.slice(-COMMAND_TAIL_CHARS).join("") };
}

/** Props for {@link BackgroundCommandTile}. */
export interface BackgroundCommandTileProps {
  readonly command: Extract<StillRunningMember, { kind: "command" }>;
  /** The shared clock; a finished command ignores it, so its time stays frozen. */
  readonly now: number;
}

/**
 * A background command that outlived the turn: the terminal mark, its command in mono, and how long it has run.
 * It has no thread to open and no preview card, so it is not a button. A command longer than the row is cut in the
 * middle, its start fading out where the end begins, so its end still shows, and it reads in full in a tooltip on hover; the group's accessible
 * name already carries it for a screen reader.
 */
export function BackgroundCommandTile({ command, now }: BackgroundCommandTileProps) {
  const finished = command.finishedAt !== undefined;
  const stamp = useStamp();
  const end = command.finishedAt === undefined ? now : stamp(command.finishedAt);
  const time = formatLiveDuration(end - stamp(Date.parse(command.startedAt)));
  const status = finished ? "Finished" : "Running";
  const { head, tail } = splitCommandForDisplay(command.label);
  return (
    <div role="group" aria-label={`${command.label}, ${status}, ${time}`}
      className="flex w-full min-w-0 items-center gap-2.5 rounded-lg border border-border px-3 py-2">
      <SquareTerminal aria-hidden strokeWidth={1.5} className={cn("size-6 shrink-0", finished ? "text-muted" : "text-ink")} />
      <Tooltip>
        <TooltipTrigger render={
          // whitespace-pre keeps the space at the seam, which a nowrap span would drop at its edge.
          <span className={cn("flex min-w-0 flex-1 font-mono text-sm whitespace-pre", finished ? "text-muted" : "text-ink")}>
            <span className="min-w-0 text-fade">{head}</span>
            {tail ? <span className="shrink-0">{tail}</span> : null}
          </span>
        } />
        <TooltipContent className="max-w-[min(40rem,90vw)] font-mono text-xs break-all">{command.label}</TooltipContent>
      </Tooltip>
      {/* Both words sit in the status column, so a running row reads as plainly as a finished one. */}
      <span aria-hidden className="shrink-0 text-xs font-medium whitespace-nowrap text-muted">{status}</span>
      <span className="w-12 shrink-0 text-right font-mono text-xs tabular-nums text-muted">{time}</span>
      <span role="status" className="sr-only">{status}</span>
    </div>
  );
}
