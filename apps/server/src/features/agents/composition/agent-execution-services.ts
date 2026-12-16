import { createAgentProjections } from "./agent-projections.js";
import { createAgentSkills } from "./agent-catalog-services.js";
import { CompletedTurnWatermark } from "../turns/completed-turn-watermark.js";
import { WorkerOwnedTurnRuntime } from "../execution/worker-owned-turn-runtime.js";
import { AgentEventPublicationRegistry } from "../orchestration/agent-event-publication-registry.js";
import { AgentEventPublicationRuntimePort } from "../orchestration/agent-runtime-internal-ports.js";
import { AgentRuntimeCommandPort, AgentTurnCommandPort } from "../orchestration/agent-turn-command-port.js";
import { TurnSteerRuntimePort } from "../steering/turn-steer-runtime-port.js";
import { TurnDiffService } from "../turns/turn-diff-service.js";
import { TurnFileTracker } from "../turns/turn-file-tracker.js";
import { ExecutionFileEvidenceCoordinator } from "../execution/execution-file-evidence-coordinator.js";
import { broadcast } from "../../../application/transport/push.js";
import { AgentResources } from "./agent-resources.js";
import { AgentFeatureResources } from "./agent-feature-effects.js";
import { createAgentPlanningQuestions, createAgentPlanTurns } from "./agent-planning-services.js";
import { createAgentGoals } from "./agent-goal-services.js";
import { createAgentRoster } from "./agent-roster-services.js";
import { createAgentSteering } from "./agent-steering-services.js";
import { createAgentApprovalService } from "./agent-approval-services.js";
import { TurnFeatureEffects } from "../turns/turn-feature-effects.js";
import type { SnapshotRefPins } from "../../projects/diffs/snapshots/snapshot-ref-pins.js";
import type { NativeProviderRegistry } from "../../providers/composition/provider-resources.js";

/** Builds execution ownership and its shared ports from ready persistence and snapshot inputs. */
export function createAgentExecutionServices(inputs: {
  projections: Parameters<typeof createAgentProjections>[0];
  providerSessions: ConstructorParameters<typeof CompletedTurnWatermark>[0];
  mailbox: ConstructorParameters<typeof WorkerOwnedTurnRuntime>[4];
  diffs: ConstructorParameters<typeof TurnDiffService>[0];
  snapshots: { getFileAtRef: ConstructorParameters<typeof TurnFileTracker>[0] };
  platform: ConstructorParameters<typeof TurnFileTracker>[2];
}) {
  const projections = createAgentProjections(inputs.projections);
  const skills = createAgentSkills(inputs.projections.features, inputs.projections.runner);
  const completedTurns = new CompletedTurnWatermark(inputs.providerSessions);
  const publication = new AgentEventPublicationRegistry();
  const workers = new WorkerOwnedTurnRuntime(
    inputs.projections.canonicalWriter, publication, projections.canonical, completedTurns,
    inputs.mailbox, inputs.projections.runner, inputs.projections.persistence,
  );
  const commands = new AgentRuntimeCommandPort();
  const publicationRuntime = new AgentEventPublicationRuntimePort();
  const steeringRuntime = new TurnSteerRuntimePort();
  const turnCommands = new AgentTurnCommandPort(commands);
  const diffs = new TurnDiffService(inputs.diffs, (threadId) => broadcast("turn.diffChanged", { threadId }));
  const files = new TurnFileTracker(
    (cwd, ref, path) => inputs.snapshots.getFileAtRef(cwd, ref, path),
    (threadId, turnId, summary) => broadcast("turn.fileEffectsUpdated", { threadId, turnId, summary }),
    inputs.platform,
  );
  const evidence = new ExecutionFileEvidenceCoordinator(files, diffs);
  return { projections, skills, completedTurns, publication, workers, commands, publicationRuntime, steeringRuntime, turnCommands, diffs, files, evidence };
}

/** Builds the shared agent graph before application composition exposes its instances. */
export function createAgentServices(inputs: Omit<Parameters<typeof createAgentExecutionServices>[0], "projections"> & {
  projections: Omit<Parameters<typeof createAgentProjections>[0], "features">;
  threads: Parameters<typeof createAgentPlanTurns>[0];
  providers: typeof NativeProviderRegistry.Service;
  turns: { steers: Parameters<typeof createAgentSteering>[0] };
  planning: {
    answers: Parameters<typeof createAgentPlanningQuestions>[1];
    plans: Parameters<typeof createAgentPlanTurns>[3];
  };
  files: Parameters<typeof createAgentSteering>[2];
  occupancy: Parameters<typeof createAgentSteering>[3];
  pins: SnapshotRefPins;
}, resources: typeof AgentResources.Service = AgentResources.make(), features: typeof AgentFeatureResources.Service = AgentFeatureResources.make()): ReturnType<typeof createAgentExecutionServices> & {
  resources: typeof AgentResources.Service;
  features: typeof AgentFeatureResources.Service;
  questions: ReturnType<typeof createAgentPlanningQuestions>;
  plans: ReturnType<typeof createAgentPlanTurns>;
  goals: ReturnType<typeof createAgentGoals>;
  roster: ReturnType<typeof createAgentRoster>;
  featureEffects: TurnFeatureEffects;
  steering: ReturnType<typeof createAgentSteering>;
  approvals: ReturnType<typeof createAgentApprovalService>;
  progress: NonNullable<ReturnType<typeof createAgentExecutionServices>["workers"]["progress"]>;
  snapshots: Parameters<typeof createAgentExecutionServices>[0]["snapshots"];
  pins: SnapshotRefPins;
} {
  const runner = inputs.projections.runner;
  const persistence = inputs.projections.persistence;
  const execution = createAgentExecutionServices({ ...inputs, projections: { ...inputs.projections, features } });
  const progress = execution.workers.progress;
  if (!progress) throw new Error("Thread notice projection requires the production progress owner");
  const questions = createAgentPlanningQuestions(inputs.projections.repositories.messages, inputs.planning.answers, persistence);
  const plans = createAgentPlanTurns(inputs.threads, inputs.providers, questions, inputs.planning.plans, execution.turnCommands, features, runner);
  const goals = createAgentGoals(inputs.threads, inputs.providers, inputs.projections.writer, execution.commands, execution.projections.canonical, features, runner, persistence);
  const roster = createAgentRoster(execution.projections.canonical, inputs.providers, execution.projections.narrative, inputs.projections.db, undefined, features, runner, persistence);
  const featureEffects = new TurnFeatureEffects(plans, goals, roster);
  const steering = createAgentSteering(inputs.turns.steers, execution.steeringRuntime, inputs.files, inputs.occupancy, resources, runner, persistence);
  const approvals = createAgentApprovalService(inputs.providers, features, runner);
  return {
    ...execution, resources, features, questions, plans, goals, roster, featureEffects, steering, approvals, progress,
    snapshots: inputs.snapshots, pins: inputs.pins,
  };
}
