import { stackPosition, type PullRequestStack, type StackEntry } from "@mcode/contracts/models/pull-request-stack";
import { Layers } from "lucide-react";
import type { ReactElement } from "react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { getPullRequestStateVisual } from "@/lib/pr-status";
import { cn } from "@/lib/utils";

/** Props for {@link PullRequestStackChip}. */
export interface PullRequestStackChipProps {
  readonly stack: PullRequestStack;
  /** The pull request on screen. */
  readonly number: number;
  /** Titles by number for the members the thread knows; the others are named by number alone. */
  readonly titles: ReadonlyMap<number, string>;
  /** Open the member's tab, or focus it when it is open. Never links the member to the thread. */
  readonly onOpen: (number: number) => void;
}

function memberLabel(entry: StackEntry, titles: ReadonlyMap<number, string>): string {
  const title = titles.get(entry.number);
  return title ? `#${entry.number} ${title}` : `#${entry.number}`;
}

function StackMember({ entry, current, titles, onOpen }: {
  entry: StackEntry;
  current: boolean;
  titles: ReadonlyMap<number, string>;
  onOpen: (number: number) => void;
}): ReactElement {
  const { Icon, color } = getPullRequestStateVisual(entry.state);
  return (
    <DropdownMenuItem
      label={memberLabel(entry, titles)}
      icon={<Icon className={cn(color)} />}
      checked={current}
      onClick={() => onOpen(entry.number)}
    />
  );
}

/**
 * The header chip of a stacked pull request: its place among the stack's unmerged pull requests, such as 1/3,
 * and a menu that opens any member. A member the thread has not linked still opens, as a tab only; nothing
 * here adds a link. Renders nothing for a pull request that is not one of two or more unmerged members.
 */
export function PullRequestStackChip({ stack, number, titles, onOpen }: PullRequestStackChipProps): ReactElement | null {
  const place = stackPosition(stack, number);
  if (!place) return null;
  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger
          render={
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="compact"
                  aria-label={`Stack, ${place.position} of ${place.size}`}
                  className="shrink-0 gap-1.5 px-2"
                />
              }
            />
          }
        >
          <Layers aria-hidden className="size-3.5" />
          <span className="font-mono text-caption">{place.position}/{place.size}</span>
        </TooltipTrigger>
        <TooltipContent>Stack</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" sideOffset={4} className="min-w-72">
        {stack.entries.map((entry) => (
          <StackMember key={entry.number} entry={entry} current={entry.number === number} titles={titles} onOpen={onOpen} />
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
