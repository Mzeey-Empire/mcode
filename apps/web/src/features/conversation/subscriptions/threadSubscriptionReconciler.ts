import type { CanonicalAgentProgressRecovery } from "@mcode/contracts/models/canonical-agent-progress";
import type { SetThreadSubscriptionsInput } from "@mcode/contracts/ws/methods";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Data, Effect, Exit, Fiber, Scope } from "effect";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { recordSubscriptionSkipped } from "@/lib/thread-switch-telemetry";
import { useThreadStore } from "@/stores/threadStore";
import { shownLiveFrames } from "@/stores/thread-store/shown-live-frames";
import type { McodeTransport } from "@/transport/types";
import { getConversationResidency } from "../residency/conversation-residency";
import { readThreadRecord } from "../state";
import { activeThreadSubscriptions, subscriptionRetryWait } from "@/transport/threadSubscriptionsLayer";

export { makeThreadSubscriptionsLayer, ThreadSubscriptions } from "@/transport/threadSubscriptionsLayer";

/** Ordered subscription inputs captured after React commits. */
export interface ThreadSubscriptionInput {
  readonly activeThreadId: string | null;
  readonly desiredThreadIds: readonly string[];
  readonly connectionStatus: ReturnType<typeof import("@/stores/connectionStore").useConnectionStore.getState>["status"];
  readonly runningThreadIds: ReadonlySet<string>;
  readonly canonicalRecoverySignature: string;
}

/** A fresh, independently releasable mounted subscription owner. */
export interface ThreadSubscriptionOwner {
  readonly update: (input: ThreadSubscriptionInput) => void;
  readonly close: () => void;
}

class SubscriptionRequestFailed extends Data.TaggedError("SubscriptionRequestFailed")<{ readonly cause: unknown }> {}
const attempt = <A>(operation: () => Promise<A>) => Effect.tryPromise({
  try: operation, catch: (cause) => new SubscriptionRequestFailed({ cause }),
});

/** Opens on the renderer runner, or a service-free scope for standalone React consumers. */
export function openThreadSubscriptionReconciler(getTransport: () => McodeTransport): ThreadSubscriptionOwner {
  const subscriptions = activeThreadSubscriptions();
  return subscriptions ? subscriptions.open((scope, runner, wait, onClose) => makeOwner(getTransport, runner, scope, wait, onClose))
    : makeOwner(getTransport, { run: runBoundary, start: startBoundary }, Scope.makeUnsafe(), subscriptionRetryWait, () => {});
}

type AtomicSubscriptionInput = {
  readonly input: SetThreadSubscriptionsInput;
  readonly revisions: NonNullable<SetThreadSubscriptionsInput["revisions"]>;
};

function sameThreadIds(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  return left.size === right.size && Array.from(left).every((threadId) => right.has(threadId));
}

function hasCanonicalRecovery(threadIds: readonly string[]): boolean {
  return threadIds.some((threadId) => readThreadRecord(threadId).canonicalAgent.recoveryRequired);
}

function atomicSubscriptionInput(threadIds: string[]): AtomicSubscriptionInput {
  const revisions: NonNullable<SetThreadSubscriptionsInput["revisions"]> = {};
  const progressCursors: NonNullable<SetThreadSubscriptionsInput["progressCursors"]> = {};
  for (const threadId of threadIds) {
    const replica = readThreadRecord(threadId).canonicalAgent;
    revisions[threadId] = replica.revision;
    if (replica.progress) progressCursors[threadId] = { epoch: replica.progress.epoch, sequence: replica.progress.acceptedThrough,
      ...(replica.ownerThreadId ? { ownerThreadId: replica.ownerThreadId } : {}),
      ...(shownLiveFrames.showedAfter(threadId, replica.progress.epoch, replica.progress.acceptedThrough) ? { liveShown: true as const } : {}),
    };
  }
  return { input: { threadIds, revisions, ...(Object.keys(progressCursors).length > 0 ? { progressCursors } : {}) }, revisions };
}

function canonicalRecoveryChanged(
  recovery: CanonicalAgentProgressRecovery,
  revisions: NonNullable<SetThreadSubscriptionsInput["revisions"]>,
): boolean {
  if (recovery.durable.mode === "snapshot") return true;
  const requested = revisions[recovery.threadId];
  if (!requested) return true;
  return [
    recovery.durable.through.conversationRevision > requested.conversationRevision,
    recovery.durable.through.rosterRevision > requested.rosterRevision,
  ].some(Boolean);
}

function refreshConversation(threadId: string): void {
  const residency = getConversationResidency();
  const refresh = residency.isDisplayConversationLeased(threadId)
    ? residency.refreshVisibleConversation(threadId)
    : residency.refresh(threadId, useWorkspaceStore.getState().threads);
  void refresh.catch(() => {});
}

function applyCanonicalRecovery(
  recovery: CanonicalAgentProgressRecovery,
  revisions: NonNullable<SetThreadSubscriptionsInput["revisions"]>,
): void {
  if (!canonicalRecoveryChanged(recovery, revisions)) return;
  const residency = getConversationResidency();
  residency.invalidateConversation(recovery.threadId);
  // Read the selection when the response lands. After a page reload the request goes out before the
  // route selects the thread, and the invalidation above discards the selected thread's first load.
  const selected = useThreadStore.getState().currentThreadId === recovery.threadId;
  if (selected || residency.isDisplayConversationLeased(recovery.threadId)) {
    refreshConversation(recovery.threadId);
  }
}

type AtomicRequest = { readonly epoch: number; readonly signature: string; readonly threadIds: Set<string> };

function makeOwner(
  getTransport: () => McodeTransport,
  runner: BoundaryRunner<never>,
  scope: Scope.Closeable,
  wait: (milliseconds: number) => Effect.Effect<void>,
  onClose: (owner: ThreadSubscriptionOwner) => void,
): ThreadSubscriptionOwner {
  let closed = false;
  let latest: ThreadSubscriptionInput | null = null;
  let previousStatus: ThreadSubscriptionInput["connectionStatus"] | null = null;
  let epoch = 0;
  let signature = "";
  let confirmed = new Set<string>();
  let desired = new Set<string>();
  const pending = new Map<string, symbol>();
  const pendingAtomic = new Set<AtomicRequest>();
  let atomic: AtomicRequest | null = null;
  let retry: Fiber.Fiber<void> | null = null;
  let retries = 0;
  let exhausted = false;

  const start = (program: Effect.Effect<void>) => runner.start(Effect.forkIn(program, scope, { startImmediately: true }));
  const scheduleRetry = () => {
    if (retries >= 4) { exhausted = true; return; }
    const delay = Math.min(100 * 2 ** retries, 1_600);
    retries++;
    runner.start(Effect.gen(function* () {
      retry = yield* Effect.forkIn(wait(delay).pipe(Effect.andThen(Effect.sync(() => {
        retry = null;
        reconcile();
      }))), scope, { startImmediately: true });
    }));
  };
  const current = (request: AtomicRequest) => !closed && epoch === request.epoch && atomic === request;
  const fresh = (request: AtomicRequest) => current(request) && signature === request.signature
    && sameThreadIds(desired, request.threadIds);

  const reconcileAtomic = (threadIds: string[], setSubscriptions: NonNullable<McodeTransport["setThreadSubscriptions"]>) => {
    if (sameThreadIds(confirmed, desired) && !hasCanonicalRecovery(threadIds)) {
      const telemetryThreadId = latest?.activeThreadId ?? threadIds[0];
      if (telemetryThreadId) recordSubscriptionSkipped(telemetryThreadId);
      return;
    }
    if (atomic?.epoch === epoch) return;
    const subscription = atomicSubscriptionInput(threadIds);
    const request: AtomicRequest = { epoch, signature, threadIds: new Set(threadIds) };
    atomic = request;
    pendingAtomic.add(request);
    start(Effect.scoped(Effect.gen(function* () {
      yield* Effect.acquireRelease(
        Effect.sync(() => useThreadStore.getState().beginCanonicalRecovery(threadIds)),
        (token) => Effect.sync(() => useThreadStore.getState().finishCanonicalRecovery(token)),
      );
      yield* attempt(() => setSubscriptions(subscription.input)).pipe(Effect.match({
        onFailure: () => { if (current(request) && signature === request.signature) scheduleRetry(); },
        onSuccess: (result) => {
          if (!current(request)) return;
          // An obsolete target still replaced the server set; confirm it so the widened target is sent next.
          confirmed = request.threadIds;
          if (!fresh(request)) return;
          const recoveries = result.canonicalRecoveries ?? [];
          if (recoveries.length > 0) useThreadStore.getState().applyCanonicalReconnectRecoveries(recoveries);
          for (const recovery of recoveries) applyCanonicalRecovery(recovery, subscription.revisions);
          if (fresh(request)) { retries = 0; exhausted = false; }
        },
      }));
    })).pipe(Effect.ensuring(Effect.sync(() => {
      pendingAtomic.delete(request);
      if (atomic !== request) return;
      atomic = null;
      if (!closed && epoch === request.epoch && signature !== request.signature) reconcile();
    }))));
  };

  const reconcileLegacy = () => {
    const transport = getTransport();
    const requestEpoch = epoch;
    const requestSignature = signature;
    const operations: Effect.Effect<boolean>[] = [];
    const change = (threadId: string, subscribe: boolean) => {
      const token = Symbol();
      pending.set(threadId, token);
      operations.push(attempt(() => subscribe ? transport.subscribeThread(threadId) : transport.unsubscribeThread(threadId)).pipe(
        Effect.match({
          onFailure: () => false,
          onSuccess: () => {
            if (!closed && epoch === requestEpoch) {
              if (subscribe) confirmed.add(threadId);
              else confirmed.delete(threadId);
            }
            return true;
          },
        }),
        Effect.ensuring(Effect.sync(() => { if (pending.get(threadId) === token) pending.delete(threadId); })),
      ));
    };
    for (const id of desired) if (!confirmed.has(id) && !pending.has(id)) change(id, true);
    for (const id of confirmed) if (!desired.has(id) && !pending.has(id)) change(id, false);
    if (operations.length === 0) return;
    start(Effect.all(operations, { concurrency: "unbounded" }).pipe(Effect.andThen((results) => Effect.sync(() => {
      if (closed || epoch !== requestEpoch) return;
      if (signature !== requestSignature) { reconcile(); return; }
      if (!results.every(Boolean)) { scheduleRetry(); return; }
      retries = 0;
      exhausted = false;
      if (!sameThreadIds(confirmed, desired)) reconcile();
    }))));
  };

  const reconcile = () => {
    if (closed || latest?.connectionStatus !== "connected" || exhausted) return;
    const setSubscriptions = getTransport().setThreadSubscriptions;
    if (setSubscriptions) reconcileAtomic([...latest.desiredThreadIds], setSubscriptions);
    else reconcileLegacy();
  };

  const closeAdmission = (): Effect.Effect<void> => {
    if (closed) return Effect.void;
    closed = true;
    epoch++;
    retry?.interruptUnsafe();
    const threadIds = new Set([...confirmed, ...desired, ...Array.from(pendingAtomic).flatMap((request) => [...request.threadIds])]);
    // Issue the clear before a StrictMode remount can send its replacement set.
    const cleanup: Effect.Effect<unknown, SubscriptionRequestFailed>[] = [];
    if (threadIds.size > 0) {
      const transport = getTransport();
      const clear = transport.setThreadSubscriptions;
      if (clear) cleanup.push(attempt(() => clear({ threadIds: [] })));
      else for (const id of threadIds) cleanup.push(attempt(() => transport.unsubscribeThread(id)));
    }
    onClose(owner);
    return Effect.all(cleanup.map((program) => program.pipe(Effect.catchTag("SubscriptionRequestFailed", () => Effect.void))),
      { concurrency: "unbounded", discard: true });
  };
  const owner: ThreadSubscriptionOwner = {
    update: (input) => {
      if (closed) return;
      latest = { ...input, desiredThreadIds: [...input.desiredThreadIds] };
      desired = new Set(input.desiredThreadIds);
      const nextSignature = `${input.connectionStatus}:${input.desiredThreadIds.join("\u0000")}`;
      if (signature !== nextSignature) {
        signature = nextSignature;
        retries = 0;
        exhausted = false;
        retry?.interruptUnsafe();
        retry = null;
      }
      if ((input.connectionStatus === "connected") !== (previousStatus === "connected")) {
        epoch++;
        confirmed.clear();
        pending.clear();
      }
      previousStatus = input.connectionStatus;
      reconcile();
    },
    close: () => { runner.start(closeAdmission()); runner.start(Scope.close(scope, Exit.void)); },
  };
  // During runtime disposal its runner no longer accepts work. Run the final RPC from the finalizer.
  runner.start(Scope.addFinalizer(scope, Effect.suspend(() =>
    Effect.forkDetach(closeAdmission(), { startImmediately: true }).pipe(Effect.asVoid))));
  return owner;
}
