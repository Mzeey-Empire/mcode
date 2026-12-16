import type { PullRequestSavedCopy } from "@mcode/contracts/pull-request-saved-copy";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Context, Data, Effect, Exit, Layer, Scope } from "effect";
import type { SavedCopyKeyParts, SavedCopyStore } from "@/features/pull-requests/state/pullRequestSavedCopies";

type OpenStorage = () => Promise<SavedCopyStore | null>;
type SavedCopySession = Pick<SavedCopyKeyParts, "serverOrigin" | "host" | "viewerNodeId">;

class SavedCopyStorageFailed extends Data.TaggedError("SavedCopyStorageFailed")<{ readonly cause: unknown }> {}

/** Lazy store collaborators keep renderer bootstrap independent of the PR stores. */
export interface SavedCopySyncSubscriptions {
  readonly detail: () => () => void;
  readonly code: () => () => void;
  readonly viewer: () => () => void;
  readonly initialize: () => void;
  readonly reset: () => void;
}

/** A storage read's existing viewer, generation and visible-surface fences. */
export interface SavedCopyHydration {
  readonly key: string;
  readonly isCurrent: () => boolean;
  readonly apply: (copy: PullRequestSavedCopy, store: SavedCopyStore) => void;
}

/** Record construction and signature bookkeeping stay with the plain PR projections. */
export interface SavedCopyWrite {
  readonly copy: Omit<PullRequestSavedCopy, "bytes">;
  readonly isCurrent: () => boolean;
  readonly saved: () => void;
}

/** Owns PR subscriptions, first-change write windows and storage continuations. */
export interface PullRequestSavedCopySyncControl {
  readonly install: (subscriptions: SavedCopySyncSubscriptions) => void;
  readonly stop: () => void;
  readonly invalidate: () => void;
  readonly hydrate: (open: OpenStorage, request: SavedCopyHydration | null) => Promise<void>;
  readonly scheduleWrite: (key: string, open: OpenStorage, prepare: () => SavedCopyWrite | null) => void;
  readonly cancelWrite: (key: string) => void;
  readonly remove: (open: OpenStorage, key: string) => void;
  readonly retainOnlyViewer: (open: OpenStorage, session: SavedCopySession) => void;
  readonly closeAdmission: () => void;
  readonly dispose: Effect.Effect<void>;
}

/** PR saved-copy ownership within the existing renderer runtime. */
export class PullRequestSavedCopySync extends Context.Service<PullRequestSavedCopySync, PullRequestSavedCopySyncControl>()("mcode/web/PullRequestSavedCopySync") {}

let activeSync: PullRequestSavedCopySyncControl | null = null;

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

/** Supports standalone facade consumers without creating another ManagedRuntime. */
export function pullRequestSavedCopySync(): PullRequestSavedCopySyncControl {
  if (!activeSync) {
    const scope = Scope.makeUnsafe();
    activeSync = makeControl(scope, { run: runBoundary, start: startBoundary }, timerWait);
    startBoundary(Scope.addFinalizer(scope, Effect.sync(activeSync.closeAdmission)));
  }
  return activeSync;
}

/** Composes into renderer shutdown; tests inject Effect.sleep for TestClock. */
export function makePullRequestSavedCopySyncLayer(
  runner: BoundaryRunner<never>,
  wait: (milliseconds: number) => Effect.Effect<void> = timerWait,
) {
  return Layer.effect(PullRequestSavedCopySync, Effect.gen(function* () {
    if (activeSync) yield* activeSync.dispose;
    const scope = yield* Scope.fork(yield* Effect.scope);
    const control = makeControl(scope, runner, wait);
    activeSync = control;
    yield* Effect.addFinalizer(() => Effect.sync(control.closeAdmission));
    return control;
  }));
}

function makeControl(
  scope: Scope.Closeable,
  runner: BoundaryRunner<never>,
  wait: (milliseconds: number) => Effect.Effect<void>,
): PullRequestSavedCopySyncControl {
  let closed = false;
  let revision = 0;
  let workScope: Scope.Closeable | null = null;
  let installation: { cancel: () => void; reset: () => void } | null = null;
  const writes = new Map<string, () => void>();
  const start = (program: Effect.Effect<void>, owner: Scope.Closeable) => {
    let interrupt = () => {};
    runner.start(Effect.gen(function* () {
      const fiber = yield* Effect.forkIn(program, owner, { startImmediately: true });
      interrupt = () => fiber.interruptUnsafe();
    }));
    return () => interrupt();
  };
  const startWork = (program: Effect.Effect<void>) => {
    if (closed) return () => {};
    workScope ??= Scope.forkUnsafe(scope);
    return start(program, workScope);
  };
  const storage = <A>(action: string, operation: () => Promise<A>) => Effect.tryPromise({
    try: operation,
    catch: (cause) => new SavedCopyStorageFailed({ cause }),
  }).pipe(Effect.catchTag("SavedCopyStorageFailed", ({ cause }) => Effect.sync(() => {
    console.warn(`Pull request saved copies: could not ${action}`, cause);
    return null;
  })));
  const invalidate = () => {
    revision++;
    for (const cancel of writes.values()) cancel();
    writes.clear();
    const previous = workScope;
    workScope = null;
    if (previous) runner.start(Scope.close(previous, Exit.void));
  };
  const stop = () => {
    const previous = installation;
    installation = null;
    previous?.cancel();
    invalidate();
    previous?.reset();
  };
  const closeAdmission = () => { closed = true; stop(); };
  return {
    install(subscriptions) {
      if (closed || installation) return;
      const owner = Scope.forkUnsafe(scope);
      installation = { cancel: () => { runner.start(Scope.close(owner, Exit.void)); }, reset: subscriptions.reset };
      start(Effect.scoped(Effect.gen(function* () {
        for (const subscribe of [subscriptions.detail, subscriptions.code, subscriptions.viewer]) {
          yield* Effect.acquireRelease(Effect.sync(subscribe), (unsubscribe) => Effect.sync(unsubscribe));
        }
        subscriptions.initialize();
        yield* Effect.never;
      })), owner);
    },
    stop,
    invalidate,
    hydrate(open, request) {
      if (closed || !request) return Promise.resolve();
      const startedRevision = revision;
      return new Promise<void>((resolve) => {
        startWork(Effect.gen(function* () {
          const store = yield* storage("open storage", open);
          if (!store || !request.isCurrent()) return;
          const copy = yield* storage("read a copy", () => store.load(request.key));
          if (copy && !closed && revision === startedRevision && request.isCurrent()) request.apply(copy, store);
        }).pipe(Effect.ensuring(Effect.sync(resolve))));
      });
    },
    scheduleWrite(key, open, prepare) {
      if (closed || writes.has(key)) return;
      const startedRevision = revision;
      const cancel = startWork(Effect.gen(function* () {
        yield* wait(1_000);
        writes.delete(key);
        const request = prepare();
        if (!request) return;
        const store = yield* storage("open storage", open);
        if (!store || !request.isCurrent()) return;
        const saved = yield* storage("save a copy", () => store.save(request.copy));
        if (saved !== null && !closed && revision === startedRevision && request.isCurrent()) request.saved();
      }));
      writes.set(key, cancel);
    },
    cancelWrite(key) { writes.get(key)?.(); writes.delete(key); },
    remove(open, key) {
      startWork(Effect.gen(function* () {
        const store = yield* storage("open storage", open);
        if (store) yield* storage("delete a copy", () => store.remove(key));
      }));
    },
    retainOnlyViewer(open, session) {
      startWork(Effect.gen(function* () {
        const store = yield* storage("open storage", open);
        if (store) yield* storage("delete another account's copies", () => store.retainOnlyViewer(session));
      }));
    },
    closeAdmission,
    dispose: Effect.sync(closeAdmission).pipe(Effect.andThen(Scope.close(scope, Exit.void))),
  };
}
