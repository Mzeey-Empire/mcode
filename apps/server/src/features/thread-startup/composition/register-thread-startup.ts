import { instanceCachingFactory, Lifecycle, type DependencyContainer } from "tsyringe";
import type { BoundaryRunner } from "@mcode/shared/effect";
import { ApplicationDatabaseWriter } from "../../../runtime/persistence/sqlite/application-database-writer.js";
import { ThreadStartupRepo } from "../persistence/thread-startup-repo.js";
import { StartupAgentPhaseObserver } from "../startup-agent-phase-observer.js";
import { ThreadStartupService } from "../thread-startup-service.js";
import { ThreadStartupFetchDecisions } from "../thread-startup-fetch-decisions.js";

/** Register thread startup persistence and lifecycle services. */
export function registerThreadStartupServices(container: DependencyContainer): void {
  container.register(ThreadStartupFetchDecisions, { useFactory: instanceCachingFactory(() => new ThreadStartupFetchDecisions()) });
  container.register(
    ThreadStartupRepo,
    { useClass: ThreadStartupRepo },
    { lifecycle: Lifecycle.Singleton },
  );
  container.register(ThreadStartupService, {
    useFactory: instanceCachingFactory(
      (childContainer) => new ThreadStartupService(
        childContainer.resolve(ThreadStartupRepo),
        childContainer.resolve(ApplicationDatabaseWriter),
        undefined,
        childContainer.resolve<BoundaryRunner<never>>("EffectRunner"),
      ),
    ),
  });
  container.register(StartupAgentPhaseObserver, {
    useFactory: instanceCachingFactory(
      (childContainer) => new StartupAgentPhaseObserver(
        childContainer.resolve(ThreadStartupService), undefined,
        childContainer.resolve<BoundaryRunner<never>>("EffectRunner"),
      ),
    ),
  });
}
