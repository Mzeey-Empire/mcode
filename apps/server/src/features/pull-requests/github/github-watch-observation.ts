import { z } from "zod";
import { githubCheckRunIdentitySchema, newestGithubCheckRuns } from "./github-check-runs.js";
import type { RemarkMarks, WatchObservation } from "../status/pull-request-watch-state.js";

const remarkSchema = z.object({ id: z.number().int(), user: z.object({ login: z.string() }).nullable(),
  html_url: z.string().url(), state: z.string().optional(), updated_at: z.string().optional() });
const remarksPageSchema = z.array(remarkSchema);
const pullSchema = z.object({ state: z.enum(["open", "closed"]), draft: z.boolean(), merged_at: z.string().nullable(),
  head: z.object({ sha: z.string() }), mergeable_state: z.string() });
const checkSchema = z.discriminatedUnion("__typename", [
  githubCheckRunIdentitySchema.extend({ name: z.string().min(1), status: z.string(), conclusion: z.string().nullable() }),
  z.object({ __typename: z.literal("StatusContext"), context: z.string().min(1), state: z.string() }),
]);
const checkPageSchema = z.object({ repository: z.object({ pullRequest: z.object({ headRefOid: z.string(),
  commits: z.object({ nodes: z.array(z.object({ commit: z.object({ statusCheckRollup: z.object({
    contexts: z.object({ nodes: z.array(checkSchema), pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }) }),
  }).nullable() }) })) }),
}) }) });
const checksQuery = `query($owner:String!, $name:String!, $number:Int!, $cursor:String) {
  repository(owner:$owner,name:$name) { pullRequest(number:$number) { headRefOid
    commits(last:1) { nodes { commit { statusCheckRollup { contexts(first:100,after:$cursor) {
      nodes { __typename ... on CheckRun {
        name status conclusion databaseId
        checkSuite { databaseId app { databaseId } workflowRun { workflow { databaseId } } }
      } ... on StatusContext { context state } }
      pageInfo { hasNextPage endCursor }
    } } } } }
  } }
}`;

/** Complete watch reader using the existing GitHub client's command boundary and page-size precedent. */
export async function readGithubWatchObservation(input: { repository: string; number: number; viewer: string; marks?: RemarkMarks },
  api: ApiRead, graphql: GraphqlRead): Promise<WatchObservation> {
  const root = `repos/${input.repository}`;
  const pullPath = `${root}/pulls/${input.number}`;
  const pull = pullSchema.parse(await api(pullPath));
  const { remarks, remarkMarks } = await readRemarks(root, pullPath, input.number, api, input.marks);
  const normalized = (await readChecks(input, pull.head.sha, graphql)).map(normalizeCheck);
  const failedNames = normalized.filter((check) => ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE"].includes(check.state)).map((check) => check.name);
  return { state: pull.merged_at ? "merged" : pull.state === "closed" ? "closed" : pull.draft ? "draft" : "open",
    head: pull.head.sha, conflicted: pull.mergeable_state === "dirty", viewer: input.viewer, remarks, remarkMarks,
    checks: checksState(normalized, failedNames.length),
    checkFingerprint: JSON.stringify(normalized.sort((a, b) => a.name.localeCompare(b.name))), failedNames };
}

type ApiRead = (path: string) => Promise<unknown>;
type GraphqlRead = (query: string, variables: Record<string, string | number>) => Promise<unknown>;

function remark(entry: z.infer<typeof remarkSchema>, bucket: "reviews" | "comments" | "issue-comments"): WatchObservation["remarks"][number] {
  return { id: `${bucket}:${entry.id}`, author: entry.user?.login ?? null, url: entry.html_url,
    kind: bucket !== "reviews" ? "comment" : entry.state === "CHANGES_REQUESTED" ? "changes-requested" : "review" };
}

async function readRemarks(root: string, pullPath: string, number: number, api: ApiRead, previous?: RemarkMarks) {
  const remarks: WatchObservation["remarks"] = [];
  const remarkMarks: RemarkMarks = previous ? structuredClone(previous)
    : { reviews: [], comments: { highestId: 0, updatedAt: null }, issueComments: { highestId: 0, updatedAt: null } };
  remarkMarks.reviews = await readReviews(`${pullPath}/reviews`, api, remarkMarks.reviews, remarks);
  await readComments(`${pullPath}/comments`, "comments", api, remarkMarks.comments, remarks, previous !== undefined);
  await readComments(`${root}/issues/${number}/comments`, "issue-comments", api, remarkMarks.issueComments, remarks, previous !== undefined);
  return { remarks, remarkMarks };
}

async function readReviews(path: string, api: ApiRead, previous: number[] | null, remarks: WatchObservation["remarks"]) {
  // A legacy count cannot identify submitted reviews; establish its first complete poll silently.
  const seen = new Set(previous);
  for (let page = 1; ; page++) {
    const entries = remarksPageSchema.parse(await api(`${path}?per_page=100&page=${page}`));
    for (const entry of entries) {
      if (entry.state === "PENDING") continue;
      if (previous !== null && !seen.has(entry.id)) remarks.push(remark(entry, "reviews"));
      seen.add(entry.id);
    }
    if (entries.length < 100) return [...seen].sort((a, b) => a - b);
  }
}

async function readComments(path: string, bucket: "comments" | "issue-comments", api: ApiRead,
  mark: RemarkMarks["comments"], remarks: WatchObservation["remarks"], incremental: boolean) {
  // GitHub's exclusive, second-precision cursor needs an overlap for same-second comments.
  const since = mark.updatedAt ? `&since=${encodeURIComponent(new Date(Date.parse(mark.updatedAt) - 1_000).toISOString())}` : "";
  const highestId = mark.highestId;
  for (let page = 1; ; page++) {
    const entries = remarksPageSchema.parse(await api(`${path}?per_page=100${since}&page=${page}`));
    for (const entry of entries) {
      if (!incremental || entry.id > highestId) remarks.push(remark(entry, bucket));
      mark.highestId = Math.max(mark.highestId, entry.id);
      if (entry.updated_at && (!mark.updatedAt || entry.updated_at > mark.updatedAt)) mark.updatedAt = entry.updated_at;
    }
    if (entries.length < 100) return;
  }
}

async function readChecks(input: { repository: string; number: number }, head: string, graphql: GraphqlRead) {
  const slash = input.repository.indexOf("/");
  const owner = input.repository.slice(0, slash);
  const name = input.repository.slice(slash + 1);
  const checks: z.infer<typeof checkSchema>[] = [];
  let cursor: string | null = null;
  do {
    const variables: Record<string, string | number> = { owner, name, number: input.number };
    if (cursor !== null) variables.cursor = cursor;
    const page = checkPageSchema.parse(await graphql(checksQuery, variables)).repository.pullRequest;
    if (page.headRefOid !== head) throw new Error("PR head changed while reading watch pages");
    const contexts = page.commits.nodes[0]?.commit.statusCheckRollup?.contexts;
    checks.push(...contexts?.nodes ?? []);
    cursor = nextCheckCursor(contexts?.pageInfo, cursor);
  } while (cursor !== null);
  return newestGithubCheckRuns(checks);
}

function nextCheckCursor(page: { hasNextPage: boolean; endCursor: string | null } | undefined, cursor: string | null) {
  if (!page?.hasNextPage) return null;
  if (!page.endCursor || page.endCursor === cursor) throw new Error("GitHub watch page did not advance");
  return page.endCursor;
}

function normalizeCheck(check: z.infer<typeof checkSchema>) {
  return check.__typename === "CheckRun"
    ? { name: check.name, state: check.status === "COMPLETED" ? check.conclusion ?? "UNKNOWN" : "PENDING" }
    : { name: check.context, state: check.state };
}

function checksState(normalized: { state: string }[], failures: number): WatchObservation["checks"] {
  const allPassed = normalized.every((check) => ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(check.state));
  const pending = normalized.some((check) => ["PENDING", "EXPECTED"].includes(check.state));
  const unknown = normalized.some((check) => !["SUCCESS", "NEUTRAL", "SKIPPED", "FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE", "PENDING", "EXPECTED"].includes(check.state));
  if (unknown) return "unknown";
  return normalized.length === 0 ? "none" : pending ? "pending" : failures > 0 ? "failed" : allPassed ? "passed" : "unknown";
}
