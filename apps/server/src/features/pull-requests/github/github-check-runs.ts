import { z } from "zod";

/** GitHub identities used to distinguish reruns from jobs in different workflows. */
export const githubCheckRunIdentitySchema = z.object({
  __typename: z.literal("CheckRun"),
  name: z.string(),
  databaseId: z.number().int().nonnegative().nullish(),
  checkSuite: z.object({
    databaseId: z.number().int().nonnegative().nullish(),
    app: z.object({ databaseId: z.number().int().nonnegative().nullish() }).nullish(),
    workflowRun: z.object({
      workflow: z.object({ databaseId: z.number().int().nonnegative().nullish() }).nullish(),
    }).nullish(),
  }).nullish(),
});

/** Drop older suites that GitHub retains in its rollup, keeping every newest-suite job in order. */
export function newestGithubCheckRuns<T>(nodes: readonly T[]): T[] {
  const identities = nodes.map((node) => {
    const parsed = githubCheckRunIdentitySchema.safeParse(node);
    if (!parsed.success || parsed.data.databaseId == null) return null;
    const run = parsed.data;
    const suiteId = run.checkSuite?.databaseId;
    const workflowId = run.checkSuite?.workflowRun?.workflow?.databaseId;
    const appId = run.checkSuite?.app?.databaseId;
    if (suiteId == null || (workflowId == null && appId == null)) return null;
    const owner = workflowId == null ? `app:${appId}` : `workflow:${workflowId}`;
    return { key: JSON.stringify([owner, run.name]), suiteId };
  });
  const newest = new Map<string, number>();
  for (const identity of identities) {
    if (identity) newest.set(identity.key, Math.max(newest.get(identity.key) ?? -1, identity.suiteId));
  }
  return nodes.filter((_node, index) => {
    const identity = identities[index];
    return !identity || identity.suiteId === newest.get(identity.key);
  });
}
