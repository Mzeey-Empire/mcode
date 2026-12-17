import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { delegatedTaskRosterEntryId } from "@mcode/contracts/models/subagent-roster";
import type { Message, ToolCall } from "@/transport/types";
import { commandsOf, useBackgroundCommandLoad } from "@/features/background-commands/backgroundCommandStore";
import { useSubagentRoster } from "@/features/subagents/state/subagentRosterStore";
import {
  byStart, liveAgentMembers, memberKey, runningCommandMembers, sameStillRunningMember,
  type OutlivedByMessageId, type OutlivedMember, type StillRunningExit, type StillRunningMember,
} from "../narrative/outlived-work";
import type { PersistedNarrativeRecordsByMessage } from "./virtual-items";

/** How long a finished tile reads Finished before it starts to leave. */
export const FINISHED_HOLD_MS = 1_500;
/** The opacity beat of a leaving tile. */
export const FADE_MS = 180;
/** The row closing up after the fade. */
export const CLOSE_MS = 200;

/** What decides which work outlived which answer. */
export interface OutlivedWorkInput {
  readonly threadId: string | null | undefined;
  readonly messages: readonly Message[];
  /** The message whose turn still runs. Its work stays in the log until the answer settles. */
  readonly runningTurnMessageId: string | undefined;
  /** Every message referenced by the active canonical turn, including its staged anchors. */
  readonly runningTurnMessageIds?: readonly string[];
  /** Saved calls per message, which say what turn a background command belongs to. */
  readonly persistedNarrativeByMessage: PersistedNarrativeRecordsByMessage;
  /** The current turn's live calls, for a settled turn whose records have not loaded. */
  readonly currentTurn: { readonly messageId: string; readonly toolCalls: readonly ToolCall[] } | undefined;
}

interface Located { readonly messageId: string; readonly member: OutlivedMember }
type LiveWork = ReadonlyMap<string, Located>;

interface Retained extends Located {
  readonly finishedAt: number;
  readonly exit?: StillRunningExit;
}

function toolCallOwners(input: OutlivedWorkInput): Map<string, string> {
  const owners = new Map<string, string>();
  for (const [messageId, records] of Object.entries(input.persistedNarrativeByMessage)) {
    for (const tool of records?.tools ?? []) owners.set(tool.id, messageId);
  }
  for (const call of input.currentTurn?.toolCalls ?? []) owners.set(call.id, input.currentTurn!.messageId);
  return owners;
}

function liveWork(input: OutlivedWorkInput, entries: Parameters<typeof liveAgentMembers>[0], commands: Parameters<typeof runningCommandMembers>[0]): LiveWork {
  const runningMessages = new Set(input.runningTurnMessageIds);
  if (input.runningTurnMessageId) runningMessages.add(input.runningTurnMessageId);
  const settled = new Set(input.messages
    .filter((message) => message.role === "assistant" && !runningMessages.has(message.id))
    .map((message) => message.id));
  const live = new Map<string, Located>();
  const add = (messageId: string, member: OutlivedMember) => live.set(memberKey(member), { messageId, member });
  for (const messageId of settled) liveAgentMembers(entries, messageId).forEach((member) => add(messageId, member));
  const running = runningCommandMembers(commands);
  if (running.length === 0) return live;
  const owners = toolCallOwners(input);
  for (const member of running) {
    const owner = owners.get(member.id);
    if (owner !== undefined && settled.has(owner)) add(owner, member);
  }
  return live;
}

/** Wake statuses that say the child's work ended. `needs_input` and `setup_blocked` mean it still waits. */
const ENDED_NOTICE_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "cancelled", "interrupted", "denied"]);

/**
 * Roster entry ids of delegated children whose result already reached the transcript as a wake-up. The wake is
 * the first thing a reader sees of the end, because the roster refresh follows it by a push and a fetch.
 */
function reportedEntryIds(messages: readonly Message[]): ReadonlySet<string> {
  const reported = new Set<string>();
  for (const message of messages) {
    if (message.systemNotice?.kind !== "delegated-task") continue;
    for (const task of message.systemNotice.delegatedTasks ?? []) {
      if (ENDED_NOTICE_STATUSES.has(task.status)) reported.add(delegatedTaskRosterEntryId(task.taskId));
    }
  }
  return reported;
}

function sameLiveWork(a: LiveWork, b: LiveWork): boolean {
  return a.size === b.size && [...a].every(([key, located]) => {
    const other = b.get(key);
    return other !== undefined && other.messageId === located.messageId && sameStillRunningMember(located.member, other.member);
  });
}

/** Keeps the previous value while `same` says nothing changed, so a roster tick that changes no tile does not re-project the transcript. */
function useStableValue<T>(value: T, same: (a: T, b: T) => boolean): T {
  const [stable, setStable] = useState(value);
  if (stable === value || same(stable, value)) return stable;
  setStable(value);
  return value;
}

type Timers = Map<string, number[]>;
type Patch = (key: string, change: Partial<Retained> | null) => void;

function clearTimers(timers: Timers, key: string): void {
  timers.get(key)?.forEach((id) => window.clearTimeout(id));
  timers.delete(key);
}

/**
 * Schedules the exit of one finished tile after `hold`. Reduced motion keeps this timeline: the tile's classes make
 * each beat instant, and the owner still sees the exit begin, which is when focus must move off the tile.
 */
function scheduleExit(timers: Timers, key: string, patch: Patch, hold: number): void {
  const at = (ms: number, run: () => void) => window.setTimeout(run, ms);
  timers.set(key, [
    at(hold, () => patch(key, { exit: "fade" })),
    at(hold + FADE_MS, () => patch(key, { exit: "close" })),
    at(hold + FADE_MS + CLOSE_MS, () => { timers.delete(key); patch(key, null); }),
  ]);
}

const isReported = (held: Retained, reported: ReadonlySet<string>): boolean =>
  held.member.kind === "agent" && reported.has(held.member.id);

/**
 * Holds work that just left `live` and releases work that came back. It runs during render, so the member is never
 * absent from a committed render: a missing member would unmount its tile and drop keyboard focus.
 */
function holdEnded(current: ReadonlyMap<string, Retained>, before: LiveWork, live: LiveWork, now: number): ReadonlyMap<string, Retained> {
  const next = new Map(current);
  for (const key of current.keys()) if (live.has(key)) next.delete(key);
  for (const [key, located] of before) {
    if (!live.has(key) && !next.has(key)) next.set(key, { ...located, finishedAt: now });
  }
  return next;
}

/** The order members first showed up in, which Still running keeps so a tile never moves when another arrives. */
interface Arrivals { readonly ranks: Map<string, number>; next: number }

function groupByMessage(live: LiveWork, retained: ReadonlyMap<string, Retained>, arrivals: Arrivals): OutlivedByMessageId {
  const groups: Record<string, StillRunningMember[]> = {};
  const add = (messageId: string, member: StillRunningMember) => { (groups[messageId] ??= []).push(member); };
  for (const { messageId, member } of live.values()) add(messageId, member);
  for (const [key, { messageId, member, finishedAt, exit }] of retained) {
    if (!live.has(key)) add(messageId, { ...member, finishedAt, ...(exit ? { exit } : {}) });
  }
  const present = Object.values(groups).flat();
  // Members that arrive together settle by start. Later ones go below, whatever their start, so no row shifts.
  for (const member of byStart(present)) {
    const key = memberKey(member);
    if (!arrivals.ranks.has(key)) arrivals.ranks.set(key, arrivals.next++);
  }
  const keys = new Set(present.map(memberKey));
  for (const key of arrivals.ranks.keys()) if (!keys.has(key)) arrivals.ranks.delete(key);
  const rank = (member: StillRunningMember) => arrivals.ranks.get(memberKey(member))!;
  return Object.fromEntries(Object.entries(groups).map(([messageId, members]) => [messageId, members.sort((a, b) => rank(a) - rank(b))]));
}

/**
 * The work each settled answer outlived: its subagents that still run or wait on the user, and its background commands
 * that still run. A member that finishes stays listed, marked finished, for the hold, then fades and closes up
 * before it is dropped, so the transcript moves it out of Still running and into the log only after that. A child
 * whose result already shows as a wake-up skips the hold, because the Finished beat would sit beside its result.
 * Members keep the order they arrived in, so a row never moves when another one joins. The phase of each member is kept by key, so a roster or command list that redelivers it changes nothing.
 */
export function useOutlivedWork(input: OutlivedWorkInput): OutlivedByMessageId {
  const roster = useSubagentRoster(input.threadId ?? undefined);
  const load = useBackgroundCommandLoad(input.threadId ?? "");
  const entries = roster?.entries;
  const commands = commandsOf(load);
  const live = useStableValue(
    liveWork(input, entries ?? [], commands ?? []),
    sameLiveWork,
  );
  const [retained, setRetained] = useState<ReadonlyMap<string, Retained>>(new Map());
  const [previous, setPrevious] = useState(live);
  if (previous !== live) {
    setPrevious(live);
    setRetained((current) => holdEnded(current, previous, live, Date.now()));
  }
  const timers = useRef<Timers>(new Map());
  const hurried = useRef<Set<string>>(new Set());
  const reported = useMemo(() => reportedEntryIds(input.messages), [input.messages]);

  useLayoutEffect(() => {
    const patch: Patch = (key, change) => setRetained((current) => {
      const next = new Map(current);
      const held = next.get(key);
      if (change === null) next.delete(key);
      else if (held) next.set(key, { ...held, ...change });
      return next;
    });
    for (const key of [...timers.current.keys()]) {
      if (!retained.has(key)) { clearTimers(timers.current, key); hurried.current.delete(key); }
    }
    for (const [key, held] of retained) {
      const quick = isReported(held, reported);
      // A result that lands during the hold cuts it short, unless the tile already started to leave.
      if (timers.current.has(key) && !(quick && !hurried.current.has(key) && held.exit === undefined)) continue;
      clearTimers(timers.current, key);
      if (quick) hurried.current.add(key);
      scheduleExit(timers.current, key, patch, quick ? 0 : FINISHED_HOLD_MS);
    }
  }, [retained, reported]);

  useEffect(() => {
    const pending = timers.current;
    return () => { for (const key of pending.keys()) clearTimers(pending, key); };
  }, []);

  const arrivals = useRef<Arrivals>({ ranks: new Map(), next: 0 });
  return useMemo(() => groupByMessage(live, retained, arrivals.current), [live, retained]);
}
