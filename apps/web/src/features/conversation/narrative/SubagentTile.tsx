import { useContext } from "react";
import { isLiveSubagentStatus, type SubagentRosterEntry } from "@mcode/contracts/models/subagent-roster";
import { providerLabel, ProviderIcon } from "@/components/ui/provider-icon";
import { STATUS_LABEL_TEXT_CLASS } from "@/components/ui/status-mark";
import { TooltipTrigger } from "@/components/ui/tooltip";
import { elapsed, useStamp } from "@/features/subagents/live-duration";
import { subagentStatusLabel } from "@/features/subagents/subagent-status";
import { subagentRunLabel } from "@/features/subagents/subagent-kind";
import { SubagentStatusMark } from "@/features/subagents/SubagentStatusMark";
import { cn } from "@/lib/utils";
import { SubagentPreviewHandleContext } from "./SubagentPreview";
import type { SubagentRosterTarget } from "./types";

/** What a tile shows before the roster has an entry for its call: only the call's own title, and nothing to open. */
export type SubagentTileView =
  | { kind: "pending"; title: string }
  | { kind: "resolved"; title: string; entry: SubagentRosterEntry };

/** Props for {@link SubagentTile}. */
export interface SubagentTileProps {
  readonly view: SubagentTileView;
  /** The shared clock; a settled entry ignores it, so its time stays frozen. */
  readonly now: number;
  /** Opens the subagent, the same way the chat's other subagent affordances do. */
  readonly onSelect?: (id: string, target: SubagentRosterTarget) => void;
  /** Names every status beside the time ("Running", "Finished"), for a list whose rows must read alike whether they run or ended. */
  readonly labelStatus?: boolean;
}

// Without `labelStatus` only these two statuses need words: Needs you asks for the user, Failed explains a red badge.
const STATUS_WORD_CLASS: Partial<Record<SubagentRosterEntry["status"], string>> = {
  "needs-you": STATUS_LABEL_TEXT_CLASS.attention,
  failed: STATUS_LABEL_TEXT_CLASS.error,
};

// The badge's cutout ring is the tile's own fill, so it follows hover and the Needs you tint.
const REST_LOOK = "border-border hover:border-[color-mix(in_oklch,var(--control-border),var(--ink)_12%)] "
  + "[--tile-fill:var(--background)] hover:[--tile-fill:var(--hover-solid)]";
// The inset ring thickens the border to 2px without changing the tile's size.
const NEEDS_YOU_LOOK = "border-primary shadow-[inset_0_0_0_1px_var(--primary)] "
  + "[--tile-fill:color-mix(in_srgb,var(--primary)_7%,var(--background))] "
  + "hover:[--tile-fill:color-mix(in_srgb,var(--primary)_12%,var(--background))]";

/** Line 2: what a live agent is doing, or what a settled agent reported. The roster never sets both. */
function secondLine(entry: SubagentRosterEntry): string | null {
  return entry.latestStep ?? entry.resultSummary;
}

function accessibleName(entry: SubagentRosterEntry, time: string | null): string {
  return [
    entry.title, subagentStatusLabel(entry.status), providerLabel(entry.provider),
    subagentRunLabel(entry), time, secondLine(entry),
  ].filter(Boolean).join(", ");
}

/** A subagent's provider mark with its status badge; the badge's cutout ring follows `--tile-fill`. */
export function Avatar({ entry }: { readonly entry: SubagentRosterEntry }) {
  return (
    <span className="relative flex size-6 shrink-0 items-center justify-center">
      {/* 20px inside the 24px box: Claude's spark fills its whole box, while the terminal mark on a command tile draws about 20px of its own. */}
      <ProviderIcon provider={entry.provider} size={20} />
      <span className="absolute -right-1.5 -bottom-1.5 flex size-4 items-center justify-center rounded-full bg-(--tile-fill) transition-colors duration-(--duration-fast) motion-reduce:transition-none">
        <SubagentStatusMark status={entry.status} badge />
      </span>
    </span>
  );
}

function TileCluster({ entry, time, labelStatus }: { readonly entry: SubagentRosterEntry; readonly time: string | null; readonly labelStatus: boolean }) {
  const word = STATUS_WORD_CLASS[entry.status] ?? (labelStatus ? "text-muted" : undefined);
  return (
    <span className="flex shrink-0 items-baseline gap-2.5">
      {word && <span className={cn("text-xs font-medium whitespace-nowrap", word)}>{subagentStatusLabel(entry.status)}</span>}
      {time && <span className="w-12 text-right font-mono text-xs tabular-nums text-muted">{time}</span>}
    </span>
  );
}

function tileClass(entry: SubagentRosterEntry | undefined): string {
  return cn(
    "flex w-full min-w-0 items-center gap-2.5 rounded-lg border bg-(--tile-fill) px-3 py-2 text-left outline-none",
    "transition-colors duration-(--duration-fast) motion-reduce:transition-none",
    "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus",
    entry?.status === "needs-you" ? NEEDS_YOU_LOOK : REST_LOOK,
  );
}

function TileText({ title, entry, time, labelStatus }: { readonly title: string; readonly entry: SubagentRosterEntry | undefined; readonly time: string | null; readonly labelStatus: boolean }) {
  const line = entry ? secondLine(entry) : null;
  return (
    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
      <span className="flex min-w-0 items-baseline gap-2">
        <span className="min-w-0 flex-1 text-fade text-sm font-medium text-ink">{title}</span>
        {entry && <TileCluster entry={entry} time={time} labelStatus={labelStatus} />}
      </span>
      {line && <span className="block text-fade text-xs text-muted">{line}</span>}
    </span>
  );
}

/**
 * One subagent as a tile: provider mark with a status badge, title, a right cluster, and the agent's latest step
 * while it works or its result once it has ended. The whole tile is the button that opens the subagent, so it carries no Stop or Open of its own.
 */
export function SubagentTile({ view, now, onSelect, labelStatus = false }: SubagentTileProps) {
  const entry = view.kind === "resolved" ? view.entry : undefined;
  const stamp = useStamp();
  const time = entry ? elapsed(entry, now, stamp) : null;
  const handle = useContext(SubagentPreviewHandleContext);
  const open = () => {
    if (entry) onSelect?.(entry.id, isLiveSubagentStatus(entry.status) ? "active" : "finished");
  };
  const button = (
    <button type="button" disabled={!entry} onClick={open}
      aria-label={entry ? accessibleName(entry, time) : undefined} className={tileClass(entry)}>
      {entry && <Avatar entry={entry} />}
      <TileText title={view.title} entry={entry} time={time} labelStatus={labelStatus} />
    </button>
  );
  return (
    <span className="flex min-w-0">
      {entry && handle ? <TooltipTrigger handle={handle} payload={entry} render={button} /> : button}
      <span role="status" className="sr-only">{entry ? subagentStatusLabel(entry.status) : ""}</span>
    </span>
  );
}
