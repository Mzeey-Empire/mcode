import { launchFixInstallable, type LaunchFailure, type LaunchFix, type LaunchState } from "@mcode/contracts/launch";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Effect } from "effect";
import type { ApplicationUpdates, UpdateStatus } from "../application-updates/index.js";
import { LaunchOperationFailed } from "../launch-record/scope.js";
import type { LaunchController } from "./launch-controller.js";

type LaunchUpdates = Pick<ApplicationUpdates, "initialize" | "subscribe" | "getUpdateStatus" | "checkForUpdatesNow" | "downloadUpdate" | "installUpdate">;

/** Connect updater results to the failure card without needing a running server. */
export class LaunchFixDriver {
  private initialized = false;
  private failure: LaunchFailure | null = null;
  constructor(
    private readonly launch: Pick<LaunchController, "getState" | "dispatch">,
    private readonly updates: LaunchUpdates,
    private readonly runner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary },
  ) {}

  /** Initialize on the first failure or connection, and check each new migration failure once. */
  observe(state: LaunchState): void {
    if (state.kind !== "failed" && state.kind !== "ready") {
      this.failure = null;
      return;
    }
    if (!this.initialized) {
      this.initialized = true;
      this.updates.initialize();
      this.runner.start(Effect.scoped(Effect.gen({ self: this }, function* () {
        yield* Effect.acquireRelease(
          Effect.sync(() => this.updates.subscribe((status) => this.observeStatus(status))),
          (unsubscribe) => Effect.sync(unsubscribe),
        );
        yield* Effect.never;
      })));
    }
    if (state.kind !== "failed" || state.failure === this.failure) return;
    this.failure = state.failure;
    if (state.fix?.kind === "checking") this.runner.start(this.check(state.failure));
  }

  private setFix(fix: LaunchFix): void {
    this.launch.dispatch({ type: "fix", fix });
  }

  private observeStatus(status: UpdateStatus): void {
    const state = this.launch.getState();
    if (state.kind !== "failed" || !state.fix || !["checking", "none", "check-failed"].includes(state.fix.kind)) return;
    if (status.state === "available" || status.state === "downloaded") this.setFix({ kind: "found", version: status.version });
    else if (state.fix.kind === "checking") {
      if (status.state === "not-available") this.setFix({ kind: "none" });
      if (status.state === "error" && status.failedOperation === "check") this.setFix({ kind: "check-failed" });
    }
  }

  private operation<A>(name: string, work: () => Promise<A>): Effect.Effect<A, LaunchOperationFailed> {
    return Effect.tryPromise({ try: work, catch: (cause) => new LaunchOperationFailed({ operation: name, cause }) });
  }

  private check(failure: LaunchFailure): Effect.Effect<void> {
    return withTimeout(this.operation("check-update", () => this.updates.checkForUpdatesNow())).pipe(
      Effect.match({
        onSuccess: (status) => { if (this.failure === failure) this.observeStatus(status); },
        onFailure: (error) => console.error("Launch fix: checking for a newer version failed", error.cause),
      }),
      Effect.tap(() => Effect.sync(() => {
        const state = this.launch.getState();
        if (state.kind === "failed" && state.failure === failure && state.fix?.kind === "checking") this.setFix({ kind: "check-failed" });
      })),
    );
  }

  /** Ignore duplicate presses; download if necessary, then install with explicit confirmation. */
  installUpdate(): Promise<void> {
    return this.runner.run(Effect.gen({ self: this }, function* () {
      const state = this.launch.getState();
      if (state.kind !== "failed" || !launchFixInstallable(state.fix)) return;
      const failure = state.failure;
      this.setFix({ kind: "installing", version: state.fix?.kind === "found" ? state.fix.version : null });
      const installed = yield* this.installDownloadedUpdate().pipe(Effect.match({
        onSuccess: (started) => started,
        onFailure: (error) => { console.error("Launch fix: installing a newer version failed", error.cause); return false; },
      }));
      if (installed) return;
      const current = this.launch.getState();
      if (current.kind === "failed" && current.failure === failure) this.setFix({ kind: "install-failed" });
    }));
  }

  private installDownloadedUpdate(): Effect.Effect<boolean, LaunchOperationFailed> {
    return Effect.gen({ self: this }, function* () {
      let status = this.updates.getUpdateStatus();
      if (!["downloaded", "available", "downloading"].includes(status.state)) {
        status = yield* withTimeout(this.operation("check-update", () => this.updates.checkForUpdatesNow()));
      }
      if (status.state === "available" || status.state === "downloaded") this.setFix({ kind: "installing", version: status.version });
      if (status.state === "available" || status.state === "downloading") status = yield* this.download(status.state === "available");
      if (status.state !== "downloaded") return false;
      this.setFix({ kind: "installing", version: status.version });
      const result = yield* withTimeout(this.operation("install-update", () => this.updates.installUpdate({ confirmed: true })));
      return result.kind === "started";
    });
  }

  private download(start: boolean): Effect.Effect<UpdateStatus, LaunchOperationFailed> {
    return Effect.scoped(Effect.gen({ self: this }, function* () {
      let publish = (_status: UpdateStatus) => {};
      yield* Effect.acquireRelease(
        Effect.sync(() => this.updates.subscribe((status) => publish(status))),
        (unsubscribe) => Effect.sync(unsubscribe),
      );
      const completed = Effect.callback<UpdateStatus>((resume) => {
        publish = (status) => {
          if (status.state === "downloaded" || status.state === "error" || status.state === "not-available") resume(Effect.succeed(status));
        };
        const current = this.updates.getUpdateStatus();
        if (current.state === "downloaded" || current.state === "error") resume(Effect.succeed(current));
      });
      const download = start
        ? this.operation("download-update", () => this.updates.downloadUpdate()).pipe(Effect.andThen(Effect.never))
        : Effect.never;
      return yield* withTimeout(Effect.raceFirst(completed, download), 15 * 60_000);
    }));
  }
}

function withTimeout<A>(operation: Effect.Effect<A, LaunchOperationFailed>, milliseconds = 120_000): Effect.Effect<A, LaunchOperationFailed> {
  return Effect.scoped(Effect.gen(function* () {
    let expire = () => {};
    // Existing updater tests drive Node's fake timers; the scope owns the native handle.
    yield* Effect.acquireRelease(
      Effect.sync(() => setTimeout(() => expire(), milliseconds)),
      (timer) => Effect.sync(() => clearTimeout(timer)),
    );
    const timeout = Effect.callback<never, LaunchOperationFailed>((resume) => {
      expire = () => resume(Effect.fail(new LaunchOperationFailed({ operation: "update-timeout", cause: new Error("Update operation timed out") })));
    });
    return yield* Effect.raceFirst(operation, timeout);
  }));
}
