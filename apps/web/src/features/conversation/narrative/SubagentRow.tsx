import { useId, useState } from "react";
import { useSubagentRoster } from "@/features/subagents/state/subagentRosterStore";
import { useNow } from "@/features/subagents/live-duration";
import { formatSubagentDisplayName } from "@mcode/contracts/models/tool-call-record";
import { isLiveSubagentStatus, type SubagentRosterEntry } from "@mcode/contracts/models/subagent-roster";
import { AnimatedCollapsible } from "@/components/ui/animated-collapsible";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";
import { cn } from "@/lib/utils";
import type { ToolCall } from "@/transport/types";
import { useStillRunningAgentIds } from "./still-running-agents";
import { useSubagentThreadId, useSubagentLiveTurn } from "./subagent-provider";
import { useBlockGlide, useBlockGlides } from "./useBlockGlides";
import { SubagentGroupHeader } from "./SubagentGroupHeader";
import { SubagentMoreTile } from "./SubagentMoreTile";
import { SubagentTile } from "./SubagentTile";
import { useSubagentDisclosure, type SubagentDisclosure } from "./subagent-disclosure";
import { hiddenSummary, layoutSubagentSlots, sortByStart, type SubagentSlot } from "./subagent-slots";
import type { SubagentActivity, SubagentRosterTarget } from "./types";

interface SubagentRowProps {
  participants: readonly ToolCall[];
  /** Opens the selected canonical child through the composition root. */
  onSubagentSelect?: (id: string, target: SubagentRosterTarget) => void;
  /** Contiguous sibling Agent calls sharing one parent timeline unit. */
  activities?: readonly SubagentActivity[];
  /** The row owner's open state, which outlives the row when the transcript virtualizes it away. */
  disclosure?: SubagentDisclosure;
}

function entryForCall(entries: readonly SubagentRosterEntry[], call: ToolCall): SubagentRosterEntry | undefined {
  return entries.find((entry) => entry.sourceToolCallId === call.id)
    ?? entries.find((entry) => entry.sourceToolCallId === call.parentToolCallId);
}

function participantTitle(participant: ToolCall): string {
  const task = participant.subagentPresentation?.task;
  return task ? formatSubagentDisplayName(task) : participant.subagentPresentation?.displayName ?? "Subagent";
}

function subagentSlot(participant: ToolCall, entries: readonly SubagentRosterEntry[]): SubagentSlot {
  const entry = entryForCall(entries, participant);
  return entry
    ? { key: participant.id, view: { kind: "resolved", title: entry.title, entry }, rosterIndex: entries.indexOf(entry) }
    : { key: participant.id, view: { kind: "pending", title: participantTitle(participant) }, rosterIndex: undefined };
}

function chipParticipants(participants: readonly ToolCall[], grouped: readonly SubagentActivity[] | undefined): readonly ToolCall[] {
  return grouped
    ? grouped.map((activity) => activity.participants.at(-1) ?? activity.toolCall)
    : participants;
}

/**
 * One slot per agent: two calls of the same lineage resolve to one roster entry and are one agent. An agent that
 * Still running holds is left out, so it shows once, and in the log only after its tile has left.
 */
function turnSlots(calls: readonly ToolCall[], entries: readonly SubagentRosterEntry[], outlived: ReadonlySet<string>): SubagentSlot[] {
  const seen = new Set<string>();
  return calls.map((call) => subagentSlot(call, entries)).filter((slot) => {
    if (slot.view.kind === "pending") return true;
    if (outlived.has(slot.view.entry.id)) return false;
    if (seen.has(slot.view.entry.id)) return false;
    seen.add(slot.view.entry.id);
    return true;
  });
}

function resolvedEntries(slots: readonly SubagentSlot[]): SubagentRosterEntry[] {
  return slots.flatMap((slot) => slot.view.kind === "resolved" ? [slot.view.entry] : []);
}

function GlidingTile({ slot, now, onSelect, pending }: {
  slot: SubagentSlot;
  now: number;
  onSelect: SubagentRowProps["onSubagentSelect"];
  pending: Map<string, number>;
}) {
  const { gliding, startedAt } = useBlockGlide(slot.key, pending);
  const reducedMotion = usePrefersReducedMotion();
  return <div className={cn("min-w-0", gliding && !reducedMotion && "animate-block-glide")}
    style={gliding ? { animationDelay: `-${Math.max(0, Date.now() - (startedAt ?? 0))}ms` } : undefined}>
    <SubagentTile view={slot.view} now={now} onSelect={onSelect} />
  </div>;
}

function tilesOf(slots: readonly SubagentSlot[], now: number, onSelect: SubagentRowProps["onSubagentSelect"], pending: Map<string, number>) {
  return slots.map((slot) => <GlidingTile key={slot.key} slot={slot} now={now} onSelect={onSelect} pending={pending} />);
}

/** A group is open while any agent works or waits on the user, and shut once all have settled, unless the user chose. */
function defaultGroupOpen(entries: readonly SubagentRosterEntry[]): boolean {
  return entries.length === 0 || entries.some((entry) => isLiveSubagentStatus(entry.status));
}

function SubagentGroup({ slots, now, disclosure, onSelect, pending }: {
  readonly slots: readonly SubagentSlot[];
  readonly now: number;
  readonly disclosure: SubagentDisclosure;
  readonly onSelect: SubagentRowProps["onSubagentSelect"];
  readonly pending: Map<string, number>;
}) {
  const panelId = useId();
  // A keyboard toggle skips the motion; the flag stays until the next toggle, as on the other disclosure rows.
  const [instant, setInstant] = useState(false);
  const entries = resolvedEntries(sortByStart(slots));
  const open = disclosure.groupOpen ?? defaultGroupOpen(entries);
  const { visible, hidden } = layoutSubagentSlots(slots);
  const expanded = disclosure.moreOpen && hidden.length > 0;
  return (
    <div className="flex min-w-0 max-w-full flex-col items-stretch">
      <SubagentGroupHeader
        entries={entries} open={open} now={now} instant={instant} panelId={panelId}
        onToggle={(next, keyboard) => { setInstant(keyboard); disclosure.onGroupChange(next); }}
      />
      <AnimatedCollapsible open={open} instant={instant}>
        <div id={panelId} className="mt-0.5 flex min-w-0 flex-col items-stretch gap-1.5">
          {tilesOf(expanded ? sortByStart(slots) : visible, now, onSelect, pending)}
          {hidden.length > 0 && <SubagentMoreTile summary={hiddenSummary(hidden)} open={expanded} onToggle={disclosure.onMoreToggle} />}
        </div>
      </AnimatedCollapsible>
    </div>
  );
}

/**
 * Renders a turn's subagents with words from the thread's roster. One agent is its tile alone; two or more sit
 * in a group under one header row, in start order, with the agents past the cap behind a "+N" tile.
 */
export function SubagentRow({ participants, onSubagentSelect, activities, disclosure: owned }: SubagentRowProps) {
  const entries = useSubagentRoster(useSubagentThreadId())?.entries ?? [];
  const grouped = activities && activities.length > 1 ? activities : undefined;
  const slots = turnSlots(chipParticipants(participants, grouped), entries, useStillRunningAgentIds());
  const now = useNow(resolvedEntries(slots).some((entry) => isLiveSubagentStatus(entry.status)));
  const disclosure = useSubagentDisclosure(owned);
  const isLive = useSubagentLiveTurn();
  const reducedMotion = usePrefersReducedMotion();
  const pending = useBlockGlides(slots.map((slot) => slot.key), isLive && !reducedMotion);
  if (slots.length === 0) return null;
  if (slots.length === 1) return <div className="flex min-w-0 max-w-full flex-col">{tilesOf(slots, now, onSubagentSelect, pending)}</div>;
  return <SubagentGroup slots={slots} now={now} disclosure={disclosure} onSelect={onSubagentSelect} pending={pending} />;
}
