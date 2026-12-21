import { Data, Duration, Effect } from "effect";
import { startBoundary } from "@mcode/shared/effect";
import { runShutdownPhases } from "../../runtime/lifecycle/shutdown-phases.js";

/** An expected cleanup failure, with the phase that first failed. */
export class ServerShutdownFailed extends Data.TaggedError("ServerShutdownFailed")<{
  readonly phase: string;
  readonly cause: unknown;
}> {}

/** Retains a cleanup failure while allowing the remaining releases to run. */
export type CaptureCleanupFailure = (cleanup: () => void | Promise<void>) => Promise<void>;

type ReleaseStep = (capture: CaptureCleanupFailure) => void | Promise<void>;

/** Root-owned releases; the program owns their order and protected persistence lifetime. */
export interface ServerReleaseSteps {
  readonly beginShutdown: ReleaseStep;
  readonly drainAdmittedTransport: ReleaseStep;
  readonly detachMessageTransport: ReleaseStep;
  readonly closeIpcPushServer: ReleaseStep;
  readonly closeExternalThreadControl: ReleaseStep;
  readonly closeMcodeMcpServer: ReleaseStep;
  readonly stopAgentSessions: ReleaseStep;
  readonly drainProviderCatalogs: ReleaseStep;
  readonly shutdownProviders: ReleaseStep;
  readonly saveStoppedBackgroundCommands: ReleaseStep;
  readonly shutdownProjectCommands: ReleaseStep;
  readonly shutdownTerminal: ReleaseStep;
  readonly stopWatchers: ReleaseStep;
  readonly shutdownCleanupWorker: ReleaseStep;
  readonly shutdownCiWatcher: ReleaseStep;
  readonly drainSnapshotPinsAndTurnStatus: ReleaseStep;
  readonly disposeRuntime: ReleaseStep;
  readonly writeAcceptedTurnOutput: (capture: CaptureCleanupFailure, saveAttemptsUntil: number) => Promise<void>;
  readonly stopPostTurnObservers: ReleaseStep;
  readonly closePersistenceScope: ReleaseStep;
  readonly closeDatabaseWriter: ReleaseStep;
  readonly stopTransportPush: ReleaseStep;
  readonly closeTransports: ReleaseStep;
  readonly closeDatabase: ReleaseStep;
}

/**
 * Releases services in order, then saves accepted output independently of a hung service finalizer.
 * This runs outside the server runner: disposing that runner must not interrupt the protected saves.
 */
export function releaseServer(steps: ServerReleaseSteps, options: {
  readonly setPhase: (phase: string) => void;
  readonly getPhase: () => string;
  readonly onServicesOverrun: () => void;
}): Effect.Effect<void, ServerShutdownFailed> {
  return Effect.clockWith((clock) => Effect.tryPromise({
    try: async () => {
      let firstFailure: ServerShutdownFailed | undefined;
      const capture: CaptureCleanupFailure = async (cleanup) => {
        const phase = options.getPhase();
        try { await cleanup(); }
        catch (cause) {
          firstFailure ??= new ServerShutdownFailed({ phase, cause });
        }
      };
      const run = async (phase: string, step: ReleaseStep) => {
        options.setPhase(phase);
        await step(capture);
      };

      // Keep the phase race explicit. A service callback may still run after its deadline;
      // it must never own or block the continuation that saves and closes persistence.
      await runShutdownPhases({
        stopServices: async () => {
          await run("begin shutdown", steps.beginShutdown);
          await run("drain admitted transport work", steps.drainAdmittedTransport);
          await run("detach message transport", steps.detachMessageTransport);
          await run("close IPC push server", steps.closeIpcPushServer);
          await run("close external thread-control runtime", steps.closeExternalThreadControl);
          await run("close mcode MCP server", steps.closeMcodeMcpServer);
          await run("stop agent sessions", steps.stopAgentSessions);
          await run("drain provider catalogs", steps.drainProviderCatalogs);
          // Provider backstops report their own finer-grained phases.
          await steps.shutdownProviders(capture);
          await run("save stopped background commands", steps.saveStoppedBackgroundCommands);
          await run("shutdown Project commands", steps.shutdownProjectCommands);
          await run("shutdown terminal service", steps.shutdownTerminal);
          await steps.stopWatchers(capture);
          await run("shutdown cleanup worker", steps.shutdownCleanupWorker);
          await run("shutdown CI watcher", steps.shutdownCiWatcher);
          await run("drain snapshot pins and turn status saves", steps.drainSnapshotPinsAndTurnStatus);
          await run("dispose Effect runtime", steps.disposeRuntime);
        },
        persist: async (saveAttemptsUntil) => {
          options.setPhase("write accepted turn output");
          await steps.writeAcceptedTurnOutput(capture, saveAttemptsUntil);
          await steps.stopPostTurnObservers(capture);
          try { await run("close persistence scope", steps.closePersistenceScope); }
          finally { await run("close application database writer", steps.closeDatabaseWriter); }
        },
        onServicesOverrun: options.onServicesOverrun,
      }, {
        now: () => clock.currentTimeMillisUnsafe(),
        schedule: (callback, delayMs) => startBoundary(
          clock.sleep(Duration.millis(delayMs)).pipe(Effect.andThen(() => Effect.sync(callback))),
        ),
      });
      await steps.stopTransportPush(capture);
      await run("close HTTP and WebSocket servers", steps.closeTransports);
      await run("close database", steps.closeDatabase);
      if (firstFailure) throw firstFailure;
    },
    catch: (cause) => cause instanceof ServerShutdownFailed
      ? cause
      : new ServerShutdownFailed({ phase: options.getPhase(), cause }),
  }));
}
