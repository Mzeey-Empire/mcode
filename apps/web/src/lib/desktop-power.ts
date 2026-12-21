/**
 * Desktop power-state reporting.
 *
 * Derives a single "server busy" boolean from renderer state (running agent
 * turns + open terminal sessions) and forwards changes to the Electron main
 * process via `desktopBridge.setServerBusy`. While busy, the main process
 * holds a power save blocker so the OS does not suspend the machine mid-turn.
 *
 * No-op in browser builds where `desktopBridge` is absent.
 */

import { useThreadStore } from "@/stores/threadStore";
import { useTerminalStore } from "@/features/terminal/state/terminalStore";
import type { BoundaryRunner } from "@mcode/shared/effect";
import { Context, Data, Effect, Exit, Fiber, Layer, Scope } from "effect";

/** Trailing-edge debounce so rapid turn/terminal churn does not flap the blocker. */
const BUSY_DEBOUNCE_MS = 1_000;

/**
 * Derive the busy flag from store snapshots: busy while any agent turn is
 * running or any terminal session is open. Exported for unit testing.
 */
export function computeServerBusy(
  runningThreadIds: ReadonlySet<string>,
  terminals: Record<string, readonly unknown[]>,
): boolean {
  if (runningThreadIds.size > 0) return true;
  for (const instances of Object.values(terminals)) {
    if (instances.length > 0) return true;
  }
  return false;
}

/** Read the current busy state from the live stores. */
function currentBusy(): boolean {
  return computeServerBusy(
    useThreadStore.getState().runningThreadIds,
    useTerminalStore.getState().terminals,
  );
}

/** Renderer-owned power reporting, with synchronous admission closure. */
export interface DesktopPowerControl {
  readonly start: () => void;
  readonly closeAdmission: () => void;
  readonly dispose: Effect.Effect<void>;
}

/** Owns desktop power subscriptions, delayed updates and IPC fibers. */
export class DesktopPower extends Context.Service<DesktopPower, DesktopPowerControl>()("mcode/web/DesktopPower") {}

class DesktopPowerIpcFailed extends Data.TaggedError("DesktopPowerIpcFailed") {}

let activePower: DesktopPowerControl | null = null;

/** Adds power reporting to the renderer runtime without starting it during layer construction. */
export function makeDesktopPowerLayer(runner: Pick<BoundaryRunner<never>, "start">) {
  return Layer.effect(DesktopPower, Effect.gen(function* () {
    const scope = yield* Scope.fork(yield* Effect.scope);
    let started = false;
    let closed = false;
    let lastSent: boolean | null = null;
    let pending: Fiber.Fiber<void> | null = null;
    const unsubscribes: Array<() => void> = [];

    const sendIfChanged = Effect.suspend(() => {
      if (closed) return Effect.void;
      const busy = currentBusy();
      if (busy === lastSent) return Effect.void;
      lastSent = busy;
      return Effect.tryPromise({
        try: async () => { await window.desktopBridge?.setServerBusy?.(busy); },
        catch: () => new DesktopPowerIpcFailed(),
      }).pipe(Effect.catchTag("DesktopPowerIpcFailed", () => Effect.void));
    });

    const closeAdmission = () => {
      if (closed) return;
      closed = true;
      for (const unsubscribe of unsubscribes.splice(0)) unsubscribe();
      pending?.interruptUnsafe();
    };
    yield* Scope.addFinalizer(scope, Effect.sync(closeAdmission));

    const power: DesktopPowerControl = {
      start: () => {
        if (started || closed || typeof window === "undefined" || !window.desktopBridge?.setServerBusy) return;
        started = true;
        const scheduleUpdate = () => {
          if (closed) return;
          pending?.interruptUnsafe();
          runner.start(Effect.gen(function* () {
            pending = yield* Effect.forkIn(
              Effect.sleep(BUSY_DEBOUNCE_MS).pipe(Effect.andThen(sendIfChanged)),
              scope,
              { startImmediately: true },
            );
          }));
        };
        unsubscribes.push(useThreadStore.subscribe(scheduleUpdate), useTerminalStore.subscribe(scheduleUpdate));
        // A reload during a turn must re-acquire the blocker without a one-second gap.
        runner.start(Effect.forkIn(sendIfChanged, scope, { startImmediately: true }));
      },
      closeAdmission,
      dispose: Scope.close(scope, Exit.void),
    };
    activePower = power;
    yield* Effect.addFinalizer(() => Effect.sync(() => {
      if (activePower === power) activePower = null;
    }));
    return power;
  }));
}

/**
 * Start reporting server-busy state to the desktop main process.
 * Call once at app bootstrap; subsequent calls are no-ops. Does nothing in
 * browser builds (no `desktopBridge`).
 */
export function initDesktopPowerReporting(): void {
  activePower?.start();
}
