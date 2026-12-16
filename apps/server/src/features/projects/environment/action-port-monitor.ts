import type { WorkspaceEnvironmentActionPort } from "@mcode/contracts/models/workspace-environment";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { ActionPortDetector, type ActionPortCandidate } from "./action-port-detector.js";
import { probeActionPortEffect } from "./action-port-probe.js";

/** Server-owned parent scope for the monitors of individual action commands. */
export class ActionPortMonitors extends Context.Service<ActionPortMonitors, Scope.Scope>()("@mcode/server/ActionPortMonitors") {}

/** Releases every command's probes and polling when the server runtime closes. */
export const ActionPortMonitorsLive = Layer.effect(ActionPortMonitors, Effect.scope);

/** Owns candidate and reachability probes for exactly one running command. */
export class ActionPortMonitor {
  private readonly detector = new ActionPortDetector();
  private readonly candidates: ActionPortCandidate[] = [];
  private readonly probing = new Set<ActionPortCandidate>();
  private port: WorkspaceEnvironmentActionPort | null = null;
  private timer: Scope.Closeable | null = null;
  private readonly scope: Scope.Closeable;
  private readonly runner: BoundaryRunner<never>;
  private readonly probePort: typeof probeActionPortEffect;
  private stopped = false;
  private pinned = false;

  constructor(
    private readonly runId: string,
    private readonly timestamp: () => string,
    private readonly publish: (port: WorkspaceEnvironmentActionPort) => void,
    options: {
      scope?: Scope.Scope;
      runner?: BoundaryRunner<never>;
      probe?: typeof probeActionPortEffect;
    } = {},
  ) {
    this.scope = options.scope ? Scope.forkUnsafe(options.scope) : Scope.makeUnsafe();
    this.runner = options.runner ?? { run: runBoundary, start: startBoundary };
    this.probePort = options.probe ?? probeActionPortEffect;
    this.runner.start(Scope.addFinalizer(this.scope, Effect.sync(() => { this.stopped = true; })));
  }

  /**
   * Restricts the monitor to one configured URL and starts probing it now, so reachability is
   * judged on the exact URL the action asked to open rather than on whatever the command prints.
   */
  pin(candidate: ActionPortCandidate): void {
    if (this.stopped || this.pinned) return;
    this.pinned = true;
    this.candidates.push(candidate);
    this.schedule(1_000);
    this.probe(candidate);
  }

  /** Consumes only command output, never the terminal's synthesized echo. */
  write(bytes: Uint8Array): void {
    if (this.stopped || this.pinned) return;
    for (const candidate of this.detector.write(bytes)) {
      this.candidates.push(candidate);
      this.probe(candidate);
    }
    if (!this.timer && this.candidates.length > 0) this.schedule(1_000);
  }

  /** Stops polling and interrupts in-flight TCP probes. */
  stop(): void {
    this.stopped = true;
    this.timer = null;
    this.runner.start(Scope.close(this.scope, Exit.void));
  }

  private schedule(delay: number): void {
    if (this.timer) this.runner.start(Scope.close(this.timer, Exit.void));
    this.timer = Scope.forkUnsafe(this.scope);
    this.runner.start(Effect.acquireRelease(
      Effect.sync(() => {
        const timer = setInterval(() => {
        if (this.port) this.probe(this.port);
        else for (const candidate of this.candidates) this.probe(candidate);
        }, delay);
        timer.unref?.();
        return timer;
      }),
      (timer) => Effect.sync(() => clearInterval(timer)),
    ).pipe(Scope.provide(this.timer)));
  }

  private probe(candidate: ActionPortCandidate): void {
    if (this.stopped || this.probing.has(candidate)) return;
    this.probing.add(candidate);
    this.runner.start(Effect.forkIn(this.probePort(candidate).pipe(
      Effect.map((reachable) => this.acceptProbe(candidate, reachable)),
      Effect.ensuring(Effect.sync(() => { this.probing.delete(candidate); })),
    ), this.scope, { startImmediately: true }));
  }

  private acceptProbe(candidate: ActionPortCandidate, reachable: boolean): void {
    if (this.stopped) return;
    if (!this.port) {
      if (!reachable) return;
      this.port = { ...candidate, runId: this.runId, reachable, detectedAt: this.timestamp() };
      this.detector.confirm();
      this.schedule(5_000);
    } else {
      if (candidate !== this.port || reachable === this.port.reachable) return;
      this.port = { ...this.port, reachable };
    }
    this.publish(this.port);
  }
}
