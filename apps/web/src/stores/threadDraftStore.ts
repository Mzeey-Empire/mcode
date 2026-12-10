import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { ApprovalReviewMode, OrchestrationMode } from "@mcode/contracts/models/enums";
import type { AttachedWorktree } from "@/lib/worktree";
import type {
  InteractionMode,
  PermissionMode,
} from "@/transport";
import {
  draftHasNoSendableContent,
  releaseComposerAttachmentResources,
  type ComposerDraft,
} from "@/stores/composerDraftStore";
import {
  canPersistComposerDraft,
  parseStoredComposerDraft,
  serializeComposerDraft,
} from "@/lib/composer-draft-storage";
import { createDebouncedDraftStorage, flushPendingDraftWrites } from "@/lib/debounced-draft-storage";

/** Local draft key for new No project threads. Server requests need a real workspace ID. */
export const NO_PROJECT_DRAFT_WORKSPACE_ID = "no-project";

/** New-thread execution target captured with a draft so reopening restores it. */
export interface ThreadDraftTarget {
  mode: "direct" | "worktree" | "existing-worktree";
  branch: string;
  branchSource: "branch" | "pr";
  pullRequestNumber?: number;
  /** Repository (`owner/name`) of the picked pull request. A draft saved with only a number needs a re-pick. */
  pullRequestRepository?: string;
  /** The server refused the pick because the project's repository no longer matches it. */
  pullRequestRejected?: boolean;
  /** Remote of a remote-only branch pick, such as `origin`; null for a local branch. */
  branchRemote: string | null;
  /** The "Start from origin" switch as it stood when the draft was saved. */
  startFromOrigin: boolean;
  selectedWorktree: AttachedWorktree | null;
}

/** Agent-selection fields that live outside ComposerDraft for new-thread drafts. */
export interface ThreadDraftSelection {
  interactionMode: InteractionMode;
  permissionMode: PermissionMode;
  orchestrationMode: OrchestrationMode;
  approvalReviewMode: ApprovalReviewMode;
  thinking: boolean | null;
}

/** A local-only unsent new-thread draft shown as a row above a project's threads. */
export interface ThreadDraft {
  id: string;
  workspaceId: string;
  createdAt: number;
  updatedAt: number;
  draft: ComposerDraft;
  selection: ThreadDraftSelection;
  target: ThreadDraftTarget;
}

/** Payload required to create or update a draft entity. */
export interface ThreadDraftPayload {
  id?: string;
  workspaceId: string;
  draft: ComposerDraft;
  selection: ThreadDraftSelection;
  target: ThreadDraftTarget;
}

interface ThreadDraftState {
  drafts: Record<string, ThreadDraft>;

  /**
   * Creates or updates a draft entity and returns its id. An empty draft
   * removes the entity instead; identical payloads skip the write so opening
   * a draft does not reorder the list.
   */
  saveDraft: (payload: ThreadDraftPayload) => string | null;

  /** Moves a draft to another project and replaces its repository-specific target. */
  moveDraft: (id: string, workspaceId: string, target: ThreadDraftTarget) => void;

  /** Removes a draft and releases its attachment resources. */
  removeDraft: (id: string) => void;

  /** Removes a draft without releasing attachments that were detached for dispatch. */
  removeDraftAfterAttachmentTransfer: (id: string) => void;

  /** Restores a previously removed entity verbatim (dispatch rollback). */
  restoreDraft: (draft: ThreadDraft) => void;

  /** Drops every draft owned by a removed workspace. */
  removeWorkspaceDrafts: (workspaceId: string) => void;
}

function sameDraftPayload(a: ThreadDraft, b: ThreadDraftPayload): boolean {
  // Typing changes the input on every keystroke, so a differing input answers before any serialization.
  if (a.draft.input !== b.draft.input) return false;
  return a.workspaceId === b.workspaceId
    && JSON.stringify(serializeComposerDraft(a.draft))
      === JSON.stringify(serializeComposerDraft(b.draft))
    && JSON.stringify(a.selection) === JSON.stringify(b.selection)
    && JSON.stringify(a.target) === JSON.stringify(b.target);
}

function isValidStoredSelection(raw: unknown): raw is ThreadDraftSelection {
  if (!raw || typeof raw !== "object") return false;
  const s = raw as Partial<ThreadDraftSelection>;
  return typeof s.interactionMode === "string"
    && typeof s.permissionMode === "string"
    && typeof s.orchestrationMode === "string"
    && typeof s.approvalReviewMode === "string"
    && (s.thinking === null || typeof s.thinking === "boolean");
}

/**
 * Parses a stored target. Drafts saved before Start from origin carry neither origin field and load with the
 * switch off; fields of retired branch naming are dropped.
 */
function isTargetMode(value: unknown): value is ThreadDraftTarget["mode"] {
  return value === "direct" || value === "worktree" || value === "existing-worktree";
}

function isBranchSource(value: unknown): value is ThreadDraftTarget["branchSource"] {
  return value === "branch" || value === "pr";
}

function isOptionalNumber(value: unknown): value is number | undefined {
  return value === undefined || typeof value === "number";
}

function isStoredWorktree(value: unknown): value is AttachedWorktree | null {
  return value === null || (value !== undefined && typeof value === "object");
}

/**
 * The saved pull request pick. A draft saved before picks carried a repository loads without one, and the
 * composer asks for a re-pick; a stored value of the wrong type is dropped rather than trusted.
 */
function parseStoredPullRequest(
  target: Partial<ThreadDraftTarget>,
): Pick<ThreadDraftTarget, "pullRequestNumber" | "pullRequestRepository" | "pullRequestRejected"> {
  const { pullRequestNumber, pullRequestRepository, pullRequestRejected } = target;
  return {
    ...(pullRequestNumber === undefined ? {} : { pullRequestNumber }),
    ...(typeof pullRequestRepository === "string" ? { pullRequestRepository } : {}),
    ...(pullRequestRejected === true ? { pullRequestRejected } : {}),
  };
}

function parseStoredTarget(raw: unknown): ThreadDraftTarget | null {
  if (!raw || typeof raw !== "object") return null;
  const stored = raw as Partial<ThreadDraftTarget>;
  const { mode, branch, branchSource, pullRequestNumber, branchRemote, startFromOrigin, selectedWorktree } = stored;
  if (!isTargetMode(mode) || typeof branch !== "string" || !isBranchSource(branchSource)) return null;
  if (!isOptionalNumber(pullRequestNumber) || !isStoredWorktree(selectedWorktree)) return null;
  return {
    mode,
    branch,
    branchSource,
    ...parseStoredPullRequest(stored),
    branchRemote: typeof branchRemote === "string" ? branchRemote : null,
    startFromOrigin: startFromOrigin === true,
    selectedWorktree,
  };
}

function isValidStoredThreadDraft(raw: unknown): raw is Omit<ThreadDraft, "target"> & { target: unknown } {
  if (!raw || typeof raw !== "object") return false;
  const candidate = raw as Partial<ThreadDraft>;
  return typeof candidate.id === "string"
    && typeof candidate.workspaceId === "string"
    && typeof candidate.createdAt === "number"
    && typeof candidate.updatedAt === "number"
    && candidate.draft !== undefined
    && isValidStoredSelection(candidate.selection);
}

function parseStoredThreadDrafts(raw: unknown): Record<string, ThreadDraft> {
  if (!raw || typeof raw !== "object") return {};
  const drafts: Record<string, ThreadDraft> = {};
  for (const [id, value] of Object.entries(raw)) {
    if (!isValidStoredThreadDraft(value)) continue;
    const draft = parseStoredComposerDraft(value.draft);
    const target = parseStoredTarget(value.target);
    if (!draft || !target) continue;
    // Reconstruct the supported selection so retired fields in older drafts do not survive hydration.
    const { interactionMode, permissionMode, orchestrationMode, approvalReviewMode, thinking } = value.selection;
    drafts[id] = {
      ...value,
      id,
      draft,
      target,
      selection: { interactionMode, permissionMode, orchestrationMode, approvalReviewMode, thinking },
    };
  }
  return drafts;
}

/** Zustand store for unsent new-thread drafts persisted per workspace. */
export const useThreadDraftStore = create<ThreadDraftState>()(
  persist(
    (set, get) => ({
      drafts: {},

      saveDraft: (payload) => {
        const id = payload.id ?? crypto.randomUUID();
        const existing = get().drafts[id];
        if (draftHasNoSendableContent(payload.draft)) {
          if (!existing) return null;
          releaseComposerAttachmentResources(existing.draft.attachments);
          const next = { ...get().drafts };
          delete next[id];
          set({ drafts: next });
          flushPendingDraftWrites();
          return null;
        }
        if (existing && sameDraftPayload(existing, payload)) return id;
        const now = Date.now();
        set({
          drafts: {
            ...get().drafts,
            [id]: {
              id,
              workspaceId: payload.workspaceId,
              createdAt: existing?.createdAt ?? now,
              updatedAt: now,
              draft: payload.draft,
              selection: payload.selection,
              target: payload.target,
            },
          },
        });
        return id;
      },

      moveDraft: (id, workspaceId, target) => {
        const existing = get().drafts[id];
        if (!existing || existing.workspaceId === workspaceId) return;
        set({
          drafts: {
            ...get().drafts,
            [id]: { ...existing, workspaceId, target, updatedAt: Date.now() },
          },
        });
      },

      removeDraft: (id) => {
        const existing = get().drafts[id];
        if (!existing) return;
        releaseComposerAttachmentResources(existing.draft.attachments);
        const next = { ...get().drafts };
        delete next[id];
        set({ drafts: next });
        flushPendingDraftWrites();
      },

      removeDraftAfterAttachmentTransfer: (id) => {
        if (!get().drafts[id]) return;
        const next = { ...get().drafts };
        delete next[id];
        set({ drafts: next });
        flushPendingDraftWrites();
      },

      restoreDraft: (draft) => {
        set({ drafts: { ...get().drafts, [draft.id]: draft } });
        flushPendingDraftWrites();
      },

      removeWorkspaceDrafts: (workspaceId) => {
        const entries = Object.entries(get().drafts);
        if (!entries.some(([, draft]) => draft.workspaceId === workspaceId)) return;
        const next: Record<string, ThreadDraft> = {};
        for (const [id, draft] of entries) {
          if (draft.workspaceId === workspaceId) {
            releaseComposerAttachmentResources(draft.draft.attachments);
            continue;
          }
          next[id] = draft;
        }
        set({ drafts: next });
        flushPendingDraftWrites();
      },
    }),
    {
      name: "mcode-thread-drafts",
      version: 1,
      // Persist calls partialize on every change, so it only hands over the live reference; the projection runs once per write.
      partialize: (state) => ({ drafts: state.drafts }),
      storage: createDebouncedDraftStorage(({ drafts }: { drafts: Record<string, ThreadDraft> }) => ({
        drafts: Object.fromEntries(
          Object.entries(drafts)
            .filter(([, draft]) => canPersistComposerDraft(draft.draft))
            .map(([id, draft]) => [id, { ...draft, draft: serializeComposerDraft(draft.draft) }]),
        ),
      })),
      merge: (persisted, current) => ({
        ...current,
        drafts: parseStoredThreadDrafts(
          (persisted as { drafts?: unknown } | undefined)?.drafts,
        ),
      }),
    },
  ),
);
