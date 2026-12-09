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

const identifiedCheckRunSchema = z.object({
  __typename: z.literal("CheckRun"),
  name: z.string(),
  databaseId: z.number().int().nonnegative(),
  checkSuite: z.object({
    databaseId: z.number().int().nonnegative(),
    app: z.object({ databaseId: z.number().int().nonnegative() }).nullish(),
    workflowRun: z.object({ workflow: z.object({ databaseId: z.number().int().nonnegative() }) }).nullish(),
  }),
});

/**
 * The check a run belongs to and the suite it ran in, or null when GitHub leaves out what would tell a rerun
 * from an unrelated check of the same name, so such a run is never dropped.
 */
function checkRunIdentity(node: unknown): { key: string; suiteId: number } | null {
  const parsed = identifiedCheckRunSchema.safeParse(node);
  if (!parsed.success) return null;
  const { name, checkSuite } = parsed.data;
  const owner = checkSuite.workflowRun
    ? `workflow:${checkSuite.workflowRun.workflow.databaseId}`
    : checkSuite.app ? `app:${checkSuite.app.databaseId}` : null;
  return owner ? { key: JSON.stringify([owner, name]), suiteId: checkSuite.databaseId } : null;
}

/** Drop older suites that GitHub retains in its rollup, keeping every newest-suite job in order. */
export function newestGithubCheckRuns<T>(nodes: readonly T[]): T[] {
  const identities = nodes.map(checkRunIdentity);
  const newest = new Map<string, number>();
  for (const identity of identities) {
    if (identity) newest.set(identity.key, Math.max(newest.get(identity.key) ?? -1, identity.suiteId));
  }
  return nodes.filter((_node, index) => {
    const identity = identities[index];
    return !identity || identity.suiteId === newest.get(identity.key);
  });
}
