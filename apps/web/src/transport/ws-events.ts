import { ProviderCatalogChangeSchema } from "@mcode/contracts/providers/capability-catalog";
import { startTimeout } from "@mcode/shared/effect";
import { WS_CHANNELS } from "@mcode/contracts/ws/channels";
import { type ProviderAvailability } from "@mcode/contracts/providers/availability";
import { type Settings } from "@mcode/contracts/models/settings";
import { type ThreadProviderSwitchedEvent } from "@mcode/contracts/models/message";
import { type TurnFileEffectSummary } from "@mcode/contracts/models/file-effect";
import { useApprovalStore } from "@/stores/approvalStore";
import { threadAttentionStore } from "@/features/thread-attention/thread-attention-store";
import { startThreadAttentionTracking } from "@/features/thread-attention/thread-attention-tracking";
import { startThreadEventDetector } from "@/features/thread-attention/thread-event-detector";
import { startThreadChecksSync } from "@/features/pull-requests/checks/thread-checks-sync";
import { applyPullRequestChange } from "@/features/pull-requests/state/pullRequestChanges";
import { subscribePush } from "./ws-transport";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { useCompletionStore } from "@/features/projects/sidebar/completion-store";
import { useProjectIconStore } from "@/features/projects/icons/projectIconStore";
import { useDiffStore } from "@/stores/diffStore";
import { forgetInFlightReviewProbes } from "@/hooks/useReviewState";
import { refreshTurnSnapshotsAfterPersist } from "@/lib/turn-snapshot-refresh";
import { appendServerNoticeOnceLoaded, useThreadStore } from "@/stores/threadStore";
import { getThreadRecord, patchThreadRecord } from "@/stores/thread-record";
import { useSettingsStore } from "@/stores/settingsStore";
import { useProviderAvailabilityStore } from "@/stores/providerAvailabilityStore";
import { useProviderStatusStore } from "@/stores/providerStatusStore";
import { useProviderCatalogStore } from "@/stores/providerCatalogStore";
import { useProviderModelsStore } from "@/stores/providerModelsStore";
import { usePlanStore } from "@/stores/planStore";
import { clearFileListCache } from "@/components/chat/useFileAutocomplete";
import { useProjectActionStore } from "@/features/projects/environment/state/project-action-store";
import { applyActionRun } from "@/features/terminal/state/applyActionRun";
import { keepExpiredNoProjectSends, useStartupFixStore, useThreadStartupStore } from "@/features/thread-startup";
import { invalidateBranchTargets } from "@/features/conversation/composer/execution/targets/useBranchTargets";
import { invalidateReviewOperandLists } from "@/components/diff/review-operand-lists";
import { acceptTurnRevert } from "@/features/conversation/turn-revert/useTurnRevert";
import { openActionPreview } from "@/features/preview/navigation/open-url-in-preview";

/** Unsubscribe handles for all push listeners. */
let unsubs: (() => void)[] = [];
let skillsInvalidationTimer: (() => void) | null = null;
const SKILLS_INVALIDATION_DEBOUNCE_MS = 100;
let checkoutEpochTimer: (() => void) | null = null;
// A rebase, or HEAD moving in a worktree several threads share, reaches the
// client as one event per server HEAD watcher, each in its own message. One
// frame gathers them into a single re-read per mounted view.
const CHECKOUT_EPOCH_COALESCE_MS = 16;

function startPushTimer(work: () => void, milliseconds: number): () => void {
  return startTimeout(milliseconds, work);
}

/**
 * HEAD moved on some checkout. Readers that mount from now on start fresh
 * reads, and within one frame every mounted git view re-reads. Events name
 * only a workspace or a thread, and checkout paths can reach one directory
 * through aliases such as junctions, so the client does not work out which
 * views the move touched. HEAD moves are rare, and a re-read is one probe per
 * mounted scope.
 */
function noteCheckoutMoved(): void {
  forgetInFlightReviewProbes();
  checkoutEpochTimer ??= startPushTimer(() => {
    checkoutEpochTimer = null;
    useDiffStore.getState().bumpCheckoutEpoch();
  }, CHECKOUT_EPOCH_COALESCE_MS);
}

/**
 * Wire up push channel listeners that forward server events to the
 * appropriate Zustand stores. Call once at app startup.
 *
 * Push channels handled:
 * - `agent.canonical` -- canonical semantic batches forwarded to threadStore
 * - `thread.status` -- thread status changes reflected in threadStore
 * - `thread.startup.updated` -- lifecycle snapshots reconciled by startup ID and revision
 * - `thread.lifecycleChanged` -- completion, reopen, or cleanup state persisted by the server
 * - `thread.deleted` -- successful automatic retention cleanup
 * - `workspace.environment.action.updated` -- retained Project Action lifecycle and output updates
 * - `thread.pullRequests` -- committed replacement of a thread’s linked PRs
 * - `thread.checksUpdated` -- CI checks polled for one linked PR, stored per link when its generation is current
 * - `thread.modelUpdated` -- thread model and provider synced after a message send (multi-client)
 * - `thread.providerSwitched` -- a send switched provider; patches the thread row and appends the switch marker once
 * - `files.changed` -- invalidates the file autocomplete cache
 * - `skills.changed` -- invalidates provider catalogs; popup re-fetches on next open
 * - `provider.catalogChanged` -- reconciles a refreshed catalog by stable identity
 * - `provider.modelsChanged` -- replaces one provider's cached model list after a server refresh diff
 * - `turn.persisted` -- tool call persistence confirmation forwarded to threadStore
 * - `settings.changed` -- server-pushed settings updates forwarded to settingsStore
 * - `branch.changed` -- refetches the workspace's branch target lists, which moves an unpicked default branch,
 *   and like `thread.checkoutChanged` moves every git view to a new revision
 * - `plan.questions` -- model-proposed plan questions forwarded to threadStore wizard
 * - `plan.answered` -- server committed an answered marker; dismisses the wizard on this client
 * - `plan.versionUpserted` -- merges the version into planStore
 * - `plan.implementPending` -- a new-worktree Implement began or stopped waiting for the target's Setup
 * - `approval.requested` -- approval awaiting a user decision
 * - `approval.resolved` -- an approval was settled
 * - `providers.availability` -- server-pushed provider availability snapshot forwarded to providerAvailabilityStore
 * - `providers.statusChanged` -- one provider's sign-in or rate-limit state changed; forwarded to providerStatusStore
 * - `workspace.gitStatusChanged` -- workspace git status changed (e.g. non-git folder became a repo), updates is_git_repo flag
 * - `workspace.orderChanged` -- sidebar project order changed on the server; refreshes workspace list
 * - `workspace.iconChanged` -- a project's chosen icon changed; replaces its cached icon
 * - `workspace.deleted` -- workspace hard-delete complete; removes it from local state
 * - `workspace.deleteFailed` -- workspace deletion permanently stuck; reloads workspace list
 */
export function startPushListeners(): void {
  // Guard against double-init
  stopPushListeners();

  const syncPrs = () => { void useWorkspaceStore.getState().syncThreadPrs(); };
  window.addEventListener("focus", syncPrs);
  unsubs.push(() => window.removeEventListener("focus", syncPrs));
  unsubs.push(startThreadAttentionTracking());
  unsubs.push(startThreadEventDetector());
  unsubs.push(startThreadChecksSync());
  unsubs.push(subscribePush("thread.attention", (data) => {
    const parsed = WS_CHANNELS["thread.attention"].safeParse(data);
    if (parsed.success) threadAttentionStore.getState().apply(parsed.data);
  }));

  unsubs.push(
    subscribePush("agent.canonical", (data) => {
      const parsed = WS_CHANNELS["agent.canonical"].safeParse(data);
      if (!parsed.success) return;
      useThreadStore.getState().handleCanonicalProgress(parsed.data);
    }),
  );

  // thread.status: update running state in the thread store. When the turn
  // terminates without per-tool toolResult events (paused / interrupted /
  // errored), force every in-flight tool call to complete with cancelled
  // state so Agent rows stop spinning and reflect the stop on the parent.
  unsubs.push(
    subscribePush("thread.status", (data) => {
      const { threadId, status } = data as {
        threadId: string;
        status: string;
      };
      useWorkspaceStore.setState((ws) => {
        const index = ws.threads.findIndex((t) => t.id === threadId);
        const current = ws.threads[index];
        // A repeated or unknown status must not replace the array every subscriber compares.
        if (!current || current.status === status) return ws;
        const threads = ws.threads.slice();
        threads[index] = { ...current, status: status as typeof current.status };
        return { threads };
      });

      const isTerminal =
        status === "paused" || status === "interrupted" || status === "errored";
      if (!isTerminal) return;
      useThreadStore.setState((state) => {
        const calls = getThreadRecord(state.records, threadId).toolCalls;
        if (!calls || calls.length === 0) return state;
        let mutated = false;
        const next = calls.map((tc) => {
          // A background call outlives the thread's turn; its own late result settles it.
          if (tc.isComplete || tc.background) return tc;
          mutated = true;
          return {
            ...tc,
            isComplete: true,
            isError: true,
            output: tc.output ?? "Cancelled",
          };
        });
        if (!mutated) return state;
        return {
          records: patchThreadRecord(state.records, threadId, { toolCalls: next }),
        };
      });
    }),
  );

  unsubs.push(
    subscribePush("thread.startup.updated", (data) => {
      const parsed = WS_CHANNELS["thread.startup.updated"].safeParse(data);
      if (!parsed.success) return;
      useThreadStartupStore.getState().apply(parsed.data);
    }),
  );

  unsubs.push(
    subscribePush("startupFix.updated", (data) => {
      const parsed = WS_CHANNELS["startupFix.updated"].safeParse(data);
      if (!parsed.success) return;
      useStartupFixStore.getState().apply(parsed.data);
    }),
  );

  unsubs.push(
    subscribePush("thread.lifecycleChanged", (data) => {
      const parsed = WS_CHANNELS["thread.lifecycleChanged"].safeParse(data);
      if (!parsed.success) return;
      useWorkspaceStore.getState().applyThreadLifecycle(parsed.data.thread);
      useCompletionStore.getState().observeServerLifecycle(
        parsed.data.thread.id,
        parsed.data.thread.user_completed_at !== null,
        parsed.data.completedBy === "auto",
      );
    }),
  );

  unsubs.push(
    subscribePush("thread.activity", (data) => {
      const parsed = WS_CHANNELS["thread.activity"].safeParse(data);
      if (!parsed.success) return;
      useWorkspaceStore.getState().applyThreadActivity(parsed.data.threadId, parsed.data.at);
      useCompletionStore.getState().observeServerActivity(parsed.data.threadId);
    }),
  );

  unsubs.push(
    subscribePush("thread.created", (data) => {
      const parsed = WS_CHANNELS["thread.created"].safeParse(data);
      if (!parsed.success) return;
      const store = useWorkspaceStore.getState();
      store.applyThreadCreated(parsed.data.thread);
      // `workspace.orderChanged` for a new hidden No project row can arrive after its first thread.
      store.loadWorkspaceIfMissing(parsed.data.thread.workspace_id);
    }),
  );

  unsubs.push(
    subscribePush("thread.worktreeChanged", (data) => {
      const parsed = WS_CHANNELS["thread.worktreeChanged"].safeParse(data);
      if (!parsed.success) return;
      useWorkspaceStore.getState().applyThreadWorktreePath(parsed.data.threadId, parsed.data.worktreePath);
    }),
  );

  unsubs.push(
    subscribePush("thread.titleChanged", (data) => {
      const parsed = WS_CHANNELS["thread.titleChanged"].safeParse(data);
      if (!parsed.success) return;
      useWorkspaceStore.getState().applyThreadTitle(parsed.data.threadId, parsed.data.title);
    }),
  );

  unsubs.push(
    subscribePush("thread.resumeScheduled", (data) => {
      const parsed = WS_CHANNELS["thread.resumeScheduled"].safeParse(data);
      if (!parsed.success) return;
      useWorkspaceStore.getState().applyScheduledResume(parsed.data.threadId, parsed.data.resume);
    }),
  );

  unsubs.push(
    subscribePush("thread.deleted", (data) => {
      const parsed = WS_CHANNELS["thread.deleted"].safeParse(data);
      if (!parsed.success) return;
      useWorkspaceStore.getState().applyThreadDeleted(parsed.data.threadId);
      useProjectActionStore.getState().clearThread(parsed.data.threadId);
    }),
  );

  unsubs.push(
    subscribePush("workspace.environment.action.updated", (data) => {
      const parsed = WS_CHANNELS["workspace.environment.action.updated"].safeParse(data);
      if (!parsed.success) return;
      applyActionRun(parsed.data.run, { focus: false });
      if (parsed.data.openPreview) {
        void openActionPreview({ threadId: parsed.data.threadId, url: parsed.data.openPreview.url });
      }
    }),
  );

  unsubs.push(
    subscribePush("thread.pullRequests", (data) => {
      const parsed = WS_CHANNELS["thread.pullRequests"].safeParse(data);
      if (parsed.success) useWorkspaceStore.getState().applyThreadPullRequests(parsed.data.threadId, parsed.data.pullRequests);
    }),
  );

  // thread.checksUpdated: CI check status polled for a thread's PR
  unsubs.push(subscribePush("pullRequest.changed", (data) => {
    const parsed = WS_CHANNELS["pullRequest.changed"].safeParse(data);
    if (parsed.success) applyPullRequestChange(parsed.data);
  }));
  unsubs.push(
    subscribePush("thread.checksUpdated", (data) => {
      const parsed = WS_CHANNELS["thread.checksUpdated"].safeParse(data);
      if (!parsed.success) return;
      const { threadId, ...linkChecks } = parsed.data;
      useWorkspaceStore.getState().applyLinkChecks(threadId, linkChecks);
    }),
  );

  // thread.modelUpdated: thread row model/provider persisted for this send (multi-tab / client)
  unsubs.push(
    subscribePush("thread.modelUpdated", (data) => {
      const { threadId, model, provider } = data as {
        threadId: string;
        model: string;
        provider: string;
      };
      if (!threadId || !model) return;
      useWorkspaceStore.setState((ws) => ({
        threads: ws.threads.map((t) =>
          t.id === threadId ? { ...t, model, provider } : t,
        ),
      }));
    }),
  );

  unsubs.push(
    subscribePush("thread.providerSwitched", (data) => {
      const { threadId, provider, model, providersUsed, marker } = data as ThreadProviderSwitchedEvent;
      if (!threadId) return;
      useWorkspaceStore.setState((ws) => ({
        threads: ws.threads.map((t) =>
          t.id === threadId ? { ...t, provider, model, providers_used: providersUsed } : t,
        ),
      }));
      appendServerNoticeOnceLoaded(threadId, marker);
    }),
  );

  unsubs.push(
    subscribePush("thread.movedToProject", (data) => {
      const parsed = WS_CHANNELS["thread.movedToProject"].safeParse(data);
      if (!parsed.success) return;
      useWorkspaceStore.getState().applyThreadMovedToProject(parsed.data.thread);
      appendServerNoticeOnceLoaded(parsed.data.threadId, parsed.data.marker);
    }),
  );

  // thread.checkoutChanged: thread worktree HEAD changed outside Mcode
  unsubs.push(
    subscribePush("thread.checkoutChanged", (data) => {
      const parsed = WS_CHANNELS["thread.checkoutChanged"].safeParse(data);
      if (!parsed.success) return;
      const { threadId, branch, checkoutState, baseBranch, headSha } = parsed.data;
      noteCheckoutMoved();
      useWorkspaceStore.setState((ws) => {
        const prUrlsByThreadId = { ...ws.prUrlsByThreadId };
        // A link's checks belong to its PR, not to the checkout, so only the cached URL is dropped.
        const previous = ws.threads.find((t) => t.id === threadId);
        if (!previous || previous.branch !== branch || previous.checkout_state !== checkoutState) {
          delete prUrlsByThreadId[threadId];
        }
        return {
          threads: ws.threads.map((t) =>
            t.id === threadId
              ? {
                  ...t,
                  branch,
                  checkout_state: checkoutState,
                  base_branch: baseBranch,
                  head_sha: headSha ?? null,
                }
              : t,
          ),
          prUrlsByThreadId,
        };
      });
    }),
  );

  // files.changed: invalidate file autocomplete cache
  unsubs.push(
    subscribePush("files.changed", (data) => {
      const { workspaceId, threadId } = data as {
        workspaceId: string;
        threadId?: string;
      };
      clearFileListCache(workspaceId, threadId);
      useDiffStore.getState().bumpDiffRevision(threadId ?? workspaceId);
    }),
  );

  // skills.changed only covers providers backed by the shared filesystem scanner.
  // Codex invalidations arrive as provider.catalogChanged from app-server.
  unsubs.push(
    subscribePush("skills.changed", (data) => {
      const parsed = WS_CHANNELS["skills.changed"].safeParse(data);
      if (!parsed.success) return;
      if (skillsInvalidationTimer !== null) {
        skillsInvalidationTimer();
      }
      skillsInvalidationTimer = startPushTimer(() => {
        skillsInvalidationTimer = null;
        useProviderCatalogStore.getState().invalidate(parsed.data.providerIds);
      }, SKILLS_INVALIDATION_DEBOUNCE_MS);
    }),
  );

  unsubs.push(
    subscribePush("provider.catalogChanged", (change) => {
      const parsed = ProviderCatalogChangeSchema().safeParse(change);
      if (!parsed.success) return;
      useProviderCatalogStore.getState().reconcile(parsed.data);
    }),
  );

  // provider.modelsChanged: a model-cache refresh detected a changed list
  unsubs.push(
    subscribePush("provider.modelsChanged", (data) => {
      const parsed = WS_CHANNELS["provider.modelsChanged"].safeParse(data);
      if (!parsed.success) return;
      useProviderModelsStore
        .getState()
        .applyModels(parsed.data.providerId, parsed.data.models);
    }),
  );

  // turn.persisted: server has persisted tool calls for a completed turn
  unsubs.push(subscribePush("turn.diffChanged", (data) => {
    const parsed = WS_CHANNELS["turn.diffChanged"].safeParse(data);
    if (parsed.success) useDiffStore.getState().bumpDiffRevision(parsed.data.threadId);
  }));

  unsubs.push(subscribePush("turn.reverted", (data) => {
    const parsed = WS_CHANNELS["turn.reverted"].safeParse(data);
    if (parsed.success) acceptTurnRevert(parsed.data);
  }));

  unsubs.push(
    subscribePush("turn.fileEffectsUpdated", (data) => {
      const payload = data as { threadId: string; turnId: string; summary: TurnFileEffectSummary };
      useThreadStore.getState().handleFileEffectsUpdated(
        payload.threadId,
        payload.turnId,
        payload.summary,
      );
    }),
  );

  unsubs.push(
    subscribePush("turn.savingStatus", (data) => {
      const parsed = WS_CHANNELS["turn.savingStatus"].safeParse(data);
      if (!parsed.success) return;
      useThreadStore.getState().setTurnSavingStatus(parsed.data);
    }),
  );

  // turn.persisted: server has persisted tool calls for a completed turn
  unsubs.push(
    subscribePush("turn.persisted", (data) => {
      const parsed = WS_CHANNELS["turn.persisted"].safeParse(data);
      if (!parsed.success) return;
      const payload = parsed.data;
      useThreadStore.getState().handleTurnPersisted(payload);
      // Changed files arrive later on turn.fileEvidence; the turn list still gains this ending now.
      refreshTurnSnapshotsAfterPersist(payload.threadId, []);
    }),
  );

  // turn.fileEvidence: the ended turn's changed files, published after its turn.persisted
  unsubs.push(
    subscribePush("turn.fileEvidence", (data) => {
      const parsed = WS_CHANNELS["turn.fileEvidence"].safeParse(data);
      if (!parsed.success) return;
      const event = parsed.data;
      useThreadStore.getState().handleTurnFileEvidence(event);
      if (event.evidence.state !== "recorded" || event.evidence.filesChanged.length === 0) return;

      refreshTurnSnapshotsAfterPersist(event.threadId, event.evidence.filesChanged);
      const thread = useWorkspaceStore
        .getState()
        .threads.find((candidate) => candidate.id === event.threadId);
      if (thread) clearFileListCache(thread.workspace_id, event.threadId);
    }),
  );

  // settings.changed: update settings store with server-pushed changes
  unsubs.push(
    subscribePush("settings.changed", (data) => {
      const settings = data as Settings;
      useSettingsStore.getState()._applyPush(settings);
    }),
  );

  // branch.changed: the composer derives an unpicked branch from these lists, so a refetch also moves that default.
  unsubs.push(
    subscribePush("branch.changed", (data) => {
      const { workspaceId } = data as { workspaceId: string };
      noteCheckoutMoved();
      invalidateBranchTargets(workspaceId);
      invalidateReviewOperandLists(workspaceId);
    }),
  );

  // workspace.gitStatusChanged: update is_git_repo flag when a non-git workspace becomes a git repo
  unsubs.push(
    subscribePush("workspace.gitStatusChanged", (data) => {
      const { workspaceId, isGitRepo } = data as { workspaceId: string; isGitRepo: boolean };
      useWorkspaceStore.setState((state) => ({
        workspaces: state.workspaces.map((w) =>
          w.id === workspaceId ? { ...w, is_git_repo: isGitRepo } : w,
        ),
      }));
    }),
  );

  unsubs.push(
    subscribePush("workspace.orderChanged", () => {
      void useWorkspaceStore.getState().loadWorkspaces();
    }),
  );

  unsubs.push(
    subscribePush("workspace.iconChanged", (data) => {
      const parsed = WS_CHANNELS["workspace.iconChanged"].safeParse(data);
      if (!parsed.success) return;
      useProjectIconStore.getState().applyIcon(parsed.data.icon);
    }),
  );

  // workspace.deleted: remove the workspace from local state when hard-delete completes
  unsubs.push(
    subscribePush("workspace.deleted", (data) => {
      const { workspaceId } = data as { workspaceId: string };
      // Runs first: it needs the workspace's kind and must see the placeholder still open.
      keepExpiredNoProjectSends(workspaceId);
      const store = useWorkspaceStore.getState();
      if (store.activeWorkspaceId === workspaceId) {
        store.setActiveWorkspace(null);
      }
      store.removeWorkspaceFromState(workspaceId);
      void window.desktopBridge?.preview?.profiles?.remove(workspaceId).catch((error: unknown) => {
        console.error("Browser profile removal failed", error);
      });
    }),
  );

  // workspace.deleteFailed: reload workspaces so stuck state is reflected
  unsubs.push(
    subscribePush("workspace.deleteFailed", (data) => {
      const { workspaceId, reason } = data as { workspaceId: string; reason: string };
      void useWorkspaceStore.getState().loadWorkspaces();
      console.error(`Workspace ${workspaceId} deletion failed: ${reason}`);
    }),
  );

  // plan.questions: model proposed clarifying questions in plan mode
  unsubs.push(
    subscribePush("plan.questions", (data) => {
      const { threadId, questions } = data as {
        threadId: string;
        questions: import("@mcode/contracts/models/plan-questions").PlanQuestion[];
      };
      if (!threadId || !Array.isArray(questions)) return;
      useThreadStore.getState().setPlanQuestions(threadId, questions);
    }),
  );

  // plan.answered: server committed an answered marker for a plan-questions
  // message via the SUBMIT path. Adds to recentlyAnsweredPlanMessageIds so
  // the AnsweredSummary marker can play its one-shot echo on first paint.
  unsubs.push(
    subscribePush("plan.answered", (data) => {
      const { threadId, assistantMessageId } = data as {
        threadId: string;
        assistantMessageId: string;
      };
      if (!threadId || !assistantMessageId) return;
      useThreadStore.getState().markPlanAnswered(threadId, assistantMessageId);
    }),
  );

  // plan.dismissed: server committed the marker via the CANCEL path. Same
  // state update (the batch is settled, wizard hides on other tabs) but
  // skips the echo animation — dismiss is not submission.
  unsubs.push(
    subscribePush("plan.dismissed", (data) => {
      const { threadId, assistantMessageId } = data as {
        threadId: string;
        assistantMessageId: string;
      };
      if (!threadId || !assistantMessageId) return;
      useThreadStore.getState().markPlanDismissed(threadId, assistantMessageId);
    }),
  );

  unsubs.push(
    subscribePush("plan.versionUpserted", (data) => {
      const { threadId, version: plan } = WS_CHANNELS["plan.versionUpserted"].parse(data);

      usePlanStore.getState().addPlan(threadId, plan);
    }),
  );

  unsubs.push(
    subscribePush("plan.implementPending", (data) => {
      const { threadId, pending } = WS_CHANNELS["plan.implementPending"].parse(data);
      usePlanStore.getState().setPendingImplement(threadId, pending);
    }),
  );

  unsubs.push(
    subscribePush("plan.commentsChanged", (data) => {
      const { threadId, upserted, deletedIds } = WS_CHANNELS["plan.commentsChanged"].parse(data);

      usePlanStore.getState().applyCommentsChanged(threadId, upserted, deletedIds);
    }),
  );

  // approval.requested: approval awaiting a user decision
  unsubs.push(
    subscribePush("approval.requested", (data) => {
      const parsed = WS_CHANNELS["approval.requested"].safeParse(data);
      if (!parsed.success) {
        console.warn("[ws-events] dropped invalid approval.requested message");
        return;
      }
      const request = parsed.data;
      useApprovalStore.getState().add(request);
    }),
  );

  // approval.resolved: an acknowledged decision or cancellation settled an approval
  unsubs.push(
    subscribePush("approval.resolved", (data) => {
      const parsed = WS_CHANNELS["approval.resolved"].safeParse(data);
      if (!parsed.success) {
        console.warn("[ws-events] dropped invalid approval.resolved message");
        return;
      }
      const { requestId } = parsed.data;
      if (!requestId) return;
      useApprovalStore.getState().resolve(requestId);
    }),
  );

  // providers.availability: server-pushed snapshot of all provider availability records
  unsubs.push(
    subscribePush("providers.availability", (data) => {
      // Reject malformed payloads rather than overwriting the store with garbage.
      if (!Array.isArray(data)) return;
      useProviderAvailabilityStore.getState().replace(data as ProviderAvailability[]);
    }),
  );

  unsubs.push(
    subscribePush("providers.statusChanged", (data) => {
      const parsed = WS_CHANNELS["providers.statusChanged"].safeParse(data);
      if (parsed.success) useProviderStatusStore.getState().apply(parsed.data);
    }),
  );

}

/** Remove all push channel listeners. Safe to call multiple times. */
export function stopPushListeners(): void {
  if (skillsInvalidationTimer !== null) {
    skillsInvalidationTimer();
    skillsInvalidationTimer = null;
  }
  if (checkoutEpochTimer !== null) {
    checkoutEpochTimer();
    checkoutEpochTimer = null;
  }
  for (const unsub of unsubs) {
    unsub();
  }
  unsubs = [];
}
