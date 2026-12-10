import type { BoundaryRunner } from "@mcode/shared/effect";

import { PersistenceScope } from "../../../runtime/persistence/persistence-scope.js";

import { BackgroundCommandStore } from "../background/background-command-store.js";
import { CanonicalAgentBoundary } from "../canonical/canonical-agent-boundary.js";
import { MessageRepo } from "../conversation/persistence/message-repo.js";
import { PlannedRestart } from "../recovery/planned-restart/index.js";
import { TurnRecoveryService } from "../recovery/turn-recovery-service.js";

import { ThreadRuntimePersistence } from "../turns/turn-runtime-persistence.js";
import { AgentResources } from "./agent-resources.js";

/** Build recovery and its shared stores from ready persistence and provider ports. */
export function createAgentRecoveryServices(input: {
  commands: ConstructorParameters<typeof BackgroundCommandStore>;
  runtimePersistence: ConstructorParameters<typeof ThreadRuntimePersistence>;
  recovery: ConstructorParameters<typeof TurnRecoveryService>;
  plannedRestart: [canonical: CanonicalAgentBoundary, messages: MessageRepo, resources: typeof AgentResources.Service, runner: BoundaryRunner<never>, persistence: PersistenceScope];
}) {
  const commands = new BackgroundCommandStore(...input.commands);
  const runtimePersistence = new ThreadRuntimePersistence(...input.runtimePersistence);
  const recovery = new TurnRecoveryService(...input.recovery);
  const [canonical, messages, resources, runner, persistence] = input.plannedRestart;
  const plannedRestart = new PlannedRestart(canonical, recovery, messages, commands, resources, runner, persistence);
  return { commands, runtimePersistence, recovery, plannedRestart };
}
