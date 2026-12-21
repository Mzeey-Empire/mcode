import { Cause, Context, Effect, Exit, Layer, Scope } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";

import type { CanonicalExecutionWriterPort } from "../canonical/canonical-execution-writer-port.js";
import type { ExecutionMailboxOptions, ExecutionLostAssignment } from "./execution-mailbox-scheduler.js";
import type { ExecutionWorkCommand, ExecutionWorkerResult } from "./execution-worker-handler.js";
import { ExecutionWorkerLossCoordinator, type WorkerLossResolution } from "./execution-worker-loss-coordinator.js";

type Options = Omit<ExecutionMailboxOptions<ExecutionWorkCommand, ExecutionWorkerResult>, "onWorkerLost" | "acquireWorker">;
type Acquisition = NonNullable<ExecutionMailboxOptions<ExecutionWorkCommand, ExecutionWorkerResult>["acquireWorker"]>;

class MailboxResources {
  private coordinator: ExecutionWorkerLossCoordinator | undefined;
  private closing: Promise<void> | undefined;

  constructor(private readonly scope: Scope.Closeable) {}

  /** Acquire the fixed pool once, after its canonical writer facade exists. */
  initialize(writer: Pick<CanonicalExecutionWriterPort, "interruptWorkerLoss" | "released">, options: Options,
    runner: BoundaryRunner<never>, onRecovered?: (assignment: ExecutionLostAssignment) => void): ExecutionWorkerLossCoordinator {
    if (this.coordinator || this.closing) throw new Error("Execution mailbox already initialized or closed");
    const acquireWorker: Acquisition = (create, listeners) => {
      let result: Exit.Exit<ReturnType<Acquisition>> | undefined;
      runner.start(Effect.gen({ self: this }, function* () {
        result = yield* Effect.exit(Effect.gen({ self: this }, function* () {
          const workerScope = yield* Scope.fork(this.scope);
          const worker = yield* Effect.provideService(Effect.acquireRelease(
            Effect.sync(() => Object.assign(create(), listeners)),
            (owned) => Effect.sync(() => {
              owned.onmessage = owned.onerror = owned.onclose = null;
              owned.terminate();
            }),
          ), Scope.Scope, workerScope);
          return { worker, release: () => { startBoundary(Scope.close(workerScope, Exit.void)); } };
        }));
      }));
      if (!result) throw new Error("Execution mailbox worker acquisition did not run synchronously");
      if (Exit.isFailure(result)) throw Cause.squash(result.cause);
      return result.value;
    };
    const runRecovery = (task: Effect.Effect<WorkerLossResolution, unknown>): Promise<Exit.Exit<WorkerLossResolution, unknown>> =>
      new Promise((resolve) => {
        // Interrupt the continuation, not an already-dispatched writer operation; persistence must keep draining.
        runner.start(Effect.forkIn(task.pipe(
          Effect.onExit((exit) => Effect.sync(() => resolve(exit))),
        ), this.scope, { startImmediately: true }));
      });
    this.coordinator = new ExecutionWorkerLossCoordinator(writer, { ...options, acquireWorker }, onRecovered, runRecovery);
    return this.coordinator;
  }

  /** Close at the existing persistence boundary, even after the server runner has stopped. */
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.coordinator?.shutdown();
    this.closing = runBoundary(Scope.close(this.scope, Exit.void));
    return this.closing;
  }
}

/** Server-owned worker pool resources, explicitly released at mailbox shutdown. */
export class ExecutionMailbox extends Context.Service<ExecutionMailbox, MailboxResources>()("@mcode/server/ExecutionMailbox") {
  /** Build once on the server runtime; persistence shutdown explicitly closes its independent scope. */
  static readonly layer = Layer.effect(ExecutionMailbox)(Effect.map(Scope.make(), (scope) => new MailboxResources(scope)));

  /** Isolated synchronous construction for existing direct runtime callers. */
  static make(): MailboxResources {
    return new MailboxResources(Scope.makeUnsafe());
  }
}
