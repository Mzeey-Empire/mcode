import type { Database } from "bun:sqlite";
import type { StartupFix } from "@mcode/contracts/startup-fix";
import type { ApplicationDatabaseWriter } from "../../../runtime/persistence/sqlite/application-database-writer.js";
import type { WorkspaceEnvironmentService } from "../../projects/environment/workspace-environment-service.js";
import type { ThreadDeletionTeardownService } from "../../thread-control/lifecycle/thread-deletion-teardown-service.js";
import type { ThreadService } from "../../thread-control/lifecycle/thread-service.js";
import { StartupFixService, type StartupFixDeps } from "../startup-fix-service.js";
import { StartupFixStore } from "../startup-fix-store.js";
import { StartupFixOutcomeObserver } from "../startup-fix-outcome-observer.js";
import { logger } from "@mcode/shared";
import type { AgentService } from "../../agents/orchestration/agent-service.js";
import type { TurnRuntimeController } from "../../agents/orchestration/turn-runtime-controller.js";

/** Compose repair ownership, committed pushes and lifecycle guards with the existing owners. */
export function registerStartupFix(input: {
  database: Database;
  writer: ApplicationDatabaseWriter;
  owners: Omit<StartupFixDeps, "store">;
  environment: Pick<WorkspaceEnvironmentService, "bindSetupRecoveryGuard">;
  deletion: Pick<ThreadDeletionTeardownService, "bindStartupFixStop">;
  threads: Pick<ThreadService, "bindStartupFixStop">;
  publish: (fix: StartupFix) => void;
  agentService: Pick<AgentService, "onRuntimeReleased">;
  runtime: Pick<TurnRuntimeController, "bindStartupFixGuard">;
}) {
  const store = new StartupFixStore(input.database, input.writer);
  const service = new StartupFixService({ ...input.owners, store });
  const unsubscribe = store.subscribe(input.publish);
  input.runtime.bindStartupFixGuard((threadId, reserve) => service.admitParentTurn(threadId, reserve));
  input.environment.bindSetupRecoveryGuard((threadId, kind, recover) => service.recoverSetup(threadId, kind, recover));
  input.deletion.bindStartupFixStop((threadId) => service.beginParentDeletion(threadId), (threadId) => service.finishParentDeletion(threadId));
  input.threads.bindStartupFixStop((threadId) => service.beginParentDeletion(threadId), (threadId) => service.finishParentDeletion(threadId));
  const observer = new StartupFixOutcomeObserver(store, input.owners.startups, undefined, (fix) => service.runFollowUp(fix));
  const unsubscribeRuntime = input.agentService.onRuntimeReleased((threadId) => {
    void service.onRuntimeReleased(threadId).catch((error: unknown) => {
      logger.error("Startup fix runtime reconciliation failed", { threadId, error });
    });
  });
  observer.start();
  return { service, stop: async () => { unsubscribeRuntime(); await observer.stop(); unsubscribe(); } };
}
