import { useSubagentRoster } from "@/features/subagents/state/subagentRosterStore";
import { useNow } from "@/features/subagents/live-duration";
import { subagentOverviewCounts } from "@/features/subagents/subagent-status";
import { formatSubagentDisplayName } from "@mcode/contracts/models/tool-call-record";
import { isLiveSubagentStatus, type SubagentRosterEntry } from "@mcode/contracts/models/subagent-roster";
import { Button } from "@/components/ui/button";
import type { ToolCall } from "@/transport/types";
import { useSubagentThreadId } from "./subagent-provider";
import { SubagentTile, type SubagentTileView } from "./SubagentTile";
import type { SubagentActivity, SubagentRosterTarget } from "./types";

interface SubagentRowProps {
  participants: readonly ToolCall[];
  /** Opens the selected canonical child through the composition root. */
  onSubagentSelect?: (id: string, target: SubagentRosterTarget) => void;
  /** Opens the owning thread's Subagents roster for aggregate activity. */
  onOpenSubagents?: (target: SubagentRosterTarget) => void;
  /** Contiguous sibling Agent calls sharing one parent timeline unit. */
  activities?: readonly SubagentActivity[];
}

/** A tile's view with the key of the call it stands for. */
type KeyedTileView = SubagentTileView & { key: string };

const VISIBLE_CHIPS = 2;

function remainingLabel(entries: readonly SubagentRosterEntry[]): string {
  const counts = subagentOverviewCounts(entries);
  const active = counts.needsYou + counts.running;
  const done = counts.failed + counts.finished;
  return [active > 0 ? `+${active} working` : "", done > 0 ? `${active > 0 ? "" : "+"}${done} finished` : ""].filter(Boolean).join(", ");
}

function entryForCall(entries: readonly SubagentRosterEntry[], call: ToolCall): SubagentRosterEntry | undefined {
  return entries.find((entry) => entry.sourceToolCallId === call.id)
    ?? entries.find((entry) => entry.sourceToolCallId === call.parentToolCallId);
}

function participantTitle(participant: ToolCall): string {
  const task = participant.subagentPresentation?.task;
  return task ? formatSubagentDisplayName(task) : participant.subagentPresentation?.displayName ?? "Subagent";
}

function subagentTileView(participant: ToolCall, entry: SubagentRosterEntry | undefined): KeyedTileView {
  return entry
    ? { kind: "resolved", key: participant.id, title: entry.title, entry }
    : { kind: "pending", key: participant.id, title: participantTitle(participant) };
}

function chipParticipants(participants: readonly ToolCall[], grouped: readonly SubagentActivity[] | undefined): readonly ToolCall[] {
  return grouped
    ? grouped.map((activity) => activity.participants.at(-1) ?? activity.toolCall)
    : participants;
}

function OverflowChip({ entries, onOpenSubagents }: { entries: readonly SubagentRosterEntry[]; onOpenSubagents: SubagentRowProps["onOpenSubagents"] }) {
  const label = remainingLabel(entries);
  if (!label) return null;
  const target: SubagentRosterTarget = entries.some((entry) => isLiveSubagentStatus(entry.status)) ? "active" : "finished";
  return (
    <Button
      type="button"
      variant="ghost"
      size="compact"
      onClick={() => onOpenSubagents?.(target)}
      className="h-7 rounded-full border-border px-2.5 text-xs text-muted hover:bg-hover/30"
      aria-label={`Open full Subagents roster, ${label}`}
    >
      {label}
    </Button>
  );
}

/** Renders a turn's subagents as tiles whose words come from the thread's roster, one per line. */
export function SubagentRow({
  participants,
  onSubagentSelect,
  onOpenSubagents,
  activities,
}: SubagentRowProps) {
  const entries = useSubagentRoster(useSubagentThreadId())?.entries ?? [];
  const grouped = activities && activities.length > 1 ? activities : undefined;
  const tiles = chipParticipants(participants, grouped)
    .slice(0, VISIBLE_CHIPS)
    .map((participant) => subagentTileView(participant, entryForCall(entries, participant)));
  const remainingEntries = (grouped?.slice(VISIBLE_CHIPS) ?? []).flatMap((activity) => {
    const entry = entryForCall(entries, activity.toolCall);
    return entry ? [entry] : [];
  });
  const now = useNow(tiles.some((view) => view.kind === "resolved" && isLiveSubagentStatus(view.entry.status)));

  return (
    <div className="flex min-w-0 max-w-full flex-col items-stretch gap-1.5">
      {tiles.map(({ key, ...view }) => (
        <SubagentTile key={key} view={view} now={now} onSelect={onSubagentSelect} />
      ))}
      <OverflowChip entries={remainingEntries} onOpenSubagents={onOpenSubagents} />
    </div>
  );
}
