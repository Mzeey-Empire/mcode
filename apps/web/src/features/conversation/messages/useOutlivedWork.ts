import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
  /** Whether the running turn's answer row shows text below the work, which then must not move it. */
  readonly liveAnswer?: boolean;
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

function runningMessageIds(input: OutlivedWorkInput): Set<string> {
  const running = new Set(input.runningTurnMessageIds);
  if (input.runningTurnMessageId) running.add(input.runningTurnMessageId);
  return running;
}

/**
 * The answer that sits under the work outlived by an older one: the live answer from the moment its row shows text,
 * then the newest settled one. It changes when text first lands below the work, when a turn settles, and when a thread's
 * answer arrives already settled, which are the moments the rows under the work change.
 */
function landedAnswer(input: OutlivedWorkInput): string | undefined {
  if (input.liveAnswer) return `live:${input.runningTurnMessageId ?? ""}`;
  const running = runningMessageIds(input);
  for (let index = input.messages.length - 1; index >= 0; index -= 1) {
    const message = input.messages[index];
    if (message.role === "assistant" && !running.has(message.id)) return message.id;
  }
  return undefined;
}

function liveWork(input: OutlivedWorkInput, entries: Parameters<typeof liveAgentMembers>[0], commands: Parameters<typeof runningCommandMembers>[0]): LiveWork {
  const runningMessages = runningMessageIds(input);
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
type Dropping = Set<string>;
type Patch = (key: string, change: Partial<Retained> | null) => void;

function clearTimers(timers: Timers, key: string): void {
  timers.get(key)?.forEach((id) => window.clearTimeout(id));
  timers.delete(key);
}

/**
 * Schedules the exit of one finished tile after `hold`. Reduced motion keeps this timeline: the tile's classes make
 * each beat instant, and the owner still sees the exit begin, which is when focus must move off the tile.
 *
 * Each beat is timed from the one before it firing, not from the start. A busy main thread (a continuation turn
 * arriving renders for a while) delays timers, and timers all set up front then fire back to back: the fade and the
 * close never paint and the row is gone in one frame. Chained, a stall only delays the next beat.
 */
function scheduleExit(timers: Timers, key: string, patch: Patch, hold: number): void {
  const ids: number[] = [];
  timers.set(key, ids);
  const after = (ms: number, run: () => void) => { ids.push(window.setTimeout(run, ms)); };
  after(hold, () => {
    patch(key, { exit: "fade" });
    after(FADE_MS, () => {
      patch(key, { exit: "close" });
      after(CLOSE_MS, () => { timers.delete(key); patch(key, null); });
    });
  });
}

/**
 * Drops a cut tile once the commit that closed it has run. It stays mounted for that commit so the tile that held focus
 * can hand it on: an inert element drops focus, and an unmounted one gives it nowhere to go.
 */
function scheduleDrop(timers: Timers, dropping: Dropping, key: string, patch: Patch): void {
  clearTimers(timers, key);
  dropping.add(key);
  timers.set(key, [window.setTimeout(() => { timers.delete(key); dropping.delete(key); patch(key, null); }, 0)]);
}

/**
 * Ends every held tile at once, with no fade or close. A tile that closes while an answer sits below it slides the
 * text that just landed up by the tile's height, a beat after the reader saw it. Closing in the render that first paints
 * the answer puts the answer where it will rest.
 */
function cutAll(current: ReadonlyMap<string, Retained>): ReadonlyMap<string, Retained> {
  if (current.size === 0) return current;
  return new Map([...current].map(([key, held]) => [key, held.exit === "cut" ? held : { ...held, exit: "cut" }]));
}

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
 * before it is dropped, so the transcript moves it out of Still running and into the log only after that. Agents and
 * commands share that beat, so no row vanishes ahead of another that finished the same way. A tile still held when a
 * newer answer lands below it is cut at once instead, see {@link cutAll}. Members keep the order they arrived in, so a row never moves when another one joins. The phase of each member is kept by key, so a roster or command list that redelivers it changes nothing.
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
    // Work that ends under an answer already showing leaves with no glide, for the same reason a held tile is cut.
    setRetained((current) => {
      const held = holdEnded(current, previous, live, Date.now());
      return input.liveAnswer ? cutAll(held) : held;
    });
  }
  // Text landing below the group (the live answer's first chunk, or an answer that settles or arrives settled) ends a
  // tile still held in this render, so the text first paints where it will rest and not a commit before the tile goes.
  const answerId = landedAnswer(input);
  const [landedAnswerId, setLandedAnswerId] = useState(answerId);
  if (landedAnswerId !== answerId) {
    setLandedAnswerId(answerId);
    setRetained(cutAll);
  }
  const timers = useRef<Timers>(new Map());
  const dropping = useRef<Dropping>(new Set());

  useLayoutEffect(() => {
    const patch: Patch = (key, change) => setRetained((current) => {
      const next = new Map(current);
      const held = next.get(key);
      if (change === null) next.delete(key);
      else if (held) next.set(key, { ...held, ...change });
      return next;
    });
    for (const key of timers.current.keys()) {
      if (!retained.has(key)) { clearTimers(timers.current, key); dropping.current.delete(key); }
    }
    for (const [key, held] of retained) {
      if (held.exit === "cut") {
        if (!dropping.current.has(key)) scheduleDrop(timers.current, dropping.current, key, patch);
      } else if (!timers.current.has(key)) {
        scheduleExit(timers.current, key, patch, FINISHED_HOLD_MS);
      }
    }
  }, [retained]);

  useEffect(() => {
    const pending = timers.current;
    return () => { for (const key of pending.keys()) clearTimers(pending, key); };
  }, []);

  const arrivals = useRef<Arrivals>({ ranks: new Map(), next: 0 });
  return useMemo(() => groupByMessage(live, retained, arrivals.current), [live, retained]);
}
