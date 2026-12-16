import { createProjectRepositories } from "../../features/projects/composition/project-persistence.js";
import { createThreadRepositories } from "../../features/thread-control/composition/register-thread-repositories.js";
import { createAgentPlanningRepositories, createAgentRepositories, createAgentTurnStores } from "../../features/agents/composition/register-agent-repositories.js";
import { createProviderRepositories } from "../../features/providers/composition/register-provider-repositories.js";
import { createPullRequestRepositories } from "../../features/pull-requests/composition/register-pull-request-repositories.js";

/** Builds the typed persistence root after database migration and writer readiness. */
export function createServerRepositories(inputs: Parameters<typeof createProjectRepositories>[0]) {
  return {
    projects: createProjectRepositories(inputs),
    threads: createThreadRepositories(inputs),
    agents: createAgentRepositories(inputs),
    turns: createAgentTurnStores(inputs),
    providers: createProviderRepositories(inputs),
    planning: createAgentPlanningRepositories(inputs),
    pullRequests: createPullRequestRepositories(inputs),
  };
}
