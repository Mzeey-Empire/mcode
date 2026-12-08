import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { PendingAttachment } from "@/components/chat/AttachmentPreview";
import type { ReasoningLevel } from "@mcode/contracts/models/settings";
import type { DevinMode } from "@mcode/contracts/models/enums";
import type { DraftBrowserNotePage, DraftDiffComment, DraftFileComment, DraftSubmission } from "@mcode/contracts/models/next-message-draft";
import type { MessageMention } from "@mcode/contracts/models/mention";
import type { PlanCommentEditorDraft } from "@mcode/contracts/models/plan";
import type { ProviderId } from "@mcode/contracts/providers/interfaces";
import type { SelectedTextComment, SelectedTextCommentSource } from "@mcode/contracts/models/selected-text-comment";
import type { DiffCommentTarget, FileCommentTarget } from "@/features/conversation/composer/draft/draft-submission";
import {
  collectSpillPathsFromPendingAttachments,
  releaseBrowserCaptureSpills,
} from "@/features/preview/capture/browser-capture-spill";
import {
  canPersistComposerDraft,
  parseStoredComposerDraft,
  serializeComposerDraft,
} from "@/lib/composer-draft-storage";
import { createDebouncedDraftStorage, flushPendingDraftWrites } from "@/lib/debounced-draft-storage";

/** Restorable open-editor state for one selected-text comment in a ComposerDraft. */
export interface SelectedTextCommentEditorDraft {
  /** The immutable selected-text source that the editor targets. */
  source: SelectedTextCommentSource;
  /** Saved comment being edited. Omit while the editor creates a new comment. */
  commentId?: string;
  /** Current note text, including unsaved changes. */
  note: string;
  /** Current structured mention metadata, including unsaved changes. */
  mentions: MessageMention[];
  /** The first Escape warning has been shown. */
  escapeWarned: boolean;
  /** The first close or outside warning has been shown. */
  outsideWarned: boolean;
  /** The editor is anchored to its source range or to an aggregate card. */
  anchor: "source" | "card";
}

/** Restorable open-editor state for one Review line comment. */
export interface DiffCommentEditorDraft {
  /** Line the editor is anchored to. */
  target: DiffCommentTarget;
  /** Saved comment being edited. Omit while the editor creates a new comment. */
  annotationId?: string;
  /** Current note text, including unsaved changes. */
  note: string;
  /** Current structured mention metadata, including unsaved changes. */
  mentions: MessageMention[];
}

/** Restorable open-editor state for one Files line comment. */
export interface FileCommentEditorDraft {
  /** Line the editor is anchored to. */
  target: FileCommentTarget;
  /** Saved comment being edited. Omit while the editor creates a new comment. */
  annotationId?: string;
  /** Current note text, including unsaved changes. */
  note: string;
  /** Current structured mention metadata, including unsaved changes. */
  mentions: MessageMention[];
}

/**
 * Draft state for a single composer instance, keyed by thread ID.
 *
 * The composer owns the message fields and writes them as one snapshot. The
 * next-message fields (Review and Files comments, their editors, the plan-comment
 * selection and pending submissions) are written only through
 * {@link ComposerDraftState.updateNextMessage}, because other surfaces edit
 * them while the composer holds an older snapshot.
 */
export interface ComposerDraft {
  input: string;
  mentions?: MessageMention[];
  /** Saved selected-text comments awaiting persistence with this draft. */
  selectedTextComments?: SelectedTextComment[];
  /** Open selected-text comment editor state restored with this draft. */
  selectedTextCommentEditor?: SelectedTextCommentEditorDraft;
  attachments: PendingAttachment[];
  modelId: string;
  /** Provider ID stored alongside the model because multiple providers share model IDs. */
  provider?: string;
  reasoning: ReasoningLevel;
  /**
   * Per-thread thinking toggle override. Undefined falls back to the thread's
   * persisted toggle (or the global settings default). Honored only by models
   * that expose a thinking toggle (Haiku 4.5).
   */
  /**
   * Per-thread Codex fast-tier override. Undefined in drafts means "not captured
   * in this saved draft"; Composer falls back to thread settings.
   */
  fastMode?: boolean | null;
  /** Per-thread Devin native mode (normal|accept-edits|smart|bypass|plan). */
  devinMode?: DevinMode | null;
  /** Browser pages whose saved notes ride the next Send, with their staged captures. */
  browserNotePages?: DraftBrowserNotePage[];
  /** Saved Review line comments riding the next Send. */
  diffComments?: DraftDiffComment[];
  /** Open Review comment editor, restored with this draft. */
  diffCommentEditor?: DiffCommentEditorDraft;
  /** Saved Files line comments riding the next Send. */
  fileComments?: DraftFileComment[];
  /** Open Files comment editor, restored with this draft. */
  fileCommentEditor?: FileCommentEditorDraft;
  /** Open plan comment editor, restored with this draft. It never rides a Send. */
  planCommentEditor?: PlanCommentEditorDraft;
  /** Sends whose admission has not settled. */
  submissions?: DraftSubmission[];
}

/** Fields that only {@link ComposerDraftState.updateNextMessage} writes. */
export type NextMessageFields = Pick<
  ComposerDraft,
  | "browserNotePages"
  | "diffComments"
  | "diffCommentEditor"
  | "fileComments"
  | "fileCommentEditor"
  | "planCommentEditor"
  | "submissions"
>;

function nextMessageFields(draft: ComposerDraft | undefined): NextMessageFields {
  return {
    browserNotePages: draft?.browserNotePages,
    diffComments: draft?.diffComments,
    diffCommentEditor: draft?.diffCommentEditor,
    fileComments: draft?.fileComments,
    fileCommentEditor: draft?.fileCommentEditor,
    planCommentEditor: draft?.planCommentEditor,
    submissions: draft?.submissions,
  };
}

/**
 * The stored draft's next-message fields win, because the composer's snapshot
 * of them can be stale. A draft moved from a placeholder thread fills the
 * fields the destination does not have yet.
 */
function mergeNextMessageFields(stored: ComposerDraft | undefined, incoming: ComposerDraft): NextMessageFields {
  const kept = nextMessageFields(stored);
  const moved = nextMessageFields(incoming);
  return {
    browserNotePages: kept.browserNotePages ?? moved.browserNotePages,
    diffComments: kept.diffComments ?? moved.diffComments,
    diffCommentEditor: kept.diffCommentEditor ?? moved.diffCommentEditor,
    fileComments: kept.fileComments ?? moved.fileComments,
    fileCommentEditor: kept.fileCommentEditor ?? moved.fileCommentEditor,
    planCommentEditor: kept.planCommentEditor ?? moved.planCommentEditor,
    submissions: kept.submissions ?? moved.submissions,
  };
}

/** Composer fields of a draft created by a next-message write before the composer saved one. */
const NO_COMPOSER_STATE: Omit<ComposerDraft, keyof NextMessageFields> = {
  input: "",
  attachments: [],
  modelId: "",
  reasoning: "medium",
};

/**
 * True when the draft holds only next-message fields. Session restore must
 * ignore its placeholder model and fall back to the thread's settings.
 */
export function isNextMessageOnlyDraft(draft: ComposerDraft): boolean {
  return draft.modelId === ""
    && draft.input === ""
    && draft.attachments.length === 0
    && (draft.selectedTextComments?.length ?? 0) === 0
    && !draft.selectedTextCommentEditor;
}

interface ComposerDraftState {
  drafts: Record<string, ComposerDraft>;

  /** Prefill text set by the empty-state prompt chips, consumed once by the Composer. */
  pendingPrefill: string | null;

  /**
   * Text to add after what a thread's Composer already holds, consumed once by that thread's Composer.
   * Unlike `pendingPrefill` it never replaces the draft, so a half-written message survives.
   */
  pendingAppend: PendingComposerAppend | null;

  /** Model chosen from a new-model announcement, consumed once by the next new-thread Composer. */
  pendingModel: PendingComposerModel | null;

  /** Save a draft for a thread. Skips storage only when it has no sendable content. */
  saveDraft: (threadId: string, draft: ComposerDraft) => void;

  /** Retrieve the saved draft for a thread, or undefined if none exists. */
  getDraft: (threadId: string) => ComposerDraft | undefined;

  /** Remove the draft for a thread (e.g. after sending a message). */
  clearDraft: (threadId: string) => void;

  /** Remove a draft after the submitting Composer takes over attachment cleanup. */
  removeDraftAfterAttachmentTransfer: (threadId: string) => void;

  /**
   * Clear the composer's message fields after a Send. Next-message fields
   * stay, because pending submissions settle them on their own.
   */
  clearSentComposerFields: (threadId: string, options: { releaseAttachments: boolean }) => void;

  /** Apply a change to a thread's next-message fields, creating the draft when needed. */
  updateNextMessage: (threadId: string, update: (draft: ComposerDraft) => ComposerDraft) => void;

  /** Set a prefill text to be picked up by the Composer on next render. */
  setPendingPrefill: (text: string) => void;

  /** Clear the pending prefill after the Composer has consumed it. */
  clearPendingPrefill: () => void;

  /** Ask the thread's Composer to add text after its current draft without sending it. */
  appendToComposer: (threadId: string, text: string) => void;

  /** Clear the pending append after the Composer has consumed it. */
  clearPendingAppend: () => void;

  /** Set the model the next new-thread Composer starts on. */
  setPendingModel: (model: PendingComposerModel) => void;

  /** Clear the pending model after the Composer has applied it. */
  clearPendingModel: () => void;
}

/** A provider model handed to the next new-thread Composer. */
export interface PendingComposerAppend {
  threadId: string;
  text: string;
}

export interface PendingComposerModel {
  provider: ProviderId;
  modelId: string;
}

/** True when a draft carries nothing worth persisting or restoring. */
export function draftHasNoSendableContent(draft: ComposerDraft): boolean {
  return !hasComposerContent(draft) && !hasNextMessageContent(draft);
}

function hasComposerContent(draft: ComposerDraft): boolean {
  return draft.input.trim() !== ""
    || draft.attachments.length > 0
    || (draft.selectedTextComments?.length ?? 0) > 0
    || Boolean(draft.selectedTextCommentEditor);
}

function hasLineCommentContent(draft: ComposerDraft): boolean {
  return (draft.diffComments?.length ?? 0) > 0
    || Boolean(draft.diffCommentEditor)
    || (draft.fileComments?.length ?? 0) > 0
    || Boolean(draft.fileCommentEditor);
}

function hasNextMessageContent(draft: ComposerDraft): boolean {
  return hasLineCommentContent(draft)
    || (draft.browserNotePages?.length ?? 0) > 0
    || Boolean(draft.planCommentEditor)
    || (draft.submissions?.length ?? 0) > 0;
}

/** Revokes preview URLs and releases capture spill files owned by these attachments. */
export function releaseComposerAttachmentResources(attachments: readonly PendingAttachment[]): void {
  for (const attachment of attachments) {
    if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
  }
  const spillPaths = collectSpillPathsFromPendingAttachments(attachments);
  if (spillPaths.length > 0) void releaseBrowserCaptureSpills(spillPaths);
}

function removeDraft(
  drafts: Record<string, ComposerDraft>,
  threadId: string,
): Record<string, ComposerDraft> {
  const nextDrafts = { ...drafts };
  delete nextDrafts[threadId];
  return nextDrafts;
}

function revokeReplacedAttachmentPreviewUrls(
  existing: ComposerDraft | undefined,
  draft: ComposerDraft,
): void {
  if (!existing) return;
  const retainedUrls = new Set(draft.attachments.map((attachment) => attachment.previewUrl));
  releaseComposerAttachmentResources(existing.attachments.filter(
    (attachment) => attachment.previewUrl && !retainedUrls.has(attachment.previewUrl),
  ));
}

function parseStoredDrafts(raw: unknown): Record<string, ComposerDraft> {
  if (!raw || typeof raw !== "object") return {};
  const drafts: Record<string, ComposerDraft> = {};
  for (const [threadId, value] of Object.entries(raw)) {
    const parsed = parseStoredComposerDraft(value);
    if (parsed) drafts[threadId] = parsed;
  }
  return drafts;
}

/** Zustand store for per-thread composer draft persistence. */
export const useComposerDraftStore = create<ComposerDraftState>()(
  persist(
    (set, get) => ({
      drafts: {},
      pendingPrefill: null,
      pendingAppend: null,
      pendingModel: null,

      saveDraft: (threadId, composerDraft) => {
        const existing = get().drafts[threadId];
        const draft = { ...composerDraft, ...mergeNextMessageFields(existing, composerDraft) };
        if (draftHasNoSendableContent(draft)) {
          // Don't store empty drafts; clean up if one existed
          if (!existing) return;
          releaseComposerAttachmentResources(existing.attachments);
          set({ drafts: removeDraft(get().drafts, threadId) });
          flushPendingDraftWrites();
          return;
        }
        // Revoke blob URLs from the previous draft that are not reused in the new one
        revokeReplacedAttachmentPreviewUrls(existing, draft);
        set({ drafts: { ...get().drafts, [threadId]: draft } });
      },

      getDraft: (threadId) => {
        return get().drafts[threadId];
      },

      clearDraft: (threadId) => {
        const draft = get().drafts[threadId];
        if (!draft) return;
        releaseComposerAttachmentResources(draft.attachments);
        set({ drafts: removeDraft(get().drafts, threadId) });
        flushPendingDraftWrites();
      },

      removeDraftAfterAttachmentTransfer: (threadId) => {
        if (!get().drafts[threadId]) return;
        set({ drafts: removeDraft(get().drafts, threadId) });
        flushPendingDraftWrites();
      },

      clearSentComposerFields: (threadId, { releaseAttachments }) => {
        const draft = get().drafts[threadId];
        if (!draft) return;
        if (releaseAttachments) releaseComposerAttachmentResources(draft.attachments);
        const remaining = { ...NO_COMPOSER_STATE, ...nextMessageFields(draft) };
        set({
          drafts: draftHasNoSendableContent(remaining)
            ? removeDraft(get().drafts, threadId)
            : { ...get().drafts, [threadId]: remaining },
        });
        flushPendingDraftWrites();
      },

      updateNextMessage: (threadId, update) => {
        const existing = get().drafts[threadId] ?? { ...NO_COMPOSER_STATE };
        const next = update(existing);
        if (next === existing) return;
        set({
          drafts: draftHasNoSendableContent(next)
            ? removeDraft(get().drafts, threadId)
            : { ...get().drafts, [threadId]: next },
        });
      },

      setPendingPrefill: (text) => set({ pendingPrefill: text }),

      clearPendingPrefill: () => set({ pendingPrefill: null }),

      // A second request before the Composer consumes the first joins it, so two quick sends lose nothing.
      appendToComposer: (threadId, text) =>
        set((state) => ({
          pendingAppend: state.pendingAppend?.threadId === threadId
            ? { threadId, text: `${state.pendingAppend.text}\n\n${text}` }
            : { threadId, text },
        })),

      clearPendingAppend: () => set({ pendingAppend: null }),

      setPendingModel: (model) => set({ pendingModel: model }),

      clearPendingModel: () => set({ pendingModel: null }),
    }),
    {
      name: "mcode-composer-drafts",
      version: 2,
      // v2 only adds optional next-message fields, so v1 drafts load unchanged.
      migrate: (persisted) => persisted as { drafts: Record<string, ComposerDraft> },
      // Persist calls partialize on every change, so it only hands over the live reference; the projection runs once per write.
      partialize: (state) => ({ drafts: state.drafts }),
      storage: createDebouncedDraftStorage(({ drafts }: { drafts: Record<string, ComposerDraft> }) => ({
        drafts: Object.fromEntries(
          Object.entries(drafts)
            .filter(([, draft]) => canPersistComposerDraft(draft))
            .map(([threadId, draft]) => [threadId, serializeComposerDraft(draft)]),
        ),
      })),
      merge: (persisted, current) => ({
        ...current,
        drafts: parseStoredDrafts(
          (persisted as { drafts?: unknown } | undefined)?.drafts,
        ),
      }),
    },
  ),
);
