import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { ChevronRight } from "lucide-react";
import type { SubagentRosterEntry } from "@mcode/contracts/models/subagent-roster";
import { STATUS_LABEL_TEXT_CLASS } from "@/components/ui/status-mark";
import { useElementWidth } from "@/hooks/useElementWidth";
import { groupElapsed, useStamp } from "@/features/subagents/live-duration";
import { subagentOverviewCounts, subagentStatusLabel } from "@/features/subagents/subagent-status";
import { cn } from "@/lib/utils";
import { Avatar } from "./SubagentTile";
import { avatarsThatFit, NARROW_HEADER_PX } from "./subagent-avatar-fit";

/** Props for {@link SubagentGroupHeader}. */
export interface SubagentGroupHeaderProps {
  /** The group's agents the roster has reported, in start order. */
  readonly entries: readonly SubagentRosterEntry[];
  readonly open: boolean;
  /** The shared clock, as for the tiles. */
  readonly now: number;
  /** True when the last toggle came from the keyboard, which skips the header's own motion. */
  readonly instant: boolean;
  /** The panel this header discloses. */
  readonly panelId: string;
  /** Asks the owner to open or close the group; `instant` is true for a keyboard toggle. */
  readonly onToggle: (open: boolean, instant: boolean) => void;
}

/** Page padding at the row's end; the avatars' room is what is left inside it. */
const END_PADDING = 8;

function headerName(entries: readonly SubagentRosterEntry[], time: string | null): string {
  const words = entries.reduce((counts, entry) => counts.set(entry.status, (counts.get(entry.status) ?? 0) + 1), new Map<string, number>());
  const states = [...words].map(([status, count]) => `${count} ${subagentStatusLabel(status as SubagentRosterEntry["status"]).toLowerCase()}`);
  return ["Subagents", `${entries.length}: ${states.join(", ")}`, time].filter(Boolean).join(", ");
}

/** Measures what the avatars cannot take, so they give way before a word is clipped. Zero width means not laid out yet. */
function useAvatarCount(ref: RefObject<HTMLElement | null>, total: number, measureKey: string): number {
  const width = useElementWidth(ref, measureKey);
  const [fixed, setFixed] = useState(0);
  useLayoutEffect(() => {
    const parts = ref.current?.querySelectorAll<HTMLElement>("[data-fixed]") ?? [];
    setFixed([...parts].reduce((sum, part) => sum + part.offsetWidth, 0));
  }, [ref, measureKey, width]);
  const measured = width > 0;
  return avatarsThatFit({
    total, narrow: measured && width <= NARROW_HEADER_PX, room: measured ? width - END_PADDING - fixed : undefined,
  });
}

function Avatars({ entries, shown, open, instant }: {
  readonly entries: readonly SubagentRosterEntry[];
  readonly shown: number;
  readonly open: boolean;
  readonly instant: boolean;
}) {
  return (
    // The wrapper is a 1fr to 0fr column so the words after it follow the avatars instead of jumping.
    <span
      aria-hidden
      className={cn(
        "grid shrink-0 [--tile-fill:var(--background)] transition-[grid-template-columns,opacity] duration-150 ease-(--ease-standard) motion-reduce:transition-none",
        open ? "grid-cols-[0fr] opacity-0" : "grid-cols-[1fr] opacity-100",
        instant && "transition-none",
      )}
    >
      <span className="min-w-0 overflow-hidden">
        {/* The padding keeps the badges that hang off each mark inside the clip. */}
        <span className="flex w-max items-center py-1.5 pr-1.5 pl-2.5">
          {entries.slice(0, shown).map((entry, index) => (
            // An earlier avatar sits on top, so its badge stays whole over the next mark.
            <span key={entry.id} style={{ zIndex: shown - index }}
              className="relative flex rounded-full bg-(--tile-fill) ring-2 ring-(--tile-fill) not-first:ml-1">
              <Avatar entry={entry} />
            </span>
          ))}
          {entries.length > shown && <span className="ml-2.5 font-mono text-xs tabular-nums text-muted">+{entries.length - shown}</span>}
        </span>
      </span>
    </span>
  );
}

function AttentionWords({ needsYou, failed }: { readonly needsYou: number; readonly failed: number }) {
  if (needsYou === 0 && failed === 0) return null;
  return (
    <span data-fixed className="flex shrink-0 items-center gap-2.5 pl-2 text-sm font-medium whitespace-nowrap">
      {needsYou > 0 && <span className={STATUS_LABEL_TEXT_CLASS.attention}>{needsYou} needs you</span>}
      {failed > 0 && <span className={STATUS_LABEL_TEXT_CLASS.error}>{failed} failed</span>}
    </span>
  );
}

/**
 * The one row that heads a group of two or more subagents, and the whole row toggles the group.
 * Collapsed it carries avatars in start order, up to a cap and then "+N", so a closed group still shows who is doing what; expanded the
 * tiles show that, so the avatars go. Words appear only for what needs the user. The time and chevron end the row and never wrap.
 */
export function SubagentGroupHeader({ entries, open, now, instant, panelId, onToggle }: SubagentGroupHeaderProps) {
  const ref = useRef<HTMLButtonElement>(null);
  const { needsYou, failed } = subagentOverviewCounts(entries);
  const time = groupElapsed(entries, now, useStamp());
  const shown = useAvatarCount(ref, entries.length, `${needsYou}:${failed}`);
  return (
    <button
      ref={ref}
      type="button"
      aria-expanded={open}
      aria-controls={panelId}
      aria-label={headerName(entries, time)}
      onClick={(event) => onToggle(!open, event.detail === 0)}
      className={cn(
        "flex h-8 w-full items-center rounded-lg pr-2 text-left text-sm text-muted outline-none",
        "transition-colors duration-(--duration-fast) hover:text-ink motion-reduce:transition-none",
        "focus-visible:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus",
      )}
    >
      <Avatars entries={entries} shown={shown} open={open} instant={instant} />
      {/* Open, the avatars give way to the tiles, so the word keeps the row named. */}
      {open && <span data-fixed className="shrink-0">Subagents</span>}
      <AttentionWords needsYou={needsYou} failed={failed} />
      <span data-fixed className="ml-auto w-12 shrink-0 text-right font-mono text-xs tabular-nums whitespace-nowrap">{time}</span>
      <span data-fixed className="flex shrink-0 pl-0.5">
        <ChevronRight
          aria-hidden
          className={cn(
            "size-3.5 transition-transform duration-(--duration-standard) ease-(--ease-standard) motion-reduce:transition-none",
            instant && "transition-none",
            open && "rotate-90",
          )}
        />
      </span>
    </button>
  );
}
