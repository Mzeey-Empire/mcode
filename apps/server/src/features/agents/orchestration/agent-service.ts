import { inject, injectable } from "tsyringe";
import { diag } from "@mcode/shared/diagnostics";
import type { AgentStopResult, TurnRuntimeSnapshot } from "@mcode/contracts/models/turn-runtime";
import type { Thread } from "@mcode/contracts/models/thread";
import type { TurnStopCause } from "@mcode/contracts/compat/agent-model";

import type { WorkspaceEnvironmentAutomaticSetupDispatch } from "../../projects/environment/workspace-environment-service.js";
import type { WorkspaceEnvironmentQueuedTurnSubmission } from "../turns/turn-admission-dispatch-coordinator.js";
import { TurnRuntimeController } from "./turn-runtime-controller.js";
import { isUserSentTurn } from "../turns/turn-admission-dispatch-coordinator.js";

export type { CreateAndSendCommand } from "../turns/thread-creation-coordinator.js";
export type { SendMessageCommand } from "../turns/turn-admission-dispatch-coordinator.js";
export type { AgentRuntimeAccess } from "./turn-runtime-controller.js";

/** Stable public facade for agent turn operations. */
@injectable()
export class AgentService {
  private threadMutationGuard: ((threadId: string) => void) | undefined;
  constructor(
    @inject(TurnRuntimeController) private readonly runtime: TurnRuntimeController,
  ) {}

  /** Installs the host's read-only thread policy before admitting provider commands. */
  bindThreadMutationGuard(guard: (threadId: string) => void): void {
    this.threadMutationGuard = guard;
  }

  /** Send one admitted turn through its selected provider. */
  sendMessage(command: import("../turns/turn-admission-dispatch-coordinator.js").SendMessageCommand): Promise<void> {
    // Recorded continuations still come through the real server-owned wake path.
    if (isUserSentTurn(command)) this.threadMutationGuard?.(command.threadId);
    return diag.run(
      "agent.send",
      { th: command.threadId },
      () => this.runtime.sendMessage(command),
      () => ({ provider: command.provider, mode: command.interactionMode }),
    );
  }

  /** Create a thread and start its first turn when its lifecycle permits. */
  createAndSend(command: import("../turns/thread-creation-coordinator.js").CreateAndSendCommand): Promise<Thread & { runtimeSnapshot: TurnRuntimeSnapshot; warnings?: string[] }> {
    return this.runtime.createAndSend(command).then((thread) => {
      diag.emit("agent.created", { th: thread.id }, () => ({ provider: command.provider, mode: command.mode }));
      return thread;
    });
  }

  /** Start one automatic setup turn after its durable queue submission commits. */
  dispatchQueuedAutomaticTurn(submission: WorkspaceEnvironmentQueuedTurnSubmission): Promise<WorkspaceEnvironmentAutomaticSetupDispatch> {
    return this.runtime.dispatchQueuedAutomaticTurn(submission);
  }

  /** Stop one active turn, recording who stopped it. A concurrent stop keeps the first caller's cause. */
  stopSession(threadId: string, stop: TurnStopCause): Promise<AgentStopResult> {
    this.threadMutationGuard?.(threadId);
    return diag.run(
      "agent.stop",
      { th: threadId },
      () => this.runtime.stopSession(threadId, stop),
      () => ({ ...stop }),
    );
  }

  /** Stop and discard the provider session for a deleted thread. */
  teardownSession(threadId: string): Promise<void> {
    return this.runtime.teardownSession(threadId);
  }

  /** Read active runtime state for server-owned recovery and diagnostics. */
  runtimeAccess(): import("./turn-runtime-controller.js").AgentRuntimeAccess {
    return this.runtime.runtimeAccess();
  }

  /** Observe slot release, including failed admissions with no turn-ending event. */
  onRuntimeReleased(listener: (threadId: string) => void): () => void {
    return this.runtime.onRuntimeReleased(listener);
  }

  /** Mark the server as shutting down, before any provider is stopped. */
  beginShutdown(): void {
    this.runtime.beginShutdown();
  }

  /** Stop all active provider sessions during shutdown. */
  stopAll(): Promise<void> {
    return this.runtime.stopAll();
  }
}
