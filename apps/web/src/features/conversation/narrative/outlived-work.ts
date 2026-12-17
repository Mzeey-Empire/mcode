import { isLiveSubagentStatus, type SubagentRosterEntry } from "@mcode/contracts/models/subagent-roster";
import type { BackgroundCommand } from "@mcode/contracts/models/tool-call-record";

/** An agent or background command that was still running when its turn's answer arrived. */
export type OutlivedMember =
  | { readonly kind: "agent"; /** The roster entry id. */ readonly id: string; readonly startedAt: string }
  | { readonly kind: "command"; /** The command's tool call id. */ readonly id: string; readonly startedAt: string; readonly label: string };

/**
 * How far a leaving tile has gone: `fade` is the opacity beat, `close` the row closing up. `cut` is both at once, with
 * no motion: the tile is gone in the frame it is set, for a tile that must not move text that landed below it.
 */
export type StillRunningExit = "fade" | "close" | "cut";

/**
 * A member as the Still running group draws it. `finishedAt` (epoch ms) is set once the work stopped running, whatever
 * its end status; an agent tile shows the roster's status. `exit` is set once the tile starts leaving.
 */
export type StillRunningMember = OutlivedMember & {
  readonly finishedAt?: number;
  readonly exit?: StillRunningExit;
};

/** Still running members per assistant message, in the order they arrived (by start for those that arrive together). A turn with none has no key. */
export type OutlivedByMessageId = Readonly<Record<string, readonly StillRunningMember[]>>;

/** Identity of a member across renders, shared by the agent and command namespaces. */
export function memberKey(member: OutlivedMember): string {
  return `${member.kind}:${member.id}`;
}

/** Top-level agents of one turn that still work or wait on the user. A nested agent shows under its parent, not here. */
export function liveAgentMembers(entries: readonly SubagentRosterEntry[], messageId: string): OutlivedMember[] {
  return entries
    .filter((entry) => entry.sourceMessageId === messageId && entry.parentEntryId === null && isLiveSubagentStatus(entry.status))
    .map((entry) => ({ kind: "agent", id: entry.id, startedAt: entry.startedAt }));
}

/** The commands that still run. */
export function runningCommandMembers(commands: readonly BackgroundCommand[]): OutlivedMember[] {
  return commands
    .filter((command) => command.status === "running")
    .map((command) => ({ kind: "command", id: command.toolCallId, startedAt: command.startedAt, label: command.label }));
}

/** Orders members by when they started, then by key, so tiles keep a stable place. */
export function byStart<T extends OutlivedMember>(members: readonly T[]): T[] {
  return [...members].sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt) || memberKey(a).localeCompare(memberKey(b)));
}

/** Whether two members draw the same tile. */
export function sameStillRunningMember(a: StillRunningMember, b: StillRunningMember): boolean {
  return memberKey(a) === memberKey(b) && a.startedAt === b.startedAt && a.finishedAt === b.finishedAt && a.exit === b.exit
    && (a.kind === "command" ? b.kind === "command" && a.label === b.label : true);
}

/** Whether any member of any turn still runs, so the group already names what the thread waits on. */
export function hasRunningMember(groups: OutlivedByMessageId): boolean {
  return Object.values(groups).some((members) => members.some((member) => member.finishedAt === undefined));
}

/** The roster entry ids of every agent that Still running holds, in any phase, so the log leaves them out. */
export function stillRunningAgentIds(groups: OutlivedByMessageId): ReadonlySet<string> {
  return new Set(Object.values(groups).flatMap((members) => members.flatMap((member) => member.kind === "agent" ? [member.id] : [])));
}
