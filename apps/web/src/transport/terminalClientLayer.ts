import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Context, Data, Effect, Exit, Fiber, Layer, Scope } from "effect";
import type { TerminalCheckpoint, TerminalClientSubscription } from "@/features/terminal/adapters/terminal-client";
import { onPtyData, onPtyExit, onPtyReconnectGap } from "@/features/terminal/adapters/pty-data-registry";

/** Upper bound for each renderer-side terminal cleanup phase. */
export const TERMINAL_CLEANUP_TIMEOUT_MS = 2_000;

class TerminalRpcFailed extends Data.TaggedError("TerminalRpcFailed")<{ readonly cause: unknown }> {}
class TerminalDeadlineExceeded extends Data.TaggedError("TerminalDeadlineExceeded") {}

/** Retains DOM fake-timer compatibility while cancellation belongs to the Effect scope. */
export const terminalDeadlineWait = (milliseconds: number) => Effect.scoped(Effect.gen(function* () {
  let finish = () => {};
  yield* Effect.acquireRelease(
    Effect.sync(() => setTimeout(() => finish(), milliseconds)),
    (timer) => Effect.sync(() => clearTimeout(timer)),
  );
  yield* Effect.callback<void>((resume) => { finish = () => resume(Effect.void); });
}));

/** Promise seam used by terminal adapters and renderer cleanup. */
export interface TerminalClientControl {
  readonly deadline: <A>(promise: Promise<A>) => Promise<A>;
  readonly detach: (
    checkpoint: Promise<TerminalCheckpoint | undefined> | undefined,
    save: (state: TerminalCheckpoint) => Promise<unknown>,
    pause: () => Promise<void>,
  ) => Promise<void>;
  readonly subscribe: (ptyId: string, subscription: TerminalClientSubscription) => () => void;
  readonly finishCleanup: (detach: Promise<void>, cleanup: () => void) => Promise<void>;
  readonly closeAdmission: () => void;
  readonly dispose: Effect.Effect<void>;
}

/** Owns terminal deadlines and PTY subscriptions in the renderer runtime. */
export class TerminalClients extends Context.Service<TerminalClients, TerminalClientControl>()("mcode/web/TerminalClients") {}

let activeClients: TerminalClientControl | null = null;

/** Uses the renderer clock when available and a scoped DOM timer for standalone callers. */
export function withTerminalDeadline<A>(promise: Promise<A>): Promise<A> {
  return activeClients ? activeClients.deadline(promise) : deadline(promise, runBoundary, terminalDeadlineWait);
}

/** Bounds renderer disposal independently of the client's sequential detach phases. */
export function finishTerminalCleanup(detach: Promise<void>, cleanup: () => void): Promise<void> {
  return activeClients ? activeClients.finishCleanup(detach, cleanup) : withTerminalDeadline(detach).catch(() => {}).finally(cleanup);
}

function deadline<A>(promise: Promise<A>, run: BoundaryRunner<never>["run"], wait: (ms: number) => Effect.Effect<void>, scope?: Scope.Scope): Promise<A> {
  const operation = Effect.tryPromise({ try: () => promise, catch: (cause) => new TerminalRpcFailed({ cause }) }).pipe(
    Effect.raceFirst(wait(TERMINAL_CLEANUP_TIMEOUT_MS).pipe(Effect.andThen(Effect.fail(new TerminalDeadlineExceeded())))),
  );
  return run((scope ? operation.pipe(Effect.forkIn(scope), Effect.flatMap(Fiber.join)) : operation).pipe(
    Effect.map((value) => ({ ok: true, value } as const)),
    Effect.catchTags({
      TerminalRpcFailed: ({ cause }) => Effect.succeed({ ok: false, cause } as const),
      TerminalDeadlineExceeded: () => Effect.succeed({ ok: false, cause: new Error("Terminal operation timed out") } as const),
    }),
  )).then((result) => {
    if (!result.ok) throw result.cause;
    return result.value;
  });
}

/** Acquires an attachment synchronously; its caller or the owning scope can release it. */
export function subscribeTerminal(ptyId: string, subscription: TerminalClientSubscription, scope?: Scope.Scope, start = startBoundary): () => void {
  const attachment = scope ? Scope.forkUnsafe(scope) : Scope.makeUnsafe();
  let closed = false;
  const unsubs: Array<() => void> = [];
  const unsubscribe = () => {
    if (closed) return;
    closed = true;
    for (const release of unsubs) release();
  };
  start(Effect.acquireRelease(Effect.sync(() => {
    if (subscription.onData) unsubs.push(onPtyData(ptyId, (event) => { if (!closed) subscription.onData?.(event); }));
    if (subscription.onExit) unsubs.push(onPtyExit(ptyId, (detail) => {
      if (!closed) subscription.onExit?.({
        seq: detail.seq,
        runSeq: detail.runSeq,
        ptyId: detail.ptyId, code: detail.code, state: "exited",
        exit: { code: detail.exitCode === undefined ? detail.code : detail.exitCode, signal: null, reason: "natural" },
      });
    }));
    if (subscription.onReconnectGap) unsubs.push(onPtyReconnectGap(ptyId, () => { if (!closed) subscription.onReconnectGap?.(); }));
    return unsubscribe;
  }), (release) => Effect.sync(release)).pipe(Effect.provideService(Scope.Scope, attachment)));
  return () => { unsubscribe(); start(Scope.close(attachment, Exit.void)); };
}

/** Preserves the two sequential bounded phases of legacy detach. */
export async function detachTerminal(
  checkpoint: Promise<TerminalCheckpoint | undefined> | undefined,
  save: (state: TerminalCheckpoint) => Promise<unknown>,
  pause: () => Promise<void>,
  bounded: TerminalClientControl["deadline"] = withTerminalDeadline,
): Promise<void> {
  const state = checkpoint ? await bounded(checkpoint).catch(() => undefined) : undefined;
  await bounded((state ? save(state) : Promise.resolve()).catch(() => undefined).then(pause));
}

/** Adds lazy terminal resources to the existing runtime; tests inject Effect.sleep. */
export function makeTerminalClientLayer(runner: BoundaryRunner<never>, wait: (ms: number) => Effect.Effect<void> = terminalDeadlineWait) {
  return Layer.effect(TerminalClients, Effect.gen(function* () {
    const scope = yield* Scope.fork(yield* Effect.scope);
    const releases = new Set<() => void>();
    const cleanups = new Set<Promise<void>>();
    let closed = false;
    const closeAdmission = () => {
      closed = true;
      for (const release of releases) release();
      releases.clear();
    };
    const control: TerminalClientControl = {
      deadline: (promise) => deadline(promise, runner.run, wait, scope),
      detach: (checkpoint, save, pause) => detachTerminal(checkpoint, save, pause, control.deadline),
      subscribe: (ptyId, subscription) => {
        if (closed) return () => {};
        const release = subscribeTerminal(ptyId, subscription, scope, runner.start);
        const unsubscribe = () => { release(); releases.delete(unsubscribe); };
        releases.add(unsubscribe);
        return unsubscribe;
      },
      closeAdmission,
      finishCleanup: (detach, cleanup) => {
        const pending = control.deadline(detach).catch(() => {}).finally(() => { cleanups.delete(pending); cleanup(); });
        cleanups.add(pending);
        return pending;
      },
      dispose: Effect.sync(closeAdmission).pipe(
        Effect.andThen(Effect.promise(() => Promise.allSettled(cleanups))),
        Effect.andThen(Scope.close(scope, Exit.void)),
      ),
    };
    activeClients = control;
    yield* Effect.addFinalizer(() => Effect.sync(() => {
      closeAdmission();
      if (activeClients === control) activeClients = null;
    }));
    return control;
  }));
}
