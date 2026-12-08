// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INTERACTION_MODES, PERMISSION_MODES } from "@/transport";
import { ORCHESTRATION_MODES } from "@mcode/contracts/models/enums";
import type { ComposerDraft } from "@/stores/composerDraftStore";
import { flushPendingDraftWrites } from "@/lib/debounced-draft-storage";
import {
  useThreadDraftStore,
  type ThreadDraftPayload,
  type ThreadDraftSelection,
  type ThreadDraftTarget,
} from "@/stores/threadDraftStore";

const composerDraft: ComposerDraft = {
  input: "unsent message",
  attachments: [],
  modelId: "gpt-5.5",
  provider: "codex",
  reasoning: "high",
};

const selection: ThreadDraftSelection = {
  interactionMode: INTERACTION_MODES.PLAN,
  permissionMode: PERMISSION_MODES.FULL,
  orchestrationMode: ORCHESTRATION_MODES.STANDARD,
  approvalReviewMode: "manual",
  thinking: null,
};

const target: ThreadDraftTarget = {
  mode: "worktree",
  branch: "main",
  branchSource: "branch",
  branchRemote: null,
  startFromOrigin: false,
  selectedWorktree: null,
};

function payload(overrides: Partial<ThreadDraftPayload> = {}): ThreadDraftPayload {
  return { workspaceId: "ws-1", draft: composerDraft, selection, target, ...overrides };
}

describe("threadDraftStore", () => {
  beforeEach(() => {
    localStorage.clear();
    useThreadDraftStore.setState({ drafts: {} });
  });

  it("creates an entity with workspace ownership and timestamps", () => {
    const id = useThreadDraftStore.getState().saveDraft(payload());
    expect(id).toBeTruthy();
    const entity = useThreadDraftStore.getState().drafts[id!];
    expect(entity).toMatchObject({
      id,
      workspaceId: "ws-1",
      draft: composerDraft,
      selection,
      target,
    });
    expect(entity.createdAt).toBeGreaterThan(0);
    expect(entity.updatedAt).toBeGreaterThanOrEqual(entity.createdAt);
  });

  it("persists entities to localStorage once typing pauses", () => {
    vi.useFakeTimers();
    try {
      const id = useThreadDraftStore.getState().saveDraft(payload());
      vi.advanceTimersByTime(300);
      const stored = JSON.parse(localStorage.getItem("mcode-thread-drafts") ?? "{}");
      expect(stored.state.drafts[id!].draft.input).toBe("unsent message");
      expect(stored.state.drafts[id!].workspaceId).toBe("ws-1");
    } finally {
      vi.useRealTimers();
    }
  });

  it("restores legacy Copilot drafts while discarding the retired agent selection", async () => {
    const legacyDraft = {
      id: "legacy-copilot",
      workspaceId: "ws-1",
      createdAt: 100,
      updatedAt: 200,
      draft: { ...composerDraft, provider: "copilot", modelId: "gpt-4.1" },
      selection: { ...selection, copilotAgent: "code-review", thinking: true },
      target,
    };
    localStorage.setItem("mcode-thread-drafts", JSON.stringify({
      version: 1,
      state: { drafts: { [legacyDraft.id]: legacyDraft } },
    }));

    await useThreadDraftStore.persist.rehydrate();

    const restored = useThreadDraftStore.getState().drafts[legacyDraft.id];
    expect(restored).toEqual({
      ...legacyDraft,
      draft: expect.objectContaining(legacyDraft.draft),
      selection: { ...selection, thinking: true },
    });
    expect(restored.selection).not.toHaveProperty("copilotAgent");

    useThreadDraftStore.getState().saveDraft({
      ...restored,
      draft: { ...restored.draft, input: "continue the saved draft" },
    });
    window.dispatchEvent(new Event("pagehide"));
    const persisted = JSON.parse(localStorage.getItem("mcode-thread-drafts") ?? "{}");
    expect(persisted.state.drafts[legacyDraft.id].selection).toEqual({ ...selection, thinking: true });
    expect(persisted.state.drafts[legacyDraft.id].draft.input).toBe("continue the saved draft");
  });

  it("restores drafts saved with the retired branchManuallySelected flag", async () => {
    const savedDraft = {
      id: "saved-with-flag",
      workspaceId: "ws-1",
      createdAt: 100,
      updatedAt: 200,
      draft: composerDraft,
      selection,
      target: { ...target, branchManuallySelected: true },
    };
    localStorage.setItem("mcode-thread-drafts", JSON.stringify({
      version: 1,
      state: { drafts: { [savedDraft.id]: savedDraft } },
    }));

    await useThreadDraftStore.persist.rehydrate();

    expect(useThreadDraftStore.getState().drafts[savedDraft.id]?.target).toMatchObject(target);
  });

  it("loads a draft saved before Start from origin with the switch off", async () => {
    const savedTarget = { mode: "worktree", branch: "main", branchSource: "branch", selectedWorktree: null };
    const savedDraft = {
      id: "saved-before-origin",
      workspaceId: "ws-1",
      createdAt: 100,
      updatedAt: 200,
      draft: composerDraft,
      selection,
      target: savedTarget,
    };
    localStorage.setItem("mcode-thread-drafts", JSON.stringify({
      version: 1,
      state: { drafts: { [savedDraft.id]: savedDraft } },
    }));

    await useThreadDraftStore.persist.rehydrate();

    expect(useThreadDraftStore.getState().drafts[savedDraft.id]?.target).toEqual({
      mode: "worktree",
      branch: "main",
      branchSource: "branch",
      branchRemote: null,
      startFromOrigin: false,
      selectedWorktree: null,
    });
  });

  describe("picked pull request", () => {
    async function reloadWithTarget(savedTarget: Record<string, unknown>) {
      const savedDraft = { id: "saved-pick", workspaceId: "ws-1", createdAt: 100, updatedAt: 200, draft: composerDraft, selection, target: savedTarget };
      localStorage.setItem("mcode-thread-drafts", JSON.stringify({ version: 1, state: { drafts: { [savedDraft.id]: savedDraft } } }));
      await useThreadDraftStore.persist.rehydrate();
      return useThreadDraftStore.getState().drafts[savedDraft.id]?.target;
    }
    const savedPick = { mode: "worktree", branch: "fix/login", branchSource: "pr", pullRequestNumber: 42, selectedWorktree: null };

    it("keeps the repository and the refusal flag a draft was saved with", async () => {
      const restored = await reloadWithTarget({ ...savedPick, pullRequestRepository: "acme/app", pullRequestRejected: true });
      expect(restored).toMatchObject({ pullRequestNumber: 42, pullRequestRepository: "acme/app", pullRequestRejected: true });
    });

    it("loads a draft saved with only a number without inventing a repository", async () => {
      const restored = await reloadWithTarget(savedPick);
      expect(restored).toMatchObject({ branchSource: "pr", pullRequestNumber: 42 });
      expect(restored).not.toHaveProperty("pullRequestRepository");
      expect(restored).not.toHaveProperty("pullRequestRejected");
    });

    it("drops a repository that is not a string", async () => {
      const restored = await reloadWithTarget({ ...savedPick, pullRequestRepository: 7, pullRequestRejected: "yes" });
      expect(restored).not.toHaveProperty("pullRequestRepository");
      expect(restored).not.toHaveProperty("pullRequestRejected");
    });
  });

  it("removes the entity when the draft empties and ignores fresh empty saves", () => {
    const id = useThreadDraftStore.getState().saveDraft(payload())!;
    const result = useThreadDraftStore.getState().saveDraft(
      payload({ id, draft: { ...composerDraft, input: "  " } }),
    );
    expect(result).toBeNull();
    expect(useThreadDraftStore.getState().drafts[id]).toBeUndefined();

    expect(
      useThreadDraftStore.getState().saveDraft(
        payload({ draft: { ...composerDraft, input: "" } }),
      ),
    ).toBeNull();
    expect(Object.keys(useThreadDraftStore.getState().drafts)).toHaveLength(0);
  });

  it("skips identical writes so reopening a draft does not reorder it", () => {
    const store = useThreadDraftStore.getState();
    const id = store.saveDraft(payload())!;
    const first = useThreadDraftStore.getState().drafts[id];
    useThreadDraftStore.getState().saveDraft(payload({ id }));
    const second = useThreadDraftStore.getState().drafts[id];
    expect(second.updatedAt).toBe(first.updatedAt);
    expect(second).toBe(first);
  });

  it("removes only the removed workspace's drafts", () => {
    const store = useThreadDraftStore.getState();
    const mine = store.saveDraft(payload({ workspaceId: "ws-1" }))!;
    const other = store.saveDraft(payload({ workspaceId: "ws-2" }))!;
    useThreadDraftStore.getState().removeWorkspaceDrafts("ws-1");
    expect(useThreadDraftStore.getState().drafts[mine]).toBeUndefined();
    expect(useThreadDraftStore.getState().drafts[other]).toBeDefined();
  });

  it("releases attachment resources when a draft is removed", () => {
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const id = useThreadDraftStore.getState().saveDraft(
      payload({
        draft: {
          ...composerDraft,
          attachments: [{
            id: "a1",
            name: "x.png",
            mimeType: "image/png",
            sizeBytes: 1,
            previewUrl: "blob:live",
            filePath: "C:/tmp/x.png",
          }],
        },
      }),
    )!;
    useThreadDraftStore.getState().removeDraft(id);
    expect(revoke).toHaveBeenCalledWith("blob:live");
    expect(useThreadDraftStore.getState().drafts[id]).toBeUndefined();
    revoke.mockRestore();
  });

  it("restores a removed entity verbatim for dispatch rollback", () => {
    const store = useThreadDraftStore.getState();
    const id = store.saveDraft(payload())!;
    const entity = useThreadDraftStore.getState().drafts[id];
    useThreadDraftStore.getState().removeDraftAfterAttachmentTransfer(id);
    expect(useThreadDraftStore.getState().drafts[id]).toBeUndefined();
    useThreadDraftStore.getState().restoreDraft(entity);
    expect(useThreadDraftStore.getState().drafts[id]).toBe(entity);
  });
});

describe("threadDraftStore durable writes", () => {
  const KEY = "mcode-thread-drafts";
  const stored = (): Record<string, { draft: { input: string } }> | undefined =>
    (JSON.parse(localStorage.getItem(KEY) ?? "{}") as { state?: { drafts?: Record<string, { draft: { input: string } }> } }).state?.drafts;

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    useThreadDraftStore.setState({ drafts: {} });
  });
  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("keeps edits in memory at once, serializes nothing while typing, and writes the latest once after the pause", () => {
    const id = useThreadDraftStore.getState().saveDraft(payload())!;
    vi.advanceTimersByTime(300);
    const setItem = vi.spyOn(localStorage, "setItem");
    const stringify = vi.spyOn(JSON, "stringify");

    for (const input of ["one", "one two", "one two three"]) {
      useThreadDraftStore.getState().saveDraft(payload({ id, draft: { ...composerDraft, input } }));
      vi.advanceTimersByTime(100);
    }

    expect(useThreadDraftStore.getState().drafts[id].draft.input).toBe("one two three");
    expect(stringify).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
    vi.advanceTimersByTime(300);
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(stored()?.[id].draft.input).toBe("one two three");
  });

  it("writes pending text when the page hides", () => {
    const id = useThreadDraftStore.getState().saveDraft(payload())!;

    window.dispatchEvent(new Event("pagehide"));

    expect(stored()?.[id].draft.input).toBe("unsent message");
  });

  it("removes an already persisted draft immediately when deleted", () => {
    const id = useThreadDraftStore.getState().saveDraft(payload())!;
    flushPendingDraftWrites();

    useThreadDraftStore.getState().removeDraft(id);

    expect(stored()).toEqual({});
  });

  it("never writes a draft that was removed before the write", () => {
    const setItem = vi.spyOn(localStorage, "setItem");
    const id = useThreadDraftStore.getState().saveDraft(payload())!;
    useThreadDraftStore.getState().removeDraft(id);
    vi.advanceTimersByTime(300);

    expect(stored()).toEqual({});
    expect(setItem.mock.calls.every(([, value]) => !String(value).includes("unsent message"))).toBe(true);
  });

  it("writes the restored draft when a dispatch rolls back before the timer", () => {
    const id = useThreadDraftStore.getState().saveDraft(payload())!;
    vi.advanceTimersByTime(300);
    const entity = useThreadDraftStore.getState().drafts[id];
    useThreadDraftStore.getState().removeDraftAfterAttachmentTransfer(id);
    useThreadDraftStore.getState().restoreDraft(entity);
    vi.advanceTimersByTime(300);

    expect(stored()?.[id].draft.input).toBe("unsent message");
  });
});
