import { z } from "zod";

/** GitHub identities used to distinguish reruns from jobs in different workflows. */
export const githubCheckRunIdentitySchema = z.object({
  __typename: z.literal("CheckRun"),
  name: z.string(),
  databaseId: z.number().int().nonnegative().nullish(),
  checkSuite: z.object({
    app: z.object({ databaseId: z.number().int().nonnegative().nullish() }).nullish(),
    workflowRun: z.object({
      workflow: z.object({ databaseId: z.number().int().nonnegative().nullish() }).nullish(),
    }).nullish(),
  }).nullish(),
});

/** Drop superseded runs that GitHub retains in its rollup, preserving the surviving nodes' order. */
export function newestGithubCheckRuns<T>(nodes: readonly T[]): T[] {
  const identities = nodes.map((node) => {
    const parsed = githubCheckRunIdentitySchema.safeParse(node);
    if (!parsed.success || parsed.data.databaseId == null) return null;
    const run = parsed.data;
    const workflowId = run.checkSuite?.workflowRun?.workflow?.databaseId;
    const owner = workflowId == null ? `app:${run.checkSuite?.app?.databaseId ?? "unknown"}` : `workflow:${workflowId}`;
    return { key: JSON.stringify([owner, run.name]), databaseId: parsed.data.databaseId };
  });
  const newest = new Map<string, number>();
  for (const identity of identities) {
    if (identity) newest.set(identity.key, Math.max(newest.get(identity.key) ?? -1, identity.databaseId));
  }
  return nodes.filter((_node, index) => {
    const identity = identities[index];
    return !identity || identity.databaseId === newest.get(identity.key);
  });
}
