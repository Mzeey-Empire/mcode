import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Context, Data, Effect, Exit, Layer, Scope } from "effect";

class DraftConfirmationFailed extends Data.TaggedError("DraftConfirmationFailed")<{ readonly cause: unknown }> {}

/** Store operations are supplied only when a composer or queued submission needs them. */
export interface DraftSubmissionReconciliation {
  readonly pending: () => readonly string[];
  readonly confirm: (messageIds: readonly string[]) => Promise<ReadonlySet<string>>;
  readonly settle: (messageId: string, admitted: boolean) => void;
  readonly reconcile: (messageIds: readonly string[], admitted: ReadonlySet<string>) => void;
}

/** Owns confirmations and queue listeners without owning persisted draft state. */
export interface DraftSubmissionsControl {
  readonly closed: boolean;
  readonly begin: (messageId: string) => boolean;
  readonly settled: (messageId: string) => void;
  readonly failed: (bridge: DraftSubmissionReconciliation, messageId: string) => Promise<void>;
  readonly reconcile: (bridge: DraftSubmissionReconciliation, attempt?: number) => Promise<void>;
  readonly watchComposer: (bridge: DraftSubmissionReconciliation) => () => void;
  readonly watchHolds: (install: () => () => void) => () => void;
  readonly closeAdmission: () => void;
  readonly dispose: Effect.Effect<void>;
}

/** Renderer lifetime for draft admission checks and their queued holds. */
export class DraftSubmissions extends Context.Service<DraftSubmissions, DraftSubmissionsControl>()("mcode/web/DraftSubmissions") {}

const CONFIRMATION_RETRY_DELAYS_MS = [5_000, 30_000];
let activeSubmissions: DraftSubmissionsControl | null = null;

function timerWait(milliseconds: number): Effect.Effect<void> {
  return Effect.scoped(Effect.gen(function* () {
    let finish = () => {};
    yield* Effect.acquireRelease(
      Effect.sync(() => setTimeout(() => finish(), milliseconds)),
      (timer) => Effect.sync(() => clearTimeout(timer)),
    );
    yield* Effect.callback<void>((resume) => { finish = () => resume(Effect.void); });
  }));
}

/** Preserves standalone facade consumers without creating another runtime. */
export function draftSubmissions(): DraftSubmissionsControl {
  if (!activeSubmissions) {
    const scope = Scope.makeUnsafe();
    activeSubmissions = makeControl(scope, { run: runBoundary, start: startBoundary }, timerWait);
    startBoundary(Scope.addFinalizer(scope, Effect.sync(activeSubmissions.closeAdmission)));
  }
  return activeSubmissions;
}

/** Composes into the renderer runtime; tests inject Effect.sleep for TestClock. */
export function makeDraftSubmissionsLayer(
  runner: BoundaryRunner<never>,
  wait: (milliseconds: number) => Effect.Effect<void> = timerWait,
) {
  return Layer.effect(DraftSubmissions, Effect.gen(function* () {
    if (activeSubmissions) yield* activeSubmissions.dispose;
    const scope = yield* Scope.fork(yield* Effect.scope);
    const control = makeControl(scope, runner, wait);
    activeSubmissions = control;
    yield* Effect.addFinalizer(() => Effect.sync(control.closeAdmission));
    return control;
  }));
}

function makeControl(
  scope: Scope.Closeable,
  runner: BoundaryRunner<never>,
  wait: (milliseconds: number) => Effect.Effect<void>,
): DraftSubmissionsControl {
  const inFlightMessageIds = new Set<string>();
  const interrupts = new Set<() => void>();
  let closed = false;
  const start = (program: Effect.Effect<void>, owner = scope) => {
    let interrupt = () => {};
    const cancel = () => interrupt();
    if (!closed) runner.start(Effect.gen(function* () {
      interrupts.add(cancel);
      const fiber = yield* Effect.forkIn(program.pipe(
        Effect.ensuring(Effect.sync(() => { interrupts.delete(cancel); })),
      ), owner, { startImmediately: true });
      interrupt = () => fiber.interruptUnsafe();
    }));
    return cancel;
  };
  const run = (program: Effect.Effect<void>) => closed ? Promise.resolve() : new Promise<void>((resolve) => {
    start(program.pipe(Effect.ensuring(Effect.sync(resolve))));
  });
  const confirm = (bridge: DraftSubmissionReconciliation, ids: readonly string[]) => Effect.tryPromise({
    try: () => bridge.confirm(ids),
    catch: (cause) => new DraftConfirmationFailed({ cause }),
  }).pipe(Effect.catchTag("DraftConfirmationFailed", () => Effect.succeed(null)));
  const retry = (bridge: DraftSubmissionReconciliation, attempt: number, owner: Scope.Closeable) => {
    const delay = CONFIRMATION_RETRY_DELAYS_MS[attempt];
    if (delay !== undefined) start(wait(delay).pipe(Effect.andThen(reconcile(bridge, attempt + 1, owner))), owner);
  };
  const reconcile = (bridge: DraftSubmissionReconciliation, attempt: number, owner: Scope.Closeable): Effect.Effect<void> => Effect.gen(function* () {
    const ids = bridge.pending().filter((id) => !inFlightMessageIds.has(id));
    if (closed || ids.length === 0) return;
    const found = yield* confirm(bridge, ids);
    if (closed) return;
    if (found) bridge.reconcile(ids, found);
    else retry(bridge, attempt, owner);
  });
  const closeAdmission = () => {
    closed = true;
    inFlightMessageIds.clear();
    for (const interrupt of interrupts) interrupt();
  };
  return {
    get closed() { return closed; },
    begin(messageId) {
      if (closed) return false;
      inFlightMessageIds.add(messageId);
      return true;
    },
    settled(messageId) { inFlightMessageIds.delete(messageId); },
    failed(bridge, messageId) {
      return run(Effect.gen(function* () {
        const found = yield* confirm(bridge, [messageId]);
        if (closed) return;
        if (found) bridge.settle(messageId, found.has(messageId));
        else {
          inFlightMessageIds.delete(messageId);
          retry(bridge, 0, scope);
        }
      }));
    },
    reconcile: (bridge, attempt = 0) => run(reconcile(bridge, attempt, scope)),
    watchComposer(bridge) {
      if (closed) return () => {};
      const composerScope = Scope.forkUnsafe(scope);
      start(reconcile(bridge, 0, composerScope), composerScope);
      return () => { runner.start(Scope.close(composerScope, Exit.void)); };
    },
    watchHolds(install) {
      return start(Effect.scoped(Effect.gen(function* () {
        yield* Effect.acquireRelease(Effect.sync(install), (unsubscribe) => Effect.sync(unsubscribe));
        yield* Effect.never;
      })));
    },
    closeAdmission,
    dispose: Effect.sync(closeAdmission).pipe(Effect.andThen(Scope.close(scope, Exit.void))),
  };
}
