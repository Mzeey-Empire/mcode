import { createMockThread } from "@mcode/contracts/testing";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ORCHESTRATION_MODES } from "@mcode/contracts/models/enums";
import { type SelectedTextComment } from "@mcode/contracts/models/selected-text-comment";
import { INTERACTION_MODES, PERMISSION_MODES } from "@/transport";

import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { useComposerDraftStore, type ComposerDraft } from "@/stores/composerDraftStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { flushPendingDraftWrites } from "@/lib/debounced-draft-storage";
import {
  useThreadDraftStore,
  type ThreadDraftPayload,
} from "@/stores/threadDraftStore";
import { useComposerFormController } from "./useComposerFormController";

const comment: SelectedTextComment = {
  id: "11111111-1111-4111-8111-111111111111",
  displayNumber: 1,
  source: {
    threadId: "thread-1",
    messageId: "message-1",
    sourceRole: "assistant",
    start: 0,
    end: 5,
    quote: "focus",
  },
  note: "Saved note",
  mentions: [],
};

describe("useComposerFormController selected-text drafts", () => {
  beforeEach(() => {
    useComposerDraftStore.setState({ drafts: {}, pendingPrefill: null });
    useWorkspaceStore.setState({ threads: [] });
  });

  it("keeps a saved card when the source editor closes in the same update batch", () => {
    const { result } = renderHook(() => useComposerFormController({ isNewThread: true }));
    const editor = {
      source: comment.source,
      note: "Unsaved note",
      mentions: [],
      escapeWarned: false,
      outsideWarned: false,
      anchor: "source" as const,
    };

    act(() => {
      result.current.setSelectedTextComments([comment], editor);
      result.current.setSelectedTextCommentEditor(undefined);
    });

    expect(result.current.state).toMatchObject({
      selectedTextComments: [comment],
      selectedTextCommentEditor: undefined,
    });
  });

  it("requires a repeat submission attempt before discarding a dirty editor", () => {
    const { result } = renderHook(() => useComposerFormController({ isNewThread: true }));

    act(() => {
      result.current.setSelectedTextCommentEditor({
        source: comment.source,
        note: "Unsaved note",
        mentions: [],
        escapeWarned: false,
        outsideWarned: false,
        anchor: "card",
      });
    });

    expect(result.current.state.selectedTextComments).toEqual([]);

    let firstAttempt: string | null = null;
    act(() => {
      firstAttempt = result.current.requestSelectedTextCommentEditorDismissal();
    });
    expect(firstAttempt).toBe("Repeat this action to discard this comment.");
    expect(result.current.state.selectedTextCommentEditor?.outsideWarned).toBe(true);

    let secondAttempt: string | null = null;
    act(() => {
      secondAttempt = result.current.requestSelectedTextCommentEditorDismissal();
    });
    expect(secondAttempt).toBeNull();
    expect(result.current.state.selectedTextCommentEditor).toBeUndefined();
  });

  it.each([
    ["preparing", { clientPreparing: true, clientError: null }],
    ["failed", { clientPreparing: false, clientError: "Creation failed" }],
  ])("keeps a %s placeholder's first message out of the composer and intact for Edit message", async (_state, flags) => {
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const placeholder = {
      ...createMockThread({ id: "pending-thread", model: "gpt-5.5", provider: "codex" }),
      ...flags,
    };
    const other = createMockThread({ id: "other-thread" });
    useWorkspaceStore.setState({ threads: [placeholder, other] });
    const keptMessage: ComposerDraft = {
      input: "Original request.",
      mentions: [],
      selectedTextComments: [comment],
      attachments: [{
        id: "attachment-1",
        name: "preview.png",
        mimeType: "image/png",
        sizeBytes: 128,
        previewUrl: "blob:kept-preview",
        filePath: "C:/tmp/preview.png",
      }],
      modelId: "gpt-5.5",
      provider: "codex",
      reasoning: "high",
    };
    useComposerDraftStore.getState().saveDraft(placeholder.id, keptMessage);
    const { result, rerender } = renderHook(
      ({ thread }: { thread: typeof placeholder | typeof other }) => useComposerFormController({
        threadId: thread.id,
        isNewThread: false,
        activeThread: thread,
      }),
      { initialProps: { thread: placeholder as typeof placeholder | typeof other } },
    );
    await act(async () => {});

    expect(result.current.state.text).toBe("");
    expect(result.current.state.selectedTextComments).toEqual([]);
    expect(result.current.state.selection.modelId).toBe("gpt-5.5");

    rerender({ thread: other });
    await act(async () => {});

    expect(useComposerDraftStore.getState().getDraft(placeholder.id)).toMatchObject(keptMessage);
    expect(revokeObjectUrl).not.toHaveBeenCalled();
    revokeObjectUrl.mockRestore();
  });
});

function draftPayload(input: string): ThreadDraftPayload {
  return {
    workspaceId: "ws-1",
    draft: {
      input,
      mentions: [],
      selectedTextComments: [],
      attachments: [],
      modelId: "gpt-5.5",
      provider: "codex",
      reasoning: "high",
    },
    selection: {
      interactionMode: INTERACTION_MODES.PLAN,
      permissionMode: PERMISSION_MODES.FULL,
      orchestrationMode: ORCHESTRATION_MODES.STANDARD,
      approvalReviewMode: "manual",
      thinking: null,
    },
    target: {
      mode: "worktree",
      branch: "main",
      branchSource: "branch",
      branchRemote: null,
      startFromOrigin: false,
      selectedWorktree: null,
    },
  };
}

describe("useComposerFormController new-thread drafts", () => {
  beforeEach(() => {
    localStorage.clear();
    useComposerDraftStore.setState({ drafts: {}, pendingPrefill: null });
    useThreadDraftStore.setState({ drafts: {} });
    useWorkspaceStore.setState({
      threads: [],
      activeDraftId: null,
      activeWorkspaceId: "ws-1",
    });
  });

  it("materializes a persisted draft entity on first input", async () => {
    const { result } = renderHook(() => useComposerFormController({
      isNewThread: true,
      workspaceId: "ws-1",
      draftId: null,
    }));

    act(() => result.current.updateDraft("Ship the fix", []));

    await waitFor(() => {
      const drafts = Object.values(useThreadDraftStore.getState().drafts);
      expect(drafts).toHaveLength(1);
      expect(drafts[0].draft.input).toBe("Ship the fix");
      expect(drafts[0].workspaceId).toBe("ws-1");
    });
    const [id] = Object.keys(useThreadDraftStore.getState().drafts);
    expect(useWorkspaceStore.getState().activeDraftId).toBe(id);
  });

  it("does not materialize for a branch composer or a missing workspace", async () => {
    const branch = renderHook(() => useComposerFormController({
      isNewThread: true,
      workspaceId: "ws-1",
      draftId: undefined,
      branchFromMessageId: "m1",
    }));
    act(() => branch.result.current.updateDraft("fork work", []));
    const noWorkspace = renderHook(() => useComposerFormController({
      isNewThread: true,
      draftId: null,
    }));
    act(() => noWorkspace.result.current.updateDraft("orphan", []));

    await act(async () => {});
    expect(Object.keys(useThreadDraftStore.getState().drafts)).toHaveLength(0);
  });

  it("defaults Fast from the selected provider's own setting", () => {
    const { settings } = useSettingsStore.getState();
    useSettingsStore.setState({
      settings: { ...settings, provider: { ...settings.provider, claude: { ...settings.provider.claude, fastMode: true }, codex: { ...settings.provider.codex, fastMode: false } } },
    });
    const { result } = renderHook(() => useComposerFormController({ isNewThread: true }));

    act(() => result.current.updateSelection({ provider: "claude", modelId: "claude-opus-5-5" }));
    expect(result.current.defaults.fastDefault).toBe(true);
    act(() => result.current.updateSelection({ provider: "codex", modelId: "gpt-9-deep" }));
    expect(result.current.defaults.fastDefault).toBe(false);
  });

  it("starts a fresh composer on the model chosen from a new-model announcement, once", async () => {
    useSettingsStore.setState({ loaded: true });
    useComposerDraftStore.getState().setPendingModel({ provider: "codex", modelId: "gpt-6-astra" });
    const { result } = renderHook(() => useComposerFormController({
      isNewThread: true,
      workspaceId: "ws-1",
      draftId: null,
    }));

    await waitFor(() => expect(result.current.state.selection.modelId).toBe("gpt-6-astra"));
    expect(result.current.state.selection.provider).toBe("codex");
    expect(useComposerDraftStore.getState().pendingModel).toBeNull();
  });

  it("keeps the announced model when Try runs before a project is chosen", async () => {
    useSettingsStore.setState({ loaded: true });
    useComposerDraftStore.getState().setPendingModel({ provider: "codex", modelId: "gpt-6-astra" });
    const { result, rerender } = renderHook(
      ({ workspaceId }: { workspaceId?: string }) => useComposerFormController({
        isNewThread: true,
        workspaceId,
        draftId: null,
      }),
      { initialProps: {} as { workspaceId?: string } },
    );
    await waitFor(() => expect(result.current.state.selection.modelId).not.toBe(""));
    expect(useComposerDraftStore.getState().pendingModel).not.toBeNull();

    rerender({ workspaceId: "ws-1" });

    await waitFor(() => expect(result.current.state.selection.modelId).toBe("gpt-6-astra"));
    expect(result.current.state.selection.provider).toBe("codex");
    expect(useComposerDraftStore.getState().pendingModel).toBeNull();
  });

  it("restores input and selection from a bound draft entity", async () => {
    const id = useThreadDraftStore.getState().saveDraft(draftPayload("saved draft"))!;
    const { result } = renderHook(() => useComposerFormController({
      isNewThread: true,
      workspaceId: "ws-1",
      draftId: id,
    }));

    await waitFor(() => expect(result.current.state.text).toBe("saved draft"));
    expect(result.current.state.selection.interactionMode).toBe(INTERACTION_MODES.PLAN);
  });

  it("removes the entity when the composer empties", async () => {
    const id = useThreadDraftStore.getState().saveDraft(draftPayload("to clear"))!;
    const { result } = renderHook(() => useComposerFormController({
      isNewThread: true,
      workspaceId: "ws-1",
      draftId: id,
    }));
    await waitFor(() => expect(result.current.state.text).toBe("to clear"));

    act(() => result.current.updateDraft("", []));

    await waitFor(() =>
      expect(useThreadDraftStore.getState().drafts[id]).toBeUndefined(),
    );
  });

  it("consumes the entity on submit and rolls it back after a failed dispatch", async () => {
    const id = useThreadDraftStore.getState().saveDraft(draftPayload("send me"))!;
    // Mirrors ChatViewSurface: the store owns the binding and the composer
    // receives it as a prop.
    useWorkspaceStore.setState({ activeDraftId: id });
    const { result } = renderHook(() => {
      const draftId = useWorkspaceStore((state) => state.activeDraftId);
      return useComposerFormController({
        isNewThread: true,
        workspaceId: "ws-1",
        draftId,
      });
    });
    await waitFor(() => expect(result.current.state.text).toBe("send me"));

    const submission = result.current.readSubmission();
    act(() => {
      expect(result.current.clearSubmittedDraft(submission)).toBe(true);
    });
    expect(useThreadDraftStore.getState().drafts[id]).toBeUndefined();
    expect(useWorkspaceStore.getState().activeDraftId).toBeNull();

    act(() => result.current.restoreFailedDispatch());

    expect(useThreadDraftStore.getState().drafts[id]).toBeDefined();
    expect(useWorkspaceStore.getState().activeDraftId).toBe(id);
    await waitFor(() => expect(result.current.state.text).toBe("send me"));
  });

  it("keeps the departing draft's target when switching to another draft", async () => {
    const idA = useThreadDraftStore.getState().saveDraft({
      ...draftPayload("draft A"),
      target: { ...draftPayload("draft A").target, branch: "branch-a" },
    })!;
    const idB = useThreadDraftStore.getState().saveDraft({
      ...draftPayload("draft B"),
      target: { ...draftPayload("draft B").target, mode: "direct", branch: "branch-b" },
    })!;

    useWorkspaceStore.getState().openThreadDraft("ws-1", idA);
    const { result } = renderHook(() => {
      const draftId = useWorkspaceStore((state) => state.activeDraftId);
      return useComposerFormController({
        isNewThread: true,
        workspaceId: "ws-1",
        draftId,
      });
    });
    await waitFor(() => expect(result.current.state.text).toBe("draft A"));

    // openThreadDraft writes B's target into the shared newThread* fields in
    // the same set() that rebinds the composer, so the departing save must not
    // re-snapshot live globals.
    act(() => useWorkspaceStore.getState().openThreadDraft("ws-1", idB));
    await waitFor(() => expect(result.current.state.text).toBe("draft B"));

    expect(useThreadDraftStore.getState().drafts[idA]?.target.branch).toBe("branch-a");
  });
});

describe("useComposerFormController append requests", () => {
  beforeEach(() => {
    localStorage.clear();
    useComposerDraftStore.setState({ drafts: {}, pendingPrefill: null, pendingAppend: null });
    useWorkspaceStore.setState({ threads: [] });
  });

  it("adds text after the thread's half-written message instead of replacing it", async () => {
    const { result } = renderHook(() => useComposerFormController({ threadId: "thread-1", isNewThread: false }));
    act(() => result.current.updateDraft("Please look at this.", []));

    act(() => useComposerDraftStore.getState().appendToComposer("thread-1", "> quoted"));

    await waitFor(() => expect(result.current.state.text).toBe("Please look at this.\n\n> quoted"));
    expect(useComposerDraftStore.getState().pendingAppend).toBeNull();
  });

  it("fills an empty draft without a leading gap, and leaves another thread's request alone", async () => {
    const { result } = renderHook(() => useComposerFormController({ threadId: "thread-1", isNewThread: false }));

    act(() => useComposerDraftStore.getState().appendToComposer("thread-2", "not mine"));
    expect(result.current.state.text).toBe("");
    expect(useComposerDraftStore.getState().pendingAppend).toEqual({ threadId: "thread-2", text: "not mine" });

    act(() => useComposerDraftStore.getState().appendToComposer("thread-1", "mine"));
    await waitFor(() => expect(result.current.state.text).toBe("mine"));
  });
});

describe("useComposerFormController durable draft writes", () => {
  const storedDrafts = (key: string): Record<string, { input?: string; draft?: { input: string } }> =>
    (JSON.parse(localStorage.getItem(key) ?? "{}") as { state?: { drafts?: Record<string, { input?: string }> } }).state?.drafts ?? {};
  const storedThreadInput = (threadId: string) => storedDrafts("mcode-composer-drafts")[threadId]?.input;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    localStorage.clear();
    useComposerDraftStore.setState({ drafts: {}, pendingPrefill: null });
    useThreadDraftStore.setState({ drafts: {} });
    useWorkspaceStore.setState({ threads: [], activeDraftId: null, activeWorkspaceId: "ws-1" });
  });
  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  });

  async function mountThread(threadId = "thread-1") {
    const hook = renderHook(
      ({ id }: { id: string }) => useComposerFormController({ threadId: id, isNewThread: false }),
      { initialProps: { id: threadId } },
    );
    await act(async () => {});
    return hook;
  }

  it("keeps typing in the store at once and writes the text once after a pause", async () => {
    const { result } = await mountThread();
    for (const text of ["h", "he", "hel"]) act(() => result.current.updateDraft(text, []));

    expect(useComposerDraftStore.getState().getDraft("thread-1")?.input).toBe("hel");
    expect(storedThreadInput("thread-1")).toBeUndefined();
    act(() => { vi.advanceTimersByTime(300); });
    expect(storedThreadInput("thread-1")).toBe("hel");
  });

  it("writes a departing owner's text at once when the composer moves to another thread", async () => {
    const { result, rerender } = await mountThread("thread-1");
    act(() => result.current.updateDraft("draft one", []));
    expect(storedThreadInput("thread-1")).toBeUndefined();

    rerender({ id: "thread-2" });
    await act(async () => {});

    expect(storedThreadInput("thread-1")).toBe("draft one");
  });

  it("writes pending text when the composer unmounts", async () => {
    const { result, unmount } = await mountThread();
    act(() => result.current.updateDraft("unmounting", []));

    unmount();

    expect(storedThreadInput("thread-1")).toBe("unmounting");
  });

  it("removes already persisted text immediately when Send clears the draft", async () => {
    const { result } = await mountThread();
    act(() => result.current.updateDraft("send me", []));
    flushPendingDraftWrites();
    const submission = result.current.readSubmission();

    act(() => { expect(result.current.clearSubmittedDraft(submission)).toBe(true); });

    expect(storedThreadInput("thread-1")).toBeUndefined();
    expect(localStorage.getItem("mcode-composer-drafts") ?? "").not.toContain("send me");
  });

  it("leaves nothing to restore when a send clears the draft before the write", async () => {
    const { result } = await mountThread();
    act(() => result.current.updateDraft("send me", []));
    const submission = result.current.readSubmission();

    act(() => { expect(result.current.clearSubmittedDraft(submission)).toBe(true); });
    act(() => { vi.advanceTimersByTime(300); });

    expect(storedThreadInput("thread-1")).toBeUndefined();
    expect(localStorage.getItem("mcode-composer-drafts") ?? "").not.toContain("send me");
  });

  it("creates the new-thread draft at once on first input and writes it after the pause", async () => {
    const { result } = renderHook(() => useComposerFormController({ isNewThread: true, workspaceId: "ws-1", draftId: null }));
    await act(async () => {});

    act(() => result.current.updateDraft("Ship it", []));
    await act(async () => {});

    const [id] = Object.keys(useThreadDraftStore.getState().drafts);
    expect(useThreadDraftStore.getState().drafts[id].draft.input).toBe("Ship it");
    expect(useWorkspaceStore.getState().activeDraftId).toBe(id);
    expect(storedDrafts("mcode-thread-drafts")[id]).toBeUndefined();
    act(() => { vi.advanceTimersByTime(300); });
    expect(storedDrafts("mcode-thread-drafts")[id]?.draft?.input).toBe("Ship it");
  });
});
