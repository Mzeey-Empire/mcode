import { z } from "zod";
import { lazySchema } from "../utils/lazySchema.js";

/** GitHub's own verdict on one stack member, reduced to what the stack's merge decision needs. */
export const PullRequestStackMemberReadinessSchema = z.enum(["ready", "blocked", "unknown"]);

/** One pull request in a GitHub stack, as GitHub reports it. */
export const PullRequestStackMemberSchema = lazySchema(() => z.object({
  number: z.number().int().positive().max(2_147_483_647),
  state: z.enum(["open", "closed", "merged"]),
  draft: z.boolean(),
  readiness: PullRequestStackMemberReadinessSchema,
}).strict());

/** One pull request in a GitHub stack, as GitHub reports it. */
export type PullRequestStackMember = z.infer<ReturnType<typeof PullRequestStackMemberSchema>>;

/**
 * The stack GitHub says a pull request belongs to, read from its read-only GraphQL `stack` field. Members run
 * from the bottom of the stack to the top and all live in the pull request's own repository.
 */
export const PullRequestStackMembershipSchema = lazySchema(() => z.object({
  number: z.number().int().positive().max(2_147_483_647),
  baseRefName: z.string().max(256),
  members: z.array(PullRequestStackMemberSchema()).min(1).max(100),
}).strict());

/** The stack GitHub says a pull request belongs to. */
export type PullRequestStackMembership = z.infer<ReturnType<typeof PullRequestStackMembershipSchema>>;

/** The facts about one pull request that decide whether it sits on another pull request's branch. */
export interface StackCandidate {
  readonly number: number;
  /** Base repository, `owner/name`. */
  readonly repository?: string | null;
  readonly state: "open" | "draft" | "merged" | "closed" | "unresolved";
  /** Repository the head branch lives in, which differs from `repository` for a fork. */
  readonly headRepository?: string | null;
  readonly headBranch?: string | null;
  readonly baseBranch?: string | null;
}

/** GitHub's membership for each pull request it knows to be in a stack, keyed by pull request number. */
export type StackMemberships = ReadonlyMap<number, PullRequestStackMembership>;

/** Where a stack's order came from. */
export type PullRequestStackSource = "github" | "derived";

/** One pull request in a stack. */
export interface StackEntry {
  readonly number: number;
  readonly state: "open" | "draft" | "merged" | "closed";
  /** The thread links this pull request; a GitHub stack can name members the thread does not link. */
  readonly linked: boolean;
  /** GitHub's merge verdict for the member, known only for a GitHub stack. */
  readonly readiness: "ready" | "blocked" | "unknown" | null;
}

/** Pull requests that depend on one another, bottom first. */
export interface PullRequestStack {
  readonly source: PullRequestStackSource;
  /** GitHub's stack number, null for a stack derived from branches. */
  readonly githubNumber: number | null;
  readonly entries: readonly StackEntry[];
}

const LIVE_STATES: ReadonlySet<StackEntry["state"]> = new Set(["open", "draft"]);

function isLive(entry: Pick<StackEntry, "state">): boolean {
  return LIVE_STATES.has(entry.state);
}

function refKey(repository: string, branch: string): string {
  return `${repository.toLowerCase()}\0${branch}`;
}

function sameRepository(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

interface RefsKnown extends StackCandidate {
  readonly state: "open" | "draft" | "merged";
  readonly repository: string;
  readonly headRepository: string;
  readonly headBranch: string;
  readonly baseBranch: string;
}

function refsKnown(pr: StackCandidate): pr is RefsKnown {
  return pr.state !== "closed" && pr.state !== "unresolved"
    && !!pr.repository && !!pr.headRepository && !!pr.headBranch && !!pr.baseBranch;
}

/** The pull requests whose head branch is the one `child` targets, within the child's own repository. */
function parentCandidates(child: RefsKnown, pool: readonly RefsKnown[]): RefsKnown[] {
  const wanted = refKey(child.repository, child.baseBranch);
  return pool.filter((candidate) =>
    candidate.number !== child.number
    && sameRepository(candidate.repository, child.repository)
    && refKey(candidate.headRepository, candidate.headBranch) === wanted);
}

class Groups {
  private readonly parentOf = new Map<number, number>();

  constructor(numbers: readonly number[]) {
    for (const number of numbers) this.parentOf.set(number, number);
  }

  find(number: number): number {
    let root = number;
    while (this.parentOf.get(root) !== root) root = this.parentOf.get(root) as number;
    return root;
  }

  join(a: number, b: number): void {
    this.parentOf.set(this.find(a), this.find(b));
  }
}

function chainOf(members: readonly number[], baseOf: ReadonlyMap<number, number>): number[] | null {
  const childOf = new Map<number, number>();
  for (const member of members) {
    const base = baseOf.get(member);
    if (base === undefined) continue;
    // Two pull requests on one branch make a fork, not a stack.
    if (childOf.has(base)) return null;
    childOf.set(base, member);
  }
  const roots = members.filter((member) => !baseOf.has(member));
  if (roots.length !== 1) return null;
  const chain = [roots[0] as number];
  for (let next = childOf.get(chain[0] as number); next !== undefined; next = childOf.get(next)) {
    chain.push(next);
  }
  return chain.length === members.length ? chain : null;
}

interface BranchGroups {
  /** Members of each group of pull requests tied together by a shared branch. */
  readonly members: ReadonlyMap<number, number[]>;
  /** The single pull request each one sits on; absent when it has no base or an ambiguous one. */
  readonly baseOf: ReadonlyMap<number, number>;
  /** Groups holding a pull request with two possible bases. */
  readonly ambiguous: ReadonlySet<number>;
}

function groupByBranch(pool: readonly RefsKnown[]): BranchGroups {
  const groups = new Groups(pool.map((pr) => pr.number));
  const baseOf = new Map<number, number>();
  const ambiguousChildren: number[] = [];
  for (const child of pool) {
    const candidates = parentCandidates(child, pool);
    for (const candidate of candidates) groups.join(child.number, candidate.number);
    if (candidates.length > 1) ambiguousChildren.push(child.number);
    else if (candidates[0]) baseOf.set(child.number, candidates[0].number);
  }
  const members = new Map<number, number[]>();
  for (const pr of pool) {
    const group = groups.find(pr.number);
    members.set(group, [...(members.get(group) ?? []), pr.number]);
  }
  return { members, baseOf, ambiguous: new Set(ambiguousChildren.map((number) => groups.find(number))) };
}

/**
 * Chains of pull requests that sit on one another's branches, from complete refs. A pull request sits on another
 * when its base ref (repository and branch) is the other's head ref. A pull request with two possible bases, a fork
 * of two pull requests on one branch, and a loop all stay flat, and so does every pull request tied to them,
 * because a wrong chain would send a merge somewhere the user did not look.
 */
function deriveFromBranches(prs: readonly StackCandidate[]): PullRequestStack[] {
  const pool = prs.filter(refsKnown);
  const stateOf = new Map(pool.map((pr) => [pr.number, pr.state]));
  const { members, baseOf, ambiguous } = groupByBranch(pool);
  const stacks: PullRequestStack[] = [];
  for (const [group, numbers] of members) {
    const chain = numbers.length < 2 || ambiguous.has(group) ? null : chainOf(numbers, baseOf);
    if (!chain) continue;
    stacks.push({
      source: "derived",
      githubNumber: null,
      entries: chain.map((number) => ({ number, state: stateOf.get(number) ?? "open", linked: true, readiness: null })),
    });
  }
  return stacks;
}

function entryState(member: PullRequestStackMember): StackEntry["state"] {
  if (member.state === "open") return member.draft ? "draft" : "open";
  return member.state;
}

/** GitHub's stacks, one per stack number, kept only for pull requests the membership lists itself in. */
function deriveFromGithub(
  prs: readonly StackCandidate[],
  memberships: StackMemberships,
): { stacks: PullRequestStack[]; claimed: Set<number> } {
  const linked = new Set(prs.map((pr) => pr.number));
  const stacks = new Map<number, PullRequestStack>();
  const claimed = new Set<number>();
  for (const pr of prs) {
    const membership = memberships.get(pr.number);
    // A membership that does not list the pull request it was read for cannot be trusted to order it.
    if (!membership?.members.some((member) => member.number === pr.number)) continue;
    claimed.add(pr.number);
    if (stacks.has(membership.number)) continue;
    stacks.set(membership.number, {
      source: "github",
      githubNumber: membership.number,
      entries: membership.members.map((member) => ({
        number: member.number, state: entryState(member), linked: linked.has(member.number), readiness: member.readiness,
      })),
    });
  }
  return { stacks: [...stacks.values()].filter((stack) => stack.entries.length >= 2), claimed };
}

/**
 * Every stack among a thread's pull requests. GitHub's own membership wins where it names a pull request;
 * the rest fall back to chains derived from their branches. Never creates a link: members a thread does not
 * link are marked `linked: false`.
 */
export function deriveStacks(prs: readonly StackCandidate[], memberships: StackMemberships = new Map()): PullRequestStack[] {
  const github = deriveFromGithub(prs, memberships);
  const rest = prs.filter((pr) => !github.claimed.has(pr.number));
  return [...github.stacks, ...deriveFromBranches(rest)];
}

/** The stack a pull request belongs to, or null when it stands alone. */
export function stackContaining(stacks: readonly PullRequestStack[], number: number): PullRequestStack | null {
  return stacks.find((stack) => stack.entries.some((entry) => entry.number === number)) ?? null;
}

/** The members still to merge, bottom first. */
export function liveStackEntries(stack: PullRequestStack): StackEntry[] {
  return stack.entries.filter(isLive);
}

/** A pull request's place among the stack's unmerged members, or null for a pull request that is not one of them. */
export function stackPosition(stack: PullRequestStack, number: number): { position: number; size: number } | null {
  const live = liveStackEntries(stack);
  const index = live.findIndex((entry) => entry.number === number);
  return index < 0 || live.length < 2 ? null : { position: index + 1, size: live.length };
}

/** Which pull requests a merge covers: the one chosen with everything GitHub makes merge below it, or the whole stack. */
export type StackMergeScope = "pull-request" | "stack";

/**
 * The pull requests one stack merge takes, bottom first. GitHub merges every pull request from the lowest unmerged
 * one up to and including the one requested, so a mid-stack choice still includes everything beneath it.
 */
export function stackMergeNumbers(stack: PullRequestStack, number: number, scope: StackMergeScope): number[] {
  const live = liveStackEntries(stack);
  const index = live.findIndex((entry) => entry.number === number);
  if (index < 0) return [];
  return live.slice(0, scope === "stack" ? live.length : index + 1).map((entry) => entry.number);
}

/** One row of a list arranged by stack. */
export interface StackRow<T> {
  readonly item: T;
  /** Rows nested under their base: how many of the stack's linked pull requests sit below this one. */
  readonly depth: number;
  /** The unmerged pull request this one sits on, shown as "→ #412", or null. */
  readonly parent: number | null;
  readonly stack: PullRequestStack | null;
}

function parentNumber(stack: PullRequestStack, index: number): number | null {
  for (let at = index - 1; at >= 0; at -= 1) {
    const entry = stack.entries[at] as StackEntry;
    if (isLive(entry)) return entry.number;
  }
  return null;
}

/**
 * Arrange an already ranked list so each stack sits together, bottom first, where its best-ranked member sat.
 * Pull requests that stand alone keep their place. The overview and the list call this, so both order alike.
 */
export function arrangeByStack<T extends StackCandidate>(items: readonly T[], memberships: StackMemberships = new Map()): StackRow<T>[] {
  const stacks = deriveStacks(items, memberships);
  const byNumber = new Map(items.map((item) => [item.number, item]));
  const rows: StackRow<T>[] = [];
  const placed = new Set<number>();
  for (const item of items) {
    if (placed.has(item.number)) continue;
    const stack = stackContaining(stacks, item.number);
    if (!stack) {
      placed.add(item.number);
      rows.push({ item, depth: 0, parent: null, stack: null });
      continue;
    }
    let depth = 0;
    stack.entries.forEach((entry, index) => {
      const member = byNumber.get(entry.number);
      if (!member) return;
      placed.add(entry.number);
      rows.push({ item: member, depth, parent: parentNumber(stack, index), stack });
      depth += 1;
    });
  }
  return rows;
}
