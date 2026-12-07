import { z } from "zod";
import {
  PullRequestStackMembershipSchema,
  type PullRequestStackMember,
  type PullRequestStackMembership,
} from "@mcode/contracts/models/pull-request-stack";

/** One pull request whose GitHub stack a read asks for. */
export interface GithubStackRef {
  owner: string;
  repository: string;
  number: number;
}

/** One requested pull request's stack, with the repository it was read from. */
export interface GithubRepositoryStack {
  owner: string;
  repository: string;
  stack: PullRequestStackMembership;
}

const STACK_ENTRY_SELECTION = `number state isDraft mergeStateStatus`;

/**
 * Read-only GraphQL document that asks several pull requests for the stack they belong to. GitHub documents
 * `PullRequest.stack` with `baseRefName`, `number`, `size` and `entries { position pullRequest }`; a pull
 * request outside any stack returns `stack: null`. Owner, name and number travel as variables, never inline.
 */
export function stacksQuery(refs: readonly GithubStackRef[]): string {
  const variables = refs.flatMap((_, index) => [`$o${index}: String!`, `$n${index}: String!`, `$p${index}: Int!`]);
  const aliases = refs.map((_, index) => `r${index}: repository(owner: $o${index}, name: $n${index}) {
    pullRequest(number: $p${index}) {
      number
      stack {
        baseRefName
        number
        size
        entries { position pullRequest { ${STACK_ENTRY_SELECTION} } }
      }
    }
  }`);
  return `query PullRequestStacks(${variables.join(", ")}) {\n${aliases.join("\n")}\n}`;
}

/** Variables for {@link stacksQuery}, in the shape `gh api graphql` takes. */
export function stacksVariables(refs: readonly GithubStackRef[]): Record<string, string | number> {
  return Object.fromEntries(refs.flatMap((ref, index) => [
    [`o${index}`, ref.owner],
    [`n${index}`, ref.repository],
    [`p${index}`, ref.number],
  ]));
}

const stackEntrySchema = z.object({
  position: z.number().int().nonnegative(),
  pullRequest: z.object({
    number: z.number().int().positive().max(2_147_483_647),
    state: z.enum(["OPEN", "CLOSED", "MERGED"]),
    isDraft: z.boolean(),
    mergeStateStatus: z.string().nullable().optional(),
  }).nullable(),
});

const stackedPullRequestSchema = z.object({
  repository: z.object({
    pullRequest: z.object({
      number: z.number().int().positive(),
      stack: z.object({
        baseRefName: z.string().max(256),
        number: z.number().int().positive().max(2_147_483_647),
        entries: z.array(stackEntrySchema).max(100),
      }).nullable(),
    }).nullable(),
  }).nullable(),
});

/**
 * GitHub's `mergeStateStatus` reduced to a stack member's verdict. A member that is clean or only unstable
 * can merge; one that is behind, dirty, blocked or a draft cannot; anything else is not known.
 */
export function stackMemberReadiness(mergeStateStatus: string | null | undefined): PullRequestStackMember["readiness"] {
  switch (mergeStateStatus) {
    case "CLEAN":
    case "HAS_HOOKS":
    case "UNSTABLE":
      return "ready";
    case "BEHIND":
    case "BLOCKED":
    case "DIRTY":
    case "DRAFT":
      return "blocked";
    default:
      return "unknown";
  }
}

function lowercaseState(state: "OPEN" | "CLOSED" | "MERGED"): PullRequestStackMember["state"] {
  return state === "OPEN" ? "open" : state === "MERGED" ? "merged" : "closed";
}

function membershipOf(
  raw: z.infer<typeof stackedPullRequestSchema>,
  ref: GithubStackRef,
): GithubRepositoryStack | null {
  const stack = raw.repository?.pullRequest?.stack;
  if (!stack) return null;
  // Members run from the bottom up, so order them by the position GitHub reports instead of trusting array order.
  const members = [...stack.entries]
    .sort((a, b) => a.position - b.position)
    .flatMap((entry) => entry.pullRequest ? [{
      number: entry.pullRequest.number,
      state: lowercaseState(entry.pullRequest.state),
      draft: entry.pullRequest.isDraft,
      readiness: entry.pullRequest.isDraft ? "blocked" as const : stackMemberReadiness(entry.pullRequest.mergeStateStatus),
    }] : []);
  const parsed = PullRequestStackMembershipSchema().safeParse({ number: stack.number, baseRefName: stack.baseRefName, members });
  return parsed.success ? { owner: ref.owner, repository: ref.repository, stack: parsed.data } : null;
}

/**
 * Pull each requested pull request's stack out of an aliased GraphQL payload. A pull request that is in no
 * stack, that GitHub does not return, or whose stack fails validation is left out: the list then treats it as
 * unstacked rather than guessing. Pull requests of one stack come back as one entry, so a caller finds a pull
 * request's stack by looking for it among the members.
 */
export function parseStacksData(data: Record<string, unknown>, refs: readonly GithubStackRef[]): GithubRepositoryStack[] {
  const byStack = new Map<string, GithubRepositoryStack>();
  refs.forEach((ref, index) => {
    const raw = stackedPullRequestSchema.safeParse({ repository: data[`r${index}`] ?? null });
    const membership = raw.success ? membershipOf(raw.data, ref) : null;
    // Two requested pull requests in one stack share it, so keep one copy keyed by repository and stack number.
    if (membership) byStack.set(`${ref.owner}/${ref.repository}`.toLowerCase() + `#${membership.stack.number}`, membership);
  });
  return [...byStack.values()];
}

/** What GitHub says about an asynchronous stack merge. */
export type StackMergeStatus =
  | { state: "pending"; uuid: string | null }
  | { state: "merged" | "enqueued" }
  | { state: "failed"; failureKind: "permission" | "head_changed" | "merge_blocked" | "rate_limited" | "other"; message: string };

const MERGE_ASYNC_MESSAGE_MAX = 512;

/** REST path of the asynchronous stack merge for one pull request, per GitHub's stacked pull request REST reference. */
export function mergeAsyncPath(ref: GithubStackRef, uuid?: string): string {
  const base = `repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repository)}/pulls/${ref.number}/merge-async`;
  return uuid === undefined ? base : `${base}/${encodeURIComponent(uuid)}`;
}

/**
 * Body for the merge request. `merge_action: "default"` lets GitHub merge the group or hand it to the merge
 * queue the base requires; `bypass_rules` is always false because a whole stack never merges past its rules.
 */
export function mergeAsyncBody(input: { headOid: string; method: "merge" | "squash" | "rebase" }): string {
  return JSON.stringify({
    sha: input.headOid,
    merge_method: input.method,
    merge_action: "default",
    bypass_rules: false,
  });
}

const mergeAsyncBodySchema = z.object({
  // A GitHub error body carries its own numeric `status`, so read it as text and match the four known words.
  status: z.string().optional(),
  message: z.string().optional(),
  details: z.object({ message: z.string().optional(), uuid: z.string().max(128).optional() }).partial().optional(),
});

type StackMergeFailureKind = Extract<StackMergeStatus, { state: "failed" }>["failureKind"];

const FAILURE_BY_MESSAGE: ReadonlyArray<{ kind: StackMergeFailureKind; fragments: readonly string[] }> = [
  { kind: "rate_limited", fragments: ["rate limit"] },
  { kind: "permission", fragments: ["permission", "forbidden", "not authorized"] },
  { kind: "head_changed", fragments: ["head branch was modified", "sha does not match", "head sha"] },
  { kind: "merge_blocked", fragments: ["not mergeable", "blocked", "merge conflict", "required status", "protected branch"] },
];

const FAILURE_BY_HTTP_STATUS: Readonly<Record<number, StackMergeFailureKind>> = {
  403: "permission",
  409: "merge_blocked",
  422: "merge_blocked",
};

function failureKindOf(httpStatus: number | null, message: string): StackMergeFailureKind {
  const text = message.toLowerCase();
  const byMessage = FAILURE_BY_MESSAGE.find((entry) => entry.fragments.some((fragment) => text.includes(fragment)));
  return byMessage?.kind ?? (httpStatus === null ? undefined : FAILURE_BY_HTTP_STATUS[httpStatus]) ?? "other";
}

/** The HTTP status line and JSON body of a `gh api -i` response, or null when the output is neither. */
export function parseHttpResponse(stdout: string): { httpStatus: number | null; body: unknown } | null {
  const match = /^(?<head>HTTP\/[\d.]+\s+(?<status>\d{3})[^\r\n]*[\s\S]*?)(?:\r?\n){2}(?<body>[\s\S]*)$/.exec(stdout);
  const raw = (match?.groups?.body ?? stdout).trim();
  const httpStatus = match?.groups?.status ? Number(match.groups.status) : null;
  if (raw === "") return { httpStatus, body: {} };
  try {
    return { httpStatus, body: JSON.parse(raw) as unknown };
  } catch {
    return null;
  }
}

function succeeded(httpStatus: number | null): boolean {
  return httpStatus === null || (httpStatus >= 200 && httpStatus < 300);
}

type MergeAsyncBody = z.infer<typeof mergeAsyncBodySchema>;

function failedStatus(httpStatus: number | null, body: MergeAsyncBody): StackMergeStatus {
  const text = (body.details?.message ?? body.message ?? "").slice(0, MERGE_ASYNC_MESSAGE_MAX);
  return { state: "failed", failureKind: failureKindOf(httpStatus, text), message: text };
}

function reportedStatus(body: MergeAsyncBody): StackMergeStatus | null {
  if (body.status === "merged" || body.status === "enqueued") return { state: body.status };
  return body.status === "pending" ? { state: "pending", uuid: body.details?.uuid ?? null } : null;
}

/** Read one merge-async response, whether it carries a 2xx status or a documented 4xx rejection. */
export function parseMergeAsyncResponse(stdout: string): StackMergeStatus | null {
  const response = parseHttpResponse(stdout);
  const parsed = response ? mergeAsyncBodySchema.safeParse(response.body) : null;
  if (!response || !parsed?.success) return null;
  // A server error does not say whether GitHub started the merge, so the caller reports an unknown outcome.
  if (response.httpStatus !== null && response.httpStatus >= 500) return null;
  if (!succeeded(response.httpStatus) || parsed.data.status === "failed") return failedStatus(response.httpStatus, parsed.data);
  return reportedStatus(parsed.data);
}
