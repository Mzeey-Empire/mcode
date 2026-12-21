import { TurnRuntimeSnapshotSchema } from "@mcode/contracts/models/turn-runtime";
import type { ApprovalRequest } from "@mcode/contracts/models/approval";
import type { TerminalActiveSession } from "@/features/terminal/adapters/terminal-client";
import { useThreadStore } from "@/stores/threadStore";

/** Resolves the selected Terminal session in the currently active panel scope. */
export function resolveSelectedTerminalId(input: {
  readonly activeThreadId: string | null;
  readonly activeWorkspaceId: string | null;
  readonly activeTerminalByScope: Readonly<Record<string, string | null>>;
}): string | null {
  const scopeId = input.activeThreadId ?? input.activeWorkspaceId;
  return scopeId ? input.activeTerminalByScope[scopeId] ?? null : null;
}

/** Returns whether reconnect may reattach the selected Terminal session for replay. */
export function shouldReattachSelectedTerminal(
  session: Pick<TerminalActiveSession, "ptyId" | "state">,
  selectedTerminalId: string | null,
): boolean {
  return session.ptyId === selectedTerminalId &&
    session.state !== "pending";
}

/**
 * Reconcile runningThreadIds with the server's authoritative set on (re)connect.
 *
 * Race-safe: captures each optimistic runtime identity before the RPC and
 * applies the response only to threads that have not advanced while it was
 * in flight. Unchanged stale threads are dropped; newer push state wins.
 *
 * Exported for unit testing.
 */
export async function hydrateRunningThreadsFromServer(
  rpcCall: (method: string, params: unknown) => Promise<unknown>,
  isDisposed: () => boolean = () => false,
): Promise<void> {
  const beforeHydration = useThreadStore.getState();
  const observed = new Map(
    [...beforeHydration.runningThreadIds].map((threadId) => {
      const record = beforeHydration.records.get(threadId);
      return [threadId, {
        turnExecutionId: record?.turnExecutionId ?? null,
        runtimePhase: record?.runtimePhase ?? "idle",
      }] as const;
    }),
  );
  try {
    const result = await rpcCall("agent.listRunning", {});
    if (isDisposed()) return;
    const snapshots = TurnRuntimeSnapshotSchema().array().parse(result);
    useThreadStore.getState().hydrateThreadRuntimes(snapshots, observed);
  } catch {
    // Best-effort; optimistic state remains if the call fails.
  }
}

/** Reconciles store projections after a transport connection, using only the plain RPC API. */
export function projectConnected(
  rpc: <T>(method: string, params: Record<string, unknown>) => Promise<T>,
  reconnecting: boolean,
  isDisposed: () => boolean,
): void {
  // Reconcile runningThreadIds with the server's authoritative set.
  // The client-side optimistic Set is lost on reload/reconnect; this
  // restores live-session indicators for threads the server is still running.
  const hydration = hydrateRunningThreadsFromServer((method, params) => rpc(method, params as Record<string, unknown>), isDisposed);
  void import("@/features/thread-attention/thread-attention-store").then(({ threadAttentionStore }) => {
    if (isDisposed()) return;
    const observedAttention = threadAttentionStore.getState().byThreadId;
    return rpc<import("@mcode/contracts/models/thread-attention").ThreadAttention[]>("thread.listAttention", {})
      .then((attention) => {
        if (!isDisposed()) threadAttentionStore.getState().hydrate(attention, observedAttention);
      });
  })
    .catch((error: unknown) => console.warn("[thread-attention] hydration failed", error));
  void import("@/stores/approvalStore")
    .then(({ useApprovalStore }) => {
      if (isDisposed()) return;
      return rpc<ApprovalRequest[]>("approval.listPending", {})
        .then((requests) => {
          if (!isDisposed()) useApprovalStore.getState().hydrate(requests);
        });
    })
    .catch((error: unknown) => console.warn("[approvals] hydration failed", error));
  // A steer sent before the drop may have no answer yet, and another window may hold steers.
  void import("@/features/conversation/composer/queue/queued-steer")
    .then(({ restoreQueuedSteers }) => {
      if (!isDisposed()) return restoreQueuedSteers();
    })
    .catch((error: unknown) => console.warn("[queued-steer] restore failed", error));

  // Expose a sentinel in dev/test builds so Playwright can synchronize on
  // hydration completion before injecting agent events. Without this, tests
  // that call handleAgentEvent too early see their optimistic threadIds
  // classified as "pre-hydration" state and wiped by the server's response.
  if (import.meta.env.DEV && typeof window !== "undefined") {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (window as any).__mcodeHydrationComplete = false;
    hydration.finally(() => {
      if (isDisposed()) return;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (window as any).__mcodeHydrationComplete = true;
    });
  }

  // Deferred import avoids a circular dependency at module evaluation time.
  import("@/features/projects/state/workspaceStore").then(({ useWorkspaceStore }) => {
    if (isDisposed()) return;
    if (reconnecting) void useWorkspaceStore.getState().loadWorkspaces();
    const { hydrateThreads, refreshActiveConversation, recoverPreparingThreads } = useWorkspaceStore.getState();
    void recoverPreparingThreads();
    hydrateThreads()
      .then(() => {
        if (!isDisposed()) return refreshActiveConversation();
      })
      .catch(() => {});
  });
}

/** Reconciles terminal records and selects the visible session for transport replay. */
export async function selectTerminalSessionsForReplay(
  activePtys: TerminalActiveSession[],
  isDisposed: () => boolean,
): Promise<TerminalActiveSession[]> {
  const [terminalStoreModule, workspaceStoreModule] = await Promise.all([
    import("@/features/terminal/state/terminalStore"),
    import("@/features/projects/state/workspaceStore"),
  ]);
  if (isDisposed()) return [];
  terminalStoreModule.useTerminalStore.getState().reconcileActiveSessions(activePtys);
  const terminalState = terminalStoreModule.useTerminalStore.getState();
  const workspaceState = workspaceStoreModule.useWorkspaceStore.getState();
  const selectedTerminalId = resolveSelectedTerminalId({
    activeThreadId: workspaceState.activeThreadId,
    activeWorkspaceId: workspaceState.activeWorkspaceId,
    activeTerminalByScope: terminalState.activeTerminalByScope,
  });
  const selectedSessions = activePtys.filter((session) =>
    shouldReattachSelectedTerminal(session, selectedTerminalId),
  );
  return selectedSessions;
}

/** Refreshes the active diff after a connection becomes usable. */
export function invalidateLiveTurnDiff(isDisposed: () => boolean): void {
  void Promise.all([import("@/features/projects/state/workspaceStore"), import("@/stores/diffStore")]).then(([workspace, diff]) => {
    if (isDisposed()) return;
    const threadId = workspace.useWorkspaceStore.getState().activeThreadId;
    if (threadId) diff.useDiffStore.getState().bumpDiffRevision(threadId);
  });
}
