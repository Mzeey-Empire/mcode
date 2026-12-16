import type { Database } from "bun:sqlite";
import type { BoundaryRunner } from "@mcode/shared/effect";
import type { ApplicationDatabaseWriter } from "../../../runtime/persistence/sqlite/application-database-writer.js";
import { ThreadStartupRepo } from "../persistence/thread-startup-repo.js";
import { StartupAgentPhaseObserver } from "../startup-agent-phase-observer.js";
import { ThreadStartupService } from "../thread-startup-service.js";
import { ThreadStartupFetchDecisions } from "../thread-startup-fetch-decisions.js";

/** Build startup services after database readiness without acquiring their observers. */
export function createThreadStartupServices(dependencies: {
  database: Database;
  writer: ApplicationDatabaseWriter;
  effectRunner: BoundaryRunner<never>;
}) {
  const repo = new ThreadStartupRepo(dependencies.database, dependencies.writer);
  const service = new ThreadStartupService(repo, dependencies.writer, undefined, dependencies.effectRunner);
  return {
    fetchDecisions: new ThreadStartupFetchDecisions(),
    repo,
    service,
    phaseObserver: new StartupAgentPhaseObserver(service, undefined, dependencies.effectRunner),
  };
}
