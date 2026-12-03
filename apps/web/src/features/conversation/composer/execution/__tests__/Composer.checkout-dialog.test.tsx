import { createMockThread, createMockWorkspace } from "@mcode/contracts/testing";
import React from "react";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ORCHESTRATION_MODES } from "@mcode/contracts/models/enums";
import { type AgentEvent } from "@mcode/contracts/events/agent-event";
import { type DraftDiffComment } from "@mcode/contracts/models/next-message-draft";
import { type PreviewAnnotationPayloadV2 } from "@mcode/contracts/models/browser-preview";
import { type SelectedTextComment } from "@mcode/contracts/models/selected-text-comment";
import { Composer } from "../../Composer";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { emptyWorktreeListing } from "@/features/projects/state/worktree-listing";
import { usePreviewAnnotationStore } from "@/features/preview/state/previewAnnotationStore";
import { usePreviewDesignModeStore } from "@/features/preview/state/previewDesignModeStore";
import { useQueueStore } from "@/stores/queueStore";
import {
  getTestThreadMessages,
  resetThreadStoreForTests,
  seedThreadRecord,
} from "@/stores/thread-store-test-utils";
import { useThreadStore } from "@/stores/threadStore";
import { useToastStore } from "@/stores/toastStore";
import { useComposerDraftStore } from "@/stores/composerDraftStore";
import { useThreadDraftStore } from "@/stores/threadDraftStore";
import { mockTransport } from "@/__tests__/mocks/transport";
import { RpcError } from "@/transport/ws-transport";
import { INTERACTION_MODES, PERMISSION_MODES } from "@/transport";
import type { GitRef } from "@mcode/contracts/git";
import type { BranchTarget } from "../targets/branch-target";
import { invalidateBranchTargets } from "../targets/useBranchTargets";

let lastComposerText = "";
let lastFileAutocompleteOptions: Record<string, unknown> | undefined;
let lastSlashCommandOptions: Record<string, unknown> | undefined;
const EMPTY_QUEUE: [] = [];

const transcriptComments: readonly SelectedTextComment[] = [
  {
    id: "11111111-1111-4111-8111-111111111111",
    displayNumber: 1,
    source: {
      threadId: "thread-comment",
      messageId: "message-1",
      sourceRole: "assistant",
      start: 0,
      end: 5,
      quote: "First",
    },
    note: "First note",
    mentions: [],
  },
  {
    id: "22222222-2222-4222-8222-222222222222",
    displayNumber: 2,
    source: {
      threadId: "thread-comment",
      messageId: "message-1",
      sourceRole: "assistant",
      start: 6,
      end: 12,
      quote: "Second",
    },
    note: "Second note",
    mentions: [],
  },
];

function gitRef(shortName: string, overrides: Partial<GitRef> = {}): GitRef {
  return {
    kind: "ref",
    fullName: `refs/heads/${shortName}`,
    shortName,
    branchName: shortName,
    remote: null,
    twin: null,
    isCurrent: false,
    isDefault: false,
    worktree: null,
    headSha: "a".repeat(40),
    committedAt: "2026-10-01T12:00:00.000Z",
    ...overrides,
  };
}

function refsPage(items: GitRef[]) {
  return { ok: true, items, total: items.length, nextCursor: null };
}

vi.mock("@/features/preview/notes/stagedDraftImages", () => ({
  readStagedDraftImage: vi.fn(async () => new Uint8Array([1])),
  stageDraftImage: vi.fn(),
  materializeStagedSnapshots: vi.fn(async (_threadId: string, bundle: unknown) => bundle),
}));

vi.mock("@/transport", async () => ({
  ...(await vi.importActual("@/transport")),
  getTransport: () => mockTransport,
}));

vi.mock("@/components/chat/lexical", () => ({
  ComposerEditor: ({
    onChange,
    onSubmit,
    editorRef,
    ariaLabel,
  }: {
    onChange: (text: string, mentions: []) => void;
    onSubmit: () => void;
    editorRef: React.MutableRefObject<{ update: (fn: () => void) => void; focus: () => void } | null>;
    ariaLabel?: string;
  }) => {
    React.useEffect(() => {
      editorRef.current = {
        update: vi.fn(),
        focus: vi.fn(),
      };
    }, [editorRef]);

    return (
      <textarea
        aria-label={ariaLabel}
        onChange={(event) => {
          lastComposerText = event.target.value;
          onChange(event.target.value, []);
        }}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.shiftKey) return;
          event.preventDefault();
          onSubmit();
        }}
      />
    );
  },
  $createTypedMentionNode: vi.fn(),
  extractComposerMessage: vi.fn(() => ({ text: lastComposerText, mentions: [] })),
  insertMentionNode: vi.fn(),
  insertSlashCommandNode: vi.fn(),
}));

vi.mock("@/features/conversation/composer/draft/composer-editor-content", () => ({
  writeComposerContent: vi.fn((_editor: unknown, text: string) => {
    lastComposerText = text;
  }),
}));

vi.mock("@/components/chat/useFileAutocomplete", () => ({
  clearFileListCache: vi.fn(),
  useFileAutocomplete: (options: Record<string, unknown>) => {
    lastFileAutocompleteOptions = options;
    return {
      suggestions: [],
      query: "",
      isOpen: false,
      triggerStart: 0,
      selectSuggestion: vi.fn(),
      handleInputChange: vi.fn(),
      dismiss: vi.fn(),
    };
  },
}));

vi.mock("@/components/chat/useSlashCommand", () => ({
  useSlashCommand: (options: Record<string, unknown>) => {
    lastSlashCommandOptions = options;
    return {
      state: null,
      selectedIndex: 0,
      anchorRect: null,
      isOpen: false,
      onInputChange: vi.fn(),
      onDismiss: vi.fn(),
      onSelect: vi.fn(),
      onKeyDown: vi.fn(),
      onRetry: vi.fn(),
    };
  },
}));

vi.mock("../BranchTargetPicker", () => ({
  BranchTargetPicker: ({ onSelect }: { onSelect: (target: BranchTarget) => void }) => (
    <div>
      <button
        type="button"
        onClick={() => onSelect({ kind: "pull-request", number: 42, title: "Contributor fix", headRefName: "contributor/pr-branch", repository: "acme/app" })}
      >
        Select PR branch
      </button>
      <button
        type="button"
        onClick={() => onSelect({
          kind: "branch",
          name: "release/2",
          branchName: "release/2",
          remote: null,
          twin: null,
          isCurrent: false,
          isDefault: false,
          worktree: null,
        })}
      >
        Select release/2
      </button>
    </div>
  ),
}));

vi.mock("@/components/chat/ModelSelector", () => ({
  ModelSelector: () => <div />,
}));

vi.mock("@/components/chat/AttachmentPreview", () => ({
  AttachmentPreview: ({ attachments }: { attachments: Array<{ name: string; previewUrl: string }> }) => (
    <div data-testid="attachment-preview">
      {attachments.map((attachment) => (
        <div key={attachment.name}>
          {attachment.name}
          {attachment.previewUrl ? (
            <img src={attachment.previewUrl} alt={`Preview image ${attachment.name}`} />
          ) : null}
        </div>
      ))}
    </div>
  ),
}));

vi.mock("@/components/chat/FileTagPopup", () => ({
  FileTagPopup: () => <div />,
  useFileTagPopup: () => ({
    listRef: { current: null },
    selectedIndex: 0,
    onKeyDown: vi.fn(),
  }),
}));

vi.mock("@/components/chat/SpellcheckContextMenu", () => ({
  SpellcheckContextMenu: () => <div />,
}));


vi.mock("@/components/chat/ComposerQueueList", () => ({
  ComposerQueueList: ({
    threadId,
    onLoadIntoComposer,
  }: {
    threadId: string;
    onLoadIntoComposer: (message: unknown) => void;
  }) => {
    const queue = useQueueStore((s) => s.queues[threadId] ?? EMPTY_QUEUE);
    return React.createElement(
      "div",
      null,
      queue.map((message) =>
        React.createElement(
          "button",
          {
            key: message.id,
            type: "button",
            "aria-label": `Edit ${message.displayContent ?? message.content}`,
            onClick: () => onLoadIntoComposer(message),
          },
          "Edit",
        ),
      ),
    );
  },
}));


vi.mock("@/components/chat/SlashCommandTray", () => ({
  SlashCommandTray: () => <div />,
}));

function seedComposerState(
  mode: "direct" | "worktree" | "existing-worktree",
  isGitRepo = true,
) {
  const workspace = createMockWorkspace({ id: "ws-1", is_git_repo: isGitRepo });
  useWorkspaceStore.setState({
    workspaces: [workspace],
    activeWorkspaceId: workspace.id,
    threads: [],
    activeThreadId: null,
    newThreadMode: mode,
    newThreadBranch: "feature/base",
    selectedWorktree: mode === "existing-worktree"
      ? { name: "existing", path: "/repo/.worktrees/existing", branch: "feature/base" }
      : null,
    worktreeListing: emptyWorktreeListing(workspace.id),
  });
  return workspace;
}

function seedPreparingComposerState() {
  const workspace = createMockWorkspace({ id: "ws-1", is_git_repo: true });
  const placeholder = createMockThread({
    id: "thread-placeholder",
    workspace_id: workspace.id,
    mode: "worktree",
    provider: "codex",
    worktree_path: "/repo/.worktrees/placeholder",
  });
  useWorkspaceStore.setState({
    workspaces: [workspace],
    activeWorkspaceId: workspace.id,
    threads: [{ ...placeholder, clientPreparing: true }],
    activeThreadId: placeholder.id,
    newThreadMode: "existing-worktree",
    newThreadBranch: "main",
    selectedWorktree: { name: "selected", path: "/repo/.worktrees/selected", branch: "main" },
  });
}

async function typeAndSend() {
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("Message Mcode"), "Build this");
  await user.click(screen.getByLabelText("Send message"));
  return user;
}

const PAGE_URL = "http://localhost:44354/product-preview";
const SNAPSHOT_STAGING_ID = "6f1c2a52-3c1e-4c7a-9a55-0d3f6c1b7e10";
const CLEAN_STAGING_ID = "9b0a6a12-52a3-4c0a-8d46-5d0a8f4c2b21";

function makeAnnotation(): PreviewAnnotationPayloadV2 {
  return {
    id: "550e8400-e29b-41d4-a716-446655440001",
    displayNumber: 1,
    pageIdentity: PAGE_URL,
    pageContext: {
      schemaVersion: 2,
      pageUrl: PAGE_URL,
      pageTitle: "Product preview",
      capturedAt: "2026-07-01T00:00:00.000Z",
      bounds: { x: 0, y: 0, width: 1280, height: 720 },
    },
    targetContext: {
      label: "html",
      selectorHint: "html",
      bounds: { x: 12, y: 16, width: 240, height: 80 },
    },
    note: "Make the content flush with the page edge.",
  };
}

function seedBrowserNotes(scopeId: string) {
  const annotation = makeAnnotation();
  useComposerDraftStore.getState().updateNextMessage(scopeId, (draft) => ({
    ...draft,
    browserNotePages: [{
      pageIdentity: PAGE_URL,
      url: PAGE_URL,
      title: "Product preview",
      faviconUrl: null,
      capture: annotation.pageContext,
      scroll: { x: 0, y: 0 },
      cleanCapture: { stagingId: CLEAN_STAGING_ID, name: "page-capture.png", mimeType: "image/png", sizeBytes: 64 },
      snapshot: { stagingId: SNAPSHOT_STAGING_ID, name: "annotation.png", mimeType: "image/png", sizeBytes: 128 },
      notes: [{ ...annotation, revision: 1 }],
    }],
  }));
}

function makePreviewAnnotationBundle() {
  const annotation = makeAnnotation();
  return {
    schemaVersion: 2 as const,
    pages: [{
      pageIdentity: PAGE_URL,
      url: PAGE_URL,
      title: "Product preview",
      faviconUrl: null,
      snapshot: {
        id: SNAPSHOT_STAGING_ID,
        name: "annotation.png",
        mimeType: "image/png" as const,
        sizeBytes: 128,
        sourcePath: "",
        capture: annotation.pageContext,
        scroll: { x: 0, y: 0 },
      },
    }],
    annotations: [annotation],
  };
}

function makeDraftDiffComment(): DraftDiffComment {
  return {
    kind: "diff",
    id: "550e8400-e29b-41d4-a716-446655440002",
    revision: 1,
    displayNumber: 2,
    filePath: "apps/web/src/features/conversation/composer/Composer.tsx",
    side: "right",
    line: 946,
    lineContent: "const diffAnnotationRows = usePreviewAnnotationStore(...);",
    note: "Keep this review target attached to the next prompt.",
  };
}

describe("Composer checkout confirmation", () => {
  beforeAll(() => {
    if (typeof window.ResizeObserver === "undefined") {
      window.ResizeObserver = class ResizeObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    lastComposerText = "";
    lastFileAutocompleteOptions = undefined;
    lastSlashCommandOptions = undefined;
    resetThreadStoreForTests({ runningThreadIds: new Set() });
    useComposerDraftStore.setState({ drafts: {}, pendingPrefill: null });
    useQueueStore.setState({
      queues: {},
      inFlightQueuedMessages: {},
      disposedQueuedMessages: {},
      queueGenerations: {},
      toast: null,
      editingThreadId: null,
    });
    usePreviewAnnotationStore.setState({ byThread: {}, pages: {}, drafts: {} });
    usePreviewDesignModeStore.setState({ pickers: {} });
    useToastStore.setState({ toasts: [] });
    useWorkspaceStore.setState({
      workspaces: [],
      activeWorkspaceId: null,
      threads: [],
      activeThreadId: null,
      newThreadMode: "direct",
      newThreadBranch: "main",
      newThreadBranchSource: "branch",
      newThreadPullRequestNumber: undefined,
      newThreadPullRequestRepository: undefined,
      newThreadPullRequestRejected: false,
      selectedWorktree: null,
    });
    useThreadDraftStore.setState({ drafts: {} });
    (mockTransport.getRemoteUrl as ReturnType<typeof vi.fn>).mockResolvedValue({ webUrl: null, label: "test-project" });
    vi.spyOn(window, "confirm").mockImplementation(() => {
      throw new Error("native confirm should not be used");
    });
    vi.spyOn(window, "alert").mockImplementation(() => {
      throw new Error("native alert should not be used");
    });
    delete (window as unknown as Record<string, unknown>).desktopBridge;
    invalidateBranchTargets("ws-1");
    (mockTransport.listRefs as ReturnType<typeof vi.fn>).mockResolvedValue(refsPage([]));
    (mockTransport.getCurrentBranch as ReturnType<typeof vi.fn>).mockResolvedValue("main");
    (mockTransport.checkoutBranch as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
    (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mockResolvedValue(
      {
        ...createMockThread({ id: "thread-created", workspace_id: "ws-1", branch: "feature/base" }),
        runtimeSnapshot: {
          threadId: "thread-created",
          turnExecutionId: "exec-test",
          phase: "running",
        },
      },
    );
  });

  it("shows the workspace and branch in the new-thread target rail", () => {
    seedComposerState("direct");
    render(<Composer isNewThread workspaceId="ws-1" />);

    const rail = screen.getByTestId("new-thread-target-rail");
    expect(within(rail).getByTestId("workspace-target-trigger")).toHaveTextContent("Local");
    expect(within(rail).getByTestId("composer-branch-trigger")).toHaveTextContent("On feature/base");
  });

  it("applies a transcript deletion to the matching ComposerDraft and consumes the handoff", async () => {
    const workspace = seedComposerState("direct");
    const thread = createMockThread({
      id: "thread-comment",
      workspace_id: workspace.id,
      mode: "direct",
      provider: "claude",
    });
    useWorkspaceStore.setState({ threads: [thread], activeThreadId: thread.id });
    useComposerDraftStore.setState({
      drafts: {
        [thread.id]: {
          input: "",
          attachments: [],
          modelId: "model",
          reasoning: "low",
          selectedTextComments: [...transcriptComments],
        },
      },
    });
    const onSelectedTextCommentDeletionConsumed = vi.fn();

    const { rerender } = render(
      <Composer
        threadId={thread.id}
        workspaceId={workspace.id}
      />,
    );
    await screen.findByTestId("selected-text-comment-attachment");
    expect(screen.getByLabelText("Message Mcode")).toBeVisible();
    rerender(
      <Composer
        threadId={thread.id}
        workspaceId={workspace.id}
        selectedTextCommentDeletion={transcriptComments[0]}
        onSelectedTextCommentDeletionConsumed={onSelectedTextCommentDeletionConsumed}
      />,
    );

    await waitFor(() => expect(useComposerDraftStore.getState().drafts[thread.id]?.selectedTextComments).toEqual([
      expect.objectContaining({ id: transcriptComments[1]!.id, displayNumber: 1 }),
    ]));
    expect(onSelectedTextCommentDeletionConsumed).toHaveBeenCalledOnce();
  });

  it("shows a non-git project as local without checkout controls", () => {
    seedComposerState("worktree", false);
    render(<Composer isNewThread workspaceId="ws-1" />);

    const rail = screen.getByTestId("new-thread-target-rail");
    expect(within(rail).getByTestId("workspace-target-trigger")).toHaveTextContent("Local");
    expect(within(rail).queryByRole("button", { name: /Local/ })).not.toBeInTheDocument();
    expect(within(rail).queryByTestId("composer-branch-trigger")).not.toBeInTheDocument();
    expect(useWorkspaceStore.getState().newThreadMode).toBe("worktree");
  });

  it("uses workspace catalog scope while preparation is pending", async () => {
    seedPreparingComposerState();
    render(<Composer threadId="thread-placeholder" workspaceId="ws-1" />);

    await waitFor(() => {
      expect(lastFileAutocompleteOptions).toBeDefined();
      expect(lastSlashCommandOptions).toBeDefined();
    });

    expect(lastFileAutocompleteOptions).toEqual(expect.objectContaining({
      workspaceId: "ws-1",
      providerId: "codex",
      threadId: undefined,
      cwd: undefined,
    }));
    expect(lastSlashCommandOptions).toEqual(expect.objectContaining({
      providerId: "codex",
      workspaceId: "ws-1",
      threadId: undefined,
    }));
    expect(lastSlashCommandOptions).not.toHaveProperty("cwd");
  });

  it("keeps the selected worktree cwd for a normal new-thread composer", async () => {
    seedComposerState("existing-worktree");
    render(<Composer isNewThread workspaceId="ws-1" />);

    await waitFor(() => {
      expect(lastFileAutocompleteOptions).toBeDefined();
      expect(lastSlashCommandOptions).toBeDefined();
    });

    expect(lastFileAutocompleteOptions).toEqual(expect.objectContaining({
      workspaceId: "ws-1",
      threadId: undefined,
      cwd: "/repo/.worktrees/existing",
    }));
    expect(lastSlashCommandOptions).toEqual(expect.objectContaining({
      workspaceId: "ws-1",
      threadId: undefined,
    }));
  });

  it("switches catalog requests to the persisted thread and worktree after preparation resolves", async () => {
    seedPreparingComposerState();
    const { rerender } = render(<Composer threadId="thread-placeholder" workspaceId="ws-1" />);

    await waitFor(() => expect(lastFileAutocompleteOptions?.threadId).toBeUndefined());

    const persistedThread = createMockThread({
      id: "thread-persisted",
      workspace_id: "ws-1",
      mode: "worktree",
      provider: "codex",
      worktree_path: "/repo/.worktrees/persisted",
    });
    act(() => {
      useWorkspaceStore.setState({
        threads: [persistedThread],
        activeThreadId: persistedThread.id,
      });
    });
    rerender(<Composer threadId={persistedThread.id} workspaceId="ws-1" />);

    await waitFor(() => {
      expect(lastFileAutocompleteOptions).toMatchObject({
        workspaceId: "ws-1",
        threadId: persistedThread.id,
        cwd: persistedThread.worktree_path,
      });
      expect(lastSlashCommandOptions).toMatchObject({
        workspaceId: "ws-1",
        threadId: persistedThread.id,
      });
    });
  });

  it("confirms Direct branch checkout in an app dialog before sending", async () => {
    seedComposerState("direct");
    render(<Composer isNewThread workspaceId="ws-1" />);

    const user = await typeAndSend();

    expect(window.confirm).not.toHaveBeenCalled();
    expect(window.alert).not.toHaveBeenCalled();
    expect(await screen.findByRole("dialog", { name: "Switch branch?" })).toBeInTheDocument();
    expect(mockTransport.createAndSendMessage).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Switch and send" }));

    await waitFor(() => expect(mockTransport.checkoutBranch).toHaveBeenCalledWith("ws-1", "feature/base"));
    await waitFor(() => expect(mockTransport.createAndSendMessage).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Switch branch?" })).not.toBeInTheDocument());
  }, 15_000);

  it("canceling the Direct dialog keeps the draft and skips checkout and send", async () => {
    seedComposerState("direct");
    render(<Composer isNewThread workspaceId="ws-1" />);

    const user = await typeAndSend();
    await screen.findByRole("dialog", { name: "Switch branch?" });
    await user.click(screen.getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Switch branch?" })).not.toBeInTheDocument());
    expect(mockTransport.checkoutBranch).not.toHaveBeenCalled();
    expect(mockTransport.createAndSendMessage).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Message Mcode")).toHaveValue("Build this");
    expect(screen.getByLabelText("Send message")).toBeEnabled();
  });

  it("does not inspect or checkout the workspace branch for worktree modes", async () => {
    for (const mode of ["worktree", "existing-worktree"] as const) {
      vi.clearAllMocks();
      seedComposerState(mode);
      const { unmount } = render(<Composer isNewThread workspaceId="ws-1" />);
      const label = mode === "worktree" ? "New worktree" : "Existing worktree";
      await waitFor(() => expect(screen.getByTestId("workspace-target-trigger")).toHaveTextContent(label));

      await typeAndSend();

      await waitFor(() => expect(mockTransport.createAndSendMessage).toHaveBeenCalled());
      expect(mockTransport.getCurrentBranch).not.toHaveBeenCalled();
      expect(mockTransport.checkoutBranch).not.toHaveBeenCalled();
      expect(screen.queryByRole("dialog", { name: "Switch branch?" })).not.toBeInTheDocument();

      unmount();
    }
  });

  it("preserves PR branch selection when submitting a new worktree thread", async () => {
    seedComposerState("worktree");
    render(<Composer isNewThread workspaceId="ws-1" />);
    const user = userEvent.setup();

    await user.click(screen.getByTestId("composer-branch-trigger"));
    await user.click(await screen.findByRole("button", { name: "Select PR branch" }));
    expect(screen.getByTestId("composer-branch-trigger")).toHaveTextContent("From #42");

    await user.type(screen.getByLabelText("Message Mcode"), "Review this PR");
    await user.click(screen.getByLabelText("Send message"));

    await waitFor(() => expect(mockTransport.createAndSendMessage).toHaveBeenCalled());
    const createCommand = (
      mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>
    ).mock.calls.at(-1)?.[0];
    expect(createCommand).toMatchObject({
      mode: "worktree",
      branch: "contributor/pr-branch",
      pullRequest: { repository: "acme/app", number: 42 },
      worktreeBranchMode: "named",
    });
  });

  describe("picked pull request", () => {
    function seedPickedPullRequest(overrides: Partial<ReturnType<typeof useWorkspaceStore.getState>> = {}) {
      seedComposerState("worktree");
      useWorkspaceStore.setState({
        newThreadBranch: "contributor/pr-branch",
        newThreadBranchSource: "pr",
        newThreadPullRequestNumber: 42,
        newThreadPullRequestRepository: "acme/app",
        newThreadPullRequestRejected: false,
        ...overrides,
      });
    }

    function mockOriginRepository(webUrl: string | null) {
      (mockTransport.getRemoteUrl as ReturnType<typeof vi.fn>).mockResolvedValue({ webUrl, label: "app" });
    }

    const stalePill = (name: RegExp) => screen.findByRole("button", { name });
    const typeMessage = (text: string) => userEvent.setup().type(screen.getByLabelText("Message Mcode"), text);
    const lastCreateCommand = () =>
      (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0];

    it("shows a red pill for a draft saved with only a number and holds Send until it is picked again", async () => {
      mockOriginRepository("https://github.com/acme/app");
      seedPickedPullRequest({ newThreadPullRequestRepository: undefined });
      render(<Composer isNewThread workspaceId="ws-1" />);
      const user = userEvent.setup();
      await user.type(screen.getByLabelText("Message Mcode"), "Review this PR");

      const pill = await stalePill(/Pull request #42 was saved without its repository/);
      expect(pill).toHaveTextContent("#42");
      expect(screen.getByLabelText("Send message")).toBeDisabled();

      await user.click(pill);
      await user.click(await screen.findByRole("button", { name: "Select PR branch" }));

      expect(screen.getByTestId("composer-branch-trigger")).toHaveTextContent("From #42");
      expect(screen.queryByRole("button", { name: /Pick it again/ })).not.toBeInTheDocument();
      await user.click(screen.getByLabelText("Send message"));
      await waitFor(() => expect(mockTransport.createAndSendMessage).toHaveBeenCalled());
      expect(lastCreateCommand()).toMatchObject({ pullRequest: { repository: "acme/app", number: 42 } });
    });

    it("shows the red pill when the project's repository is not the pick's, whatever the letter case", async () => {
      mockOriginRepository("https://github.com/acme/other");
      seedPickedPullRequest();
      const { unmount } = render(<Composer isNewThread workspaceId="ws-1" />);
      await typeMessage("Review this PR");

      await stalePill(/Pull request #42 is in another repository/);
      expect(screen.getByLabelText("Send message")).toBeDisabled();
      unmount();

      mockOriginRepository("https://github.com/ACME/App");
      render(<Composer isNewThread workspaceId="ws-1" />);
      await typeMessage("Review this PR");

      expect(await screen.findByTestId("composer-branch-trigger")).toHaveTextContent("From #42");
      expect(screen.queryByRole("button", { name: /Pick it again/ })).not.toBeInTheDocument();
      await waitFor(() => expect(screen.getByLabelText("Send message")).toBeEnabled());
    });

    it("removes the pick in one click, keeps the prompt, and sends from a new branch with no link", async () => {
      mockOriginRepository("https://github.com/acme/app");
      seedPickedPullRequest();
      (mockTransport.listRefs as ReturnType<typeof vi.fn>).mockResolvedValue(
        refsPage([gitRef("main", { isDefault: true })]),
      );
      render(<Composer isNewThread workspaceId="ws-1" />);
      const user = userEvent.setup();
      await user.type(screen.getByLabelText("Message Mcode"), "Keep this prompt");
      expect(screen.getByTestId("composer-branch-trigger")).toHaveTextContent("From #42");

      await user.click(screen.getByRole("button", { name: "Remove pull request #42" }));

      expect(await screen.findByText("From main")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Select PR branch" })).not.toBeInTheDocument();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /Remove pull request/ })).not.toBeInTheDocument();
      await waitFor(() => expect(screen.getByLabelText("Send message")).toBeEnabled());
      await user.click(screen.getByLabelText("Send message"));
      await waitFor(() => expect(mockTransport.createAndSendMessage).toHaveBeenCalled());
      expect(lastCreateCommand()).toMatchObject({ content: "Keep this prompt", branch: "main" });
      expect(lastCreateCommand().pullRequest).toBeUndefined();
    });

    it("shows the red pill with the draft intact when the server refuses the pick at Send", async () => {
      mockOriginRepository(null);
      seedPickedPullRequest();
      (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mockRejectedValue(
        new RpcError("Pull request #42 is not in acme/app", "pull_request_repository_mismatch"),
      );
      render(<Composer isNewThread workspaceId="ws-1" />);
      const user = userEvent.setup();
      await user.type(screen.getByLabelText("Message Mcode"), "Review this PR");
      await user.click(screen.getByLabelText("Send message"));

      await stalePill(/Pull request #42 is in another repository/);
      expect(screen.getByLabelText("Send message")).toBeDisabled();
      const [draft] = Object.values(useThreadDraftStore.getState().drafts);
      expect(draft?.draft.input).toBe("Review this PR");
      expect(draft?.target).toMatchObject({ pullRequestNumber: 42, pullRequestRepository: "acme/app", pullRequestRejected: true });
      expect(useWorkspaceStore.getState().threads).toEqual([]);
    });
  });

  it("sends the checked-out branch when no branch was picked", async () => {
    seedComposerState("worktree");
    useWorkspaceStore.setState({ newThreadBranch: "" });
    (mockTransport.listRefs as ReturnType<typeof vi.fn>).mockResolvedValue(
      refsPage([gitRef("main", { isDefault: true }), gitRef("develop", { isCurrent: true })]),
    );
    render(<Composer isNewThread workspaceId="ws-1" />);

    expect(await screen.findByText("From develop")).toBeInTheDocument();
    await typeAndSend();

    await waitFor(() => expect(mockTransport.createAndSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "worktree", branch: "develop" }),
    ));
  });

  it("holds Send until the default branch is known", async () => {
    seedComposerState("worktree");
    useWorkspaceStore.setState({ newThreadBranch: "" });
    let resolveRefs!: (value: unknown) => void;
    (mockTransport.listRefs as ReturnType<typeof vi.fn>).mockReturnValue(
      new Promise((resolve) => { resolveRefs = resolve; }),
    );
    render(<Composer isNewThread workspaceId="ws-1" />);
    const user = userEvent.setup();

    await user.type(screen.getByLabelText("Message Mcode"), "Build this");
    expect(screen.getByTestId("composer-branch-trigger")).toHaveTextContent("Loading branches");
    expect(screen.getByLabelText("Send message")).toBeDisabled();

    await act(async () => {
      resolveRefs(refsPage([gitRef("main", { isDefault: true })]));
    });

    await waitFor(() => expect(screen.getByLabelText("Send message")).toBeEnabled());
    expect(screen.getByTestId("composer-branch-trigger")).toHaveTextContent("From main");
    expect(mockTransport.createAndSendMessage).not.toHaveBeenCalled();
  });

  it("holds Send for Existing worktree until a worktree is chosen", async () => {
    seedComposerState("existing-worktree");
    useWorkspaceStore.setState({ selectedWorktree: null });
    render(<Composer isNewThread workspaceId="ws-1" />);
    const user = userEvent.setup();

    await user.type(screen.getByLabelText("Message Mcode"), "Build this");
    expect(screen.getByLabelText("Send message")).toBeDisabled();

    act(() => {
      useWorkspaceStore.setState({
        selectedWorktree: { name: "existing", path: "/repo/.worktrees/existing", branch: "feature/base" },
      });
    });
    await waitFor(() => expect(screen.getByLabelText("Send message")).toBeEnabled());
  });

  it("keeps Send disabled when the project names no branch to start from", async () => {
    seedComposerState("worktree");
    useWorkspaceStore.setState({ newThreadBranch: "" });
    render(<Composer isNewThread workspaceId="ws-1" />);
    const user = userEvent.setup();

    await user.type(screen.getByLabelText("Message Mcode"), "Build this");

    await waitFor(() => expect(screen.getByTestId("composer-branch-trigger")).toHaveTextContent("Choose branch"));
    expect(screen.getByLabelText("Send message")).toBeDisabled();
  });

  it("keeps a picked branch when the checked-out branch changes", async () => {
    seedComposerState("worktree");
    useWorkspaceStore.setState({ newThreadBranch: "" });
    (mockTransport.listRefs as ReturnType<typeof vi.fn>).mockResolvedValue(
      refsPage([gitRef("main", { isCurrent: true, isDefault: true })]),
    );
    render(<Composer isNewThread workspaceId="ws-1" />);
    const user = userEvent.setup();
    expect(await screen.findByText("From main")).toBeInTheDocument();

    await user.click(screen.getByTestId("composer-branch-trigger"));
    await user.click(await screen.findByRole("button", { name: "Select release/2" }));
    (mockTransport.listRefs as ReturnType<typeof vi.fn>).mockResolvedValue(
      refsPage([gitRef("main", { isDefault: true }), gitRef("hotfix", { isCurrent: true })]),
    );
    await act(async () => {
      invalidateBranchTargets("ws-1");
    });

    expect(screen.getByTestId("composer-branch-trigger")).toHaveTextContent("From release/2");
    await typeAndSend();
    await waitFor(() => expect(mockTransport.createAndSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "worktree", branch: "release/2" }),
    ));
  });

  it("moves an unpicked branch when the checked-out branch changes", async () => {
    seedComposerState("direct");
    useWorkspaceStore.setState({ newThreadBranch: "" });
    (mockTransport.listRefs as ReturnType<typeof vi.fn>).mockResolvedValue(
      refsPage([gitRef("main", { isCurrent: true, isDefault: true })]),
    );
    render(<Composer isNewThread workspaceId="ws-1" />);
    expect(await screen.findByText("On main")).toBeInTheDocument();

    (mockTransport.listRefs as ReturnType<typeof vi.fn>).mockResolvedValue(
      refsPage([gitRef("main", { isDefault: true }), gitRef("hotfix", { isCurrent: true })]),
    );
    await act(async () => {
      invalidateBranchTargets("ws-1");
    });

    expect(await screen.findByText("On hotfix")).toBeInTheDocument();
    expect(useWorkspaceStore.getState().newThreadBranch).toBe("");
  });

  it("forks onto the parent thread's branch", async () => {
    const workspace = seedComposerState("direct");
    const parent = createMockThread({ id: "thread-parent", workspace_id: workspace.id, mode: "direct", branch: "feature/parent" });
    useWorkspaceStore.setState({ threads: [parent], activeThreadId: parent.id });
    render(<Composer threadId={parent.id} workspaceId="ws-1" branchFromMessageId="message-1" />);

    expect(await screen.findByTestId("composer-branch-trigger")).toHaveTextContent("On feature/parent");
  });

  it("quotes the forked agent reply in the fork bar without filling the message", async () => {
    const workspace = seedComposerState("direct");
    const parent = createMockThread({ id: "thread-parent", workspace_id: workspace.id, mode: "direct" });
    useWorkspaceStore.setState({ threads: [parent], activeThreadId: parent.id });
    const view = render(<Composer threadId={parent.id} workspaceId="ws-1" />);
    await screen.findByLabelText("Message Mcode");
    view.rerender(<Composer threadId={parent.id} workspaceId="ws-1" branchFromMessageId="message-1" branchFromMessageContent="Fork point ready." />);

    expect(await screen.findByText("Fork point ready.")).toBeInTheDocument();
    expect(screen.getByLabelText("Send message")).toBeDisabled();
  });

  it("forks a branchless parent onto the branch its checkout has out", async () => {
    const workspace = seedComposerState("direct");
    const parent = createMockThread({ id: "thread-parent", workspace_id: workspace.id, mode: "direct", branch: "", base_branch: null });
    useWorkspaceStore.setState({ threads: [parent], activeThreadId: parent.id });
    (mockTransport.listRefs as ReturnType<typeof vi.fn>).mockResolvedValue(
      refsPage([gitRef("main", { isDefault: true }), gitRef("trunk", { isCurrent: true })]),
    );
    render(<Composer threadId={parent.id} workspaceId="ws-1" branchFromMessageId="message-1" />);

    expect(await screen.findByText("On trunk")).toBeInTheDocument();
    expect(mockTransport.listRefs).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "ws-1", threadId: "thread-parent", purpose: "new-thread" }),
    );
  });

  it("reports the created thread to an embedding new-thread workflow", async () => {
    seedComposerState("worktree");
    const onThreadCreated = vi.fn();
    render(
      <Composer
        isNewThread
        workspaceId="ws-1"
        onThreadCreated={onThreadCreated}
      />,
    );

    await typeAndSend();

    await waitFor(() =>
      expect(onThreadCreated).toHaveBeenCalledWith(
        expect.objectContaining({ id: "thread-created" }),
      ),
    );
  });

  it("reports the optimistic startup row before the durable thread resolves", async () => {
    seedComposerState("worktree");
    (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mockImplementation(
      () => new Promise(() => undefined),
    );
    const onThreadPreparing = vi.fn();
    render(
      <Composer
        isNewThread
        workspaceId="ws-1"
        onThreadPreparing={onThreadPreparing}
      />,
    );

    await typeAndSend();

    await waitFor(() => expect(onThreadPreparing).toHaveBeenCalledWith(
      expect.objectContaining({
        workspace_id: "ws-1",
        clientPreparing: true,
      }),
    ));
    const preparingThread = onThreadPreparing.mock.calls[0]?.[0];
    expect(
      useWorkspaceStore.getState().pendingStartupByThreadId[preparingThread.id]?.startupId,
    ).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("does not restore a Draft row while a lost response is replayed", async () => {
    seedComposerState("worktree");
    useThreadDraftStore.setState({ drafts: {} });
    let resolveReply!: (value: unknown) => void;
    (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mockReturnValueOnce(
      new Promise((resolve) => { resolveReply = resolve; }),
    );
    const onThreadPreparing = vi.fn();
    const onThreadCreated = vi.fn();
    const onThreadCreationFailed = vi.fn();
    render(<Composer isNewThread workspaceId="ws-1" onThreadPreparing={onThreadPreparing}
      onThreadCreated={onThreadCreated} onThreadCreationFailed={onThreadCreationFailed} />);

    await typeAndSend();
    await waitFor(() => expect(onThreadPreparing).toHaveBeenCalledOnce());
    const placeholderId = onThreadPreparing.mock.calls[0]?.[0].id;
    expect(useComposerDraftStore.getState().getDraft(placeholderId)?.input).toBe("Build this");
    expect(onThreadCreationFailed).not.toHaveBeenCalled();
    expect(Object.keys(useThreadDraftStore.getState().drafts)).toHaveLength(0);

    const durable = createMockThread({ id: "thread-replayed", workspace_id: "ws-1" });
    await act(async () => {
      resolveReply({ ...durable, runtimeSnapshot: { threadId: durable.id, turnExecutionId: "exec-replayed", phase: "running" } });
    });
    await waitFor(() => expect(onThreadCreated).toHaveBeenCalledWith(expect.objectContaining({ id: durable.id })));
    expect(useWorkspaceStore.getState().threads.map((thread) => thread.id)).toEqual([durable.id]);
    expect(useComposerDraftStore.getState().getDraft(placeholderId)).toBeUndefined();
    expect(Object.keys(useThreadDraftStore.getState().drafts)).toHaveLength(0);
    expect(onThreadCreationFailed).not.toHaveBeenCalled();
  });

  it("reports a failed new-thread request after exposing its optimistic startup row", async () => {
    seedComposerState("worktree");
    (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error("thread creation failed"),
    );
    const onThreadPreparing = vi.fn();
    const onThreadCreationFailed = vi.fn();
    render(
      <Composer
        isNewThread
        workspaceId="ws-1"
        onThreadPreparing={onThreadPreparing}
        onThreadCreationFailed={onThreadCreationFailed}
      />,
    );

    await typeAndSend();

    await waitFor(() => expect(onThreadPreparing).toHaveBeenCalledOnce());
    expect(onThreadCreationFailed).toHaveBeenCalledOnce();
  });

  it("keeps a failed saved-Draft submission with its preparing task", async () => {
    seedComposerState("worktree");
    useThreadDraftStore.setState({ drafts: {} });
    const draftId = useThreadDraftStore.getState().saveDraft({
      workspaceId: "ws-1",
      draft: {
        input: "Build from saved draft",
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
        branch: "feature/base",
        branchSource: "branch",
        branchRemote: null,
        startFromOrigin: false,
        selectedWorktree: null,
      },
    });
    expect(draftId).not.toBeNull();
    useWorkspaceStore.setState({ activeDraftId: draftId });
    let rejectCreate!: (error: Error) => void;
    (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mockReturnValueOnce(
      new Promise((_resolve, reject) => { rejectCreate = reject; }),
    );
    const onThreadPreparing = vi.fn();
    const onThreadCreationFailed = vi.fn();
    render(<Composer isNewThread workspaceId="ws-1" draftId={draftId}
      onThreadPreparing={onThreadPreparing} onThreadCreationFailed={onThreadCreationFailed} />);

    await waitFor(() => expect(lastComposerText).toBe("Build from saved draft"));
    await userEvent.setup().click(screen.getByLabelText("Send message"));
    await waitFor(() => expect(onThreadPreparing).toHaveBeenCalledOnce());
    const placeholderId = onThreadPreparing.mock.calls[0]?.[0].id;
    expect(useThreadDraftStore.getState().drafts[draftId!]).toBeUndefined();
    await act(async () => { rejectCreate(new Error("thread creation failed")); });

    await waitFor(() => expect(onThreadCreationFailed).toHaveBeenCalledOnce());
    expect(Object.keys(useThreadDraftStore.getState().drafts)).toHaveLength(0);
    expect(useComposerDraftStore.getState().getDraft(placeholderId)?.input).toBe("Build from saved draft");
    expect(useWorkspaceStore.getState().threads).toEqual([
      expect.objectContaining({ id: placeholderId, clientError: "Error: thread creation failed" }),
    ]);
  });

  it("clears annotations and comments after a successful feedback send", async () => {
    const workspace = createMockWorkspace({ id: "ws-1", is_git_repo: true });
    const thread = createMockThread({ id: "thread-1", workspace_id: "ws-1" });
    useWorkspaceStore.setState({
      workspaces: [workspace],
      activeWorkspaceId: workspace.id,
      threads: [thread],
      activeThreadId: thread.id,
      newThreadMode: "direct",
      newThreadBranch: "main",
      selectedWorktree: null,
    });
    usePreviewDesignModeStore.getState().setActive(thread.id, true);
    seedBrowserNotes(thread.id);
    useComposerDraftStore.getState().updateNextMessage(thread.id, (draft) => ({
      ...draft,
      diffComments: [makeDraftDiffComment()],
    }));
    (mockTransport.sendMessage as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);

    render(<Composer threadId={thread.id} workspaceId="ws-1" />);

    expect(screen.getByTestId("browser-notes-tile")).toHaveTextContent(
      "Product preview · 1 note",
    );
    expect(screen.getByTestId("diff-comment-chip")).toHaveTextContent("1 comment");
    await userEvent.click(screen.getByLabelText("Send message"));

    await waitFor(() => expect(mockTransport.sendMessage).toHaveBeenCalled());
    const sendCommand = (mockTransport.sendMessage as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0];
    expect(sendCommand?.previewAnnotations).toMatchObject({
      schemaVersion: 2,
      annotations: [
        { id: "550e8400-e29b-41d4-a716-446655440001" },
        {
          kind: "diff",
          id: "550e8400-e29b-41d4-a716-446655440002",
          filePath: "apps/web/src/features/conversation/composer/Composer.tsx",
          line: 946,
          note: "Keep this review target attached to the next prompt.",
        },
      ],
    });
    expect(usePreviewAnnotationStore.getState().byThread[thread.id] ?? []).toEqual([]);
    await waitFor(() => expect(useComposerDraftStore.getState().drafts[thread.id]).toBeUndefined());
    expect(usePreviewDesignModeStore.getState().isActive(thread.id)).toBe(false);
  });

  it("hides submitted comments while dispatch is pending and keeps them in the draft", async () => {
    const workspace = createMockWorkspace({ id: "ws-1", is_git_repo: true });
    const thread = createMockThread({ id: "thread-1", workspace_id: "ws-1" });
    useWorkspaceStore.setState({
      workspaces: [workspace],
      activeWorkspaceId: workspace.id,
      threads: [thread],
      activeThreadId: thread.id,
      newThreadMode: "direct",
      newThreadBranch: "main",
      selectedWorktree: null,
    });
    usePreviewDesignModeStore.getState().setActive(thread.id, true);
    seedBrowserNotes(thread.id);
    useComposerDraftStore.getState().updateNextMessage(thread.id, (draft) => ({
      ...draft,
      diffComments: [makeDraftDiffComment()],
    }));
    (mockTransport.sendMessage as ReturnType<typeof vi.fn>).mockReturnValue(
      new Promise<void>(() => {}),
    );

    render(<Composer threadId={thread.id} workspaceId="ws-1" />);

    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Message Mcode"), "Fix the preview");
    await user.click(screen.getByLabelText("Send message"));
    await waitFor(() => expect(mockTransport.sendMessage).toHaveBeenCalled());

    expect(lastComposerText).toBe("");
    expect(screen.queryByTestId("browser-notes-tile")).not.toBeInTheDocument();
    expect(usePreviewAnnotationStore.getState().byThread[thread.id] ?? []).toEqual([]);
    expect(screen.queryByTestId("diff-comment-chip")).not.toBeInTheDocument();
    const sendCommand = (mockTransport.sendMessage as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0];
    act(() => {
      useComposerDraftStore.getState().updateNextMessage(thread.id, (draft) => ({
        ...draft,
        diffComments: [{ ...makeDraftDiffComment(), revision: 2, note: "Edited while sending" }],
      }));
    });
    expect(sendCommand?.previewAnnotations?.annotations.at(-1)).toMatchObject({
      note: "Keep this review target attached to the next prompt.",
    });
    expect(screen.getByTestId("diff-comment-chip")).toHaveTextContent("1 comment");
    act(() => {
      useComposerDraftStore.getState().updateNextMessage(thread.id, (draft) => ({
        ...draft,
        diffComments: [makeDraftDiffComment()],
      }));
    });
    const pendingDraft = useComposerDraftStore.getState().drafts[thread.id];
    expect(pendingDraft?.diffComments).toEqual([makeDraftDiffComment()]);
    expect(pendingDraft?.submissions).toEqual([{
      messageId: sendCommand?.messageId,
      elements: [
        { field: "diffComments", id: makeDraftDiffComment().id, revision: 1 },
        { field: "browserNotePages", id: makeAnnotation().id, revision: 1 },
      ],
      stagingIds: [SNAPSHOT_STAGING_ID],
    }]);
    expect(usePreviewDesignModeStore.getState().isActive(thread.id)).toBe(false);
  });

  it("says a draft was not saved while storage is full and keeps the composer working", async () => {
    const workspace = createMockWorkspace({ id: "ws-1", is_git_repo: true });
    const thread = createMockThread({ id: "thread-quota", workspace_id: "ws-1" });
    useWorkspaceStore.setState({
      workspaces: [workspace],
      activeWorkspaceId: workspace.id,
      threads: [thread],
      activeThreadId: thread.id,
      newThreadMode: "direct",
      newThreadBranch: "main",
      selectedWorktree: null,
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const setItem = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    render(<Composer threadId={thread.id} workspaceId="ws-1" />);

    act(() => {
      useComposerDraftStore.getState().updateNextMessage(thread.id, (draft) => ({
        ...draft,
        diffComments: [makeDraftDiffComment()],
      }));
    });

    expect(await screen.findByText("Draft not saved · Storage is full")).toBeInTheDocument();
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Message Mcode"), "Still typing");
    expect(lastComposerText).toBe("Still typing");

    setItem.mockRestore();
    act(() => {
      useComposerDraftStore.getState().updateNextMessage(thread.id, (draft) => ({ ...draft, diffComments: [] }));
    });

    await waitFor(() => expect(screen.queryByText("Draft not saved · Storage is full")).not.toBeInTheDocument());
  });

  it("restores the draft when existing-thread transport fails", async () => {
    const workspace = createMockWorkspace({ id: "ws-1", is_git_repo: true });
    const thread = createMockThread({ id: "thread-restore-draft", workspace_id: "ws-1" });
    useWorkspaceStore.setState({
      workspaces: [workspace],
      activeWorkspaceId: workspace.id,
      threads: [thread],
      activeThreadId: thread.id,
      newThreadMode: "direct",
      newThreadBranch: "main",
      selectedWorktree: null,
    });
    (mockTransport.sendMessage as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error("transport unavailable"),
    );

    render(<Composer threadId={thread.id} workspaceId="ws-1" />);

    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Message Mcode"), "Retry this message");
    await user.click(screen.getByLabelText("Send message"));

    await waitFor(() => expect(useToastStore.getState().toasts).toEqual([
      expect.objectContaining({
        kind: "failed",
        title: "Could not send message",
        meta: "transport unavailable",
      }),
    ]));
    expect(lastComposerText).toBe("Retry this message");
  });

  it("sends workspace-scoped annotations from a new thread composer", async () => {
    seedComposerState("direct");
    useWorkspaceStore.setState({
      newThreadBranch: "main",
    });
    usePreviewDesignModeStore.getState().setActive("ws-1", true);
    seedBrowserNotes("ws-1");
    useComposerDraftStore.getState().updateNextMessage("ws-1", (draft) => ({
      ...draft,
      diffComments: [makeDraftDiffComment()],
    }));

    render(<Composer isNewThread workspaceId="ws-1" />);

    expect(screen.getByTestId("browser-notes-tile")).toHaveTextContent(
      "Product preview · 1 note",
    );
    expect(screen.getByTestId("diff-comment-chip")).toHaveTextContent("1 comment");
    await userEvent.click(screen.getByLabelText("Send message"));

    await waitFor(() => expect(mockTransport.createAndSendMessage).toHaveBeenCalled());
    const createCommand = (
      mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>
    ).mock.calls.at(-1)?.[0];
    expect(createCommand?.previewAnnotations).toMatchObject({
      schemaVersion: 2,
      annotations: [
        {
          id: "550e8400-e29b-41d4-a716-446655440001",
          note: "Make the content flush with the page edge.",
        },
        { kind: "diff", id: "550e8400-e29b-41d4-a716-446655440002", displayNumber: 2 },
      ],
    });
    expect(usePreviewAnnotationStore.getState().byThread["ws-1"] ?? []).toEqual([]);
    await waitFor(() => expect(useComposerDraftStore.getState().drafts["ws-1"]).toBeUndefined());
    expect(usePreviewDesignModeStore.getState().isActive("ws-1")).toBe(false);
  });

  it("preserves annotations when swapping away from an edited queued message", async () => {
    const workspace = createMockWorkspace({ id: "ws-1", is_git_repo: true });
    const thread = createMockThread({ id: "thread-1", workspace_id: "ws-1" });
    useWorkspaceStore.setState({
      workspaces: [workspace],
      activeWorkspaceId: workspace.id,
      threads: [thread],
      activeThreadId: thread.id,
      newThreadMode: "direct",
      newThreadBranch: "main",
      selectedWorktree: null,
    });
    const previewAnnotations = makePreviewAnnotationBundle();
    useQueueStore.getState().enqueue(thread.id, {
      content: "Message A",
      displayContent: "Message A",
      mentions: undefined,
      previewAnnotations,
      attachments: [],
      model: "claude-sonnet-4-6",
      permissionMode: "full",
    });
    useQueueStore.getState().enqueue(thread.id, {
      content: "Message B",
      displayContent: "Message B",
      mentions: undefined,
      attachments: [],
      model: "claude-sonnet-4-6",
      permissionMode: "full",
    });

    render(<Composer threadId={thread.id} workspaceId="ws-1" />);

    await userEvent.click(screen.getByLabelText("Edit Message A"));
    await userEvent.type(screen.getByLabelText("Message Mcode"), "Message A edited");
    await userEvent.click(screen.getByLabelText("Edit Message B"));

    await waitFor(() => {
      const queue = useQueueStore.getState().queues[thread.id] ?? [];
      expect(queue[0]).toMatchObject({
        content: "Message A edited",
        previewAnnotations,
      });
    });
  });

  it("drops restored annotations when the chip is removed before saving a queued edit", async () => {
    const workspace = createMockWorkspace({ id: "ws-1", is_git_repo: true });
    const thread = createMockThread({ id: "thread-1", workspace_id: "ws-1" });
    useWorkspaceStore.setState({
      workspaces: [workspace],
      activeWorkspaceId: workspace.id,
      threads: [thread],
      activeThreadId: thread.id,
      newThreadMode: "direct",
      newThreadBranch: "main",
      selectedWorktree: null,
    });
    resetThreadStoreForTests({
      runningThreadIds: new Set([thread.id]),
      records: seedThreadRecord(thread.id),
    });
    useQueueStore.getState().enqueue(thread.id, {
      content: "Fix the preview",
      displayContent: "Fix the preview",
      mentions: undefined,
      previewAnnotations: makePreviewAnnotationBundle(),
      attachments: [],
      model: "claude-sonnet-4-6",
      permissionMode: "full",
    });

    render(<Composer threadId={thread.id} workspaceId="ws-1" />);

    const user = userEvent.setup();
    await user.click(screen.getByLabelText("Edit Fix the preview"));
    await user.click(screen.getByLabelText("Remove Product preview · 1 note"));
    await user.type(screen.getByLabelText("Message Mcode"), "Fix the preview without annotations");
    await user.click(screen.getByLabelText("Save changes"));

    await waitFor(() => {
      const queue = useQueueStore.getState().queues[thread.id] ?? [];
      expect(queue[0]).toMatchObject({
        content: "Fix the preview without annotations",
      });
      expect(queue[0]?.previewAnnotations).toBeUndefined();
    });
  });

  it("sends undefined annotations after a restored queued annotation chip is removed", async () => {
    const workspace = createMockWorkspace({ id: "ws-1", is_git_repo: true });
    const thread = createMockThread({ id: "thread-1", workspace_id: "ws-1" });
    useWorkspaceStore.setState({
      workspaces: [workspace],
      activeWorkspaceId: workspace.id,
      threads: [thread],
      activeThreadId: thread.id,
      newThreadMode: "direct",
      newThreadBranch: "main",
      selectedWorktree: null,
    });
    useQueueStore.getState().enqueue(thread.id, {
      content: "Fix the preview",
      displayContent: "Fix the preview",
      mentions: undefined,
      previewAnnotations: makePreviewAnnotationBundle(),
      attachments: [],
      model: "claude-sonnet-4-6",
      permissionMode: "full",
    });
    (mockTransport.sendMessage as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);

    render(<Composer threadId={thread.id} workspaceId="ws-1" />);

    const user = userEvent.setup();
    await user.click(screen.getByLabelText("Edit Fix the preview"));
    await user.click(screen.getByLabelText("Remove Product preview · 1 note"));
    await user.type(screen.getByLabelText("Message Mcode"), "Fix the preview without annotations");
    await user.click(screen.getByLabelText("Send message"));

    await waitFor(() => expect(mockTransport.sendMessage).toHaveBeenCalled());
    const sendCommand = (mockTransport.sendMessage as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0];
    expect(sendCommand?.previewAnnotations).toBeUndefined();
  });

  it("does not resurrect restored annotations when swapping after chip removal", async () => {
    const workspace = createMockWorkspace({ id: "ws-1", is_git_repo: true });
    const thread = createMockThread({ id: "thread-1", workspace_id: "ws-1" });
    useWorkspaceStore.setState({
      workspaces: [workspace],
      activeWorkspaceId: workspace.id,
      threads: [thread],
      activeThreadId: thread.id,
      newThreadMode: "direct",
      newThreadBranch: "main",
      selectedWorktree: null,
    });
    useQueueStore.getState().enqueue(thread.id, {
      content: "Message A",
      displayContent: "Message A",
      mentions: undefined,
      previewAnnotations: makePreviewAnnotationBundle(),
      attachments: [],
      model: "claude-sonnet-4-6",
      permissionMode: "full",
    });
    useQueueStore.getState().enqueue(thread.id, {
      content: "Message B",
      displayContent: "Message B",
      mentions: undefined,
      attachments: [],
      model: "claude-sonnet-4-6",
      permissionMode: "full",
    });

    render(<Composer threadId={thread.id} workspaceId="ws-1" />);

    const user = userEvent.setup();
    await user.click(screen.getByLabelText("Edit Message A"));
    await user.click(screen.getByLabelText("Remove Product preview · 1 note"));
    await user.type(screen.getByLabelText("Message Mcode"), "Message A edited");
    await user.click(screen.getByLabelText("Edit Message B"));

    await waitFor(() => {
      const queue = useQueueStore.getState().queues[thread.id] ?? [];
      expect(queue[0]).toMatchObject({
        content: "Message A edited",
      });
      expect(queue[0]?.previewAnnotations).toBeUndefined();
    });
  });

  it("removes an annotation-only queued edit after clearing the restored chip", async () => {
    const workspace = createMockWorkspace({ id: "ws-1", is_git_repo: true });
    const thread = createMockThread({ id: "thread-1", workspace_id: "ws-1" });
    useWorkspaceStore.setState({
      workspaces: [workspace],
      activeWorkspaceId: workspace.id,
      threads: [thread],
      activeThreadId: thread.id,
      newThreadMode: "direct",
      newThreadBranch: "main",
      selectedWorktree: null,
    });
    useQueueStore.getState().enqueue(thread.id, {
      content: "",
      displayContent: "",
      mentions: undefined,
      previewAnnotations: makePreviewAnnotationBundle(),
      attachments: [],
      model: "claude-sonnet-4-6",
      permissionMode: "full",
    });
    (mockTransport.sendMessage as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);

    render(<Composer threadId={thread.id} workspaceId="ws-1" />);

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /^Edit\s*$/ }));
    await user.click(screen.getByLabelText("Remove Product preview · 1 note"));
    await user.click(screen.getByLabelText("Send message"));

    await waitFor(() => {
      expect(useQueueStore.getState().queues[thread.id] ?? []).toEqual([]);
    });
    expect(mockTransport.sendMessage).not.toHaveBeenCalled();
  });

  it("restores queued annotations into composer edit state", async () => {
    const workspace = createMockWorkspace({ id: "ws-1", is_git_repo: true });
    const thread = createMockThread({ id: "thread-1", workspace_id: "ws-1" });
    useWorkspaceStore.setState({
      workspaces: [workspace],
      activeWorkspaceId: workspace.id,
      threads: [thread],
      activeThreadId: thread.id,
      newThreadMode: "direct",
      newThreadBranch: "main",
      selectedWorktree: null,
    });
    const previewAnnotations = makePreviewAnnotationBundle();
    useQueueStore.getState().enqueue(thread.id, {
      content: "Fix the preview",
      displayContent: "Fix the preview",
      mentions: undefined,
      previewAnnotations,
      attachments: [],
      model: "claude-sonnet-4-6",
      permissionMode: "full",
    });

    render(<Composer threadId={thread.id} workspaceId="ws-1" />);

    await userEvent.click(screen.getByLabelText("Edit Fix the preview"));

    expect(screen.getByTestId("browser-notes-tile")).toHaveTextContent(
      "Product preview · 1 note",
    );
    expect(usePreviewAnnotationStore.getState().byThread[thread.id]).toMatchObject([
      {
        id: "550e8400-e29b-41d4-a716-446655440001",
        note: "Make the content flush with the page edge.",
      },
    ]);
    expect(usePreviewDesignModeStore.getState().isActive(thread.id)).toBe(true);
  });

  it("keeps typing in the composer after Stop is clicked, so Enter queues the message", async () => {
    const workspace = createMockWorkspace({ id: "ws-1", is_git_repo: true });
    const thread = createMockThread({ id: "thread-1", workspace_id: workspace.id });
    useWorkspaceStore.setState({
      workspaces: [workspace],
      activeWorkspaceId: workspace.id,
      threads: [thread],
      activeThreadId: thread.id,
      newThreadMode: "direct",
      newThreadBranch: "main",
      selectedWorktree: null,
    });
    resetThreadStoreForTests({ currentThreadId: thread.id, runningThreadIds: new Set([thread.id]) });
    useThreadStore.setState({ records: seedThreadRecord(thread.id, { runtimePhase: "running", turnExecutionId: "exec-a" }) });
    vi.mocked(mockTransport.stopAgent).mockReturnValueOnce(new Promise(() => {}));
    render(<Composer threadId={thread.id} workspaceId={workspace.id} />);

    const user = userEvent.setup();
    // The run button is Stop only while the draft is empty, so the instruction is typed after the click.
    await user.click(screen.getByLabelText("Message Mcode"));
    await user.click(screen.getByLabelText("Stop agent"));
    await user.keyboard("Do this instead{Enter}");

    await waitFor(() => {
      expect(useQueueStore.getState().queues[thread.id]?.map((message) => message.content)).toEqual(["Do this instead"]);
    });
  });

  it("keeps rendered stop control through stale A terminal and B text", async () => {
    const workspace = createMockWorkspace({ id: "ws-1", is_git_repo: true });
    const thread = createMockThread({ id: "thread-1", workspace_id: workspace.id });
    useWorkspaceStore.setState({
      workspaces: [workspace],
      activeWorkspaceId: workspace.id,
      threads: [thread],
      activeThreadId: thread.id,
      newThreadMode: "direct",
      newThreadBranch: "main",
      selectedWorktree: null,
    });
    resetThreadStoreForTests({ currentThreadId: thread.id, runningThreadIds: new Set([thread.id]) });
    useThreadStore.setState({
      records: seedThreadRecord(thread.id, { runtimePhase: "running", turnExecutionId: "exec-b" }),
    });

    render(<Composer threadId={thread.id} workspaceId={workspace.id} />);
    expect(screen.getByLabelText("Stop agent")).toBeInTheDocument();

    const handleAgentEvent = useThreadStore.getState().handleAgentEvent;
    act(() => {
      handleAgentEvent({ type: "ended", threadId: thread.id, turnExecutionId: "exec-a" } as AgentEvent);
      handleAgentEvent({ type: "textDelta", threadId: thread.id, delta: "B text", turnExecutionId: "exec-b" } as AgentEvent);
    });
    expect(screen.getByLabelText("Stop agent")).toBeInTheDocument();

    act(() => {
      handleAgentEvent({
        type: "ended",
        threadId: thread.id,
        turnExecutionId: "exec-b",
        outcome: "completed",
      } as AgentEvent);
    });
    await waitFor(() => expect(screen.getByLabelText("Send message")).toBeInTheDocument());
  });

  it("persists a pathless image before sending its durable attachment metadata", async () => {
    const workspace = createMockWorkspace({ id: "ws-pathless", is_git_repo: true });
    const thread = createMockThread({ id: "thread-pathless", workspace_id: workspace.id });
    const selectedImage = new File(
      [new Uint8Array([137, 80, 78, 71])],
      "selected-image.png",
      { type: "image/png" },
    );
    const durableAttachment = {
      id: "attachment-persisted-image",
      name: "stored-image.png",
      mimeType: "image/png",
      sizeBytes: 4,
      sourcePath: "C:\\mcode-data\\attachments\\attachment-persisted-image.png",
    };
    let resolvePersistence: (value: typeof durableAttachment) => void = () => undefined;
    const persistence = new Promise<typeof durableAttachment>((resolve) => {
      resolvePersistence = resolve;
    });
    const persistedBytes: Uint8Array[] = [];
    const saveClipboardFile = vi.fn((bytes: Uint8Array) => {
      persistedBytes.push(bytes);
      return persistence;
    });
    URL.createObjectURL = vi.fn(() => "blob:stored-image-preview");
    URL.revokeObjectURL = vi.fn();
    window.desktopBridge = {
      getPathForFile: () => null,
      saveClipboardFile,
    } as unknown as typeof window.desktopBridge;
    useWorkspaceStore.setState({
      workspaces: [workspace],
      activeWorkspaceId: workspace.id,
      threads: [thread],
      activeThreadId: thread.id,
      newThreadMode: "direct",
      newThreadBranch: "main",
      selectedWorktree: null,
    });
    resetThreadStoreForTests({
      currentThreadId: thread.id,
      records: seedThreadRecord(thread.id),
    });

    const user = userEvent.setup();
    render(<Composer threadId={thread.id} workspaceId={workspace.id} />);
    await user.type(screen.getByLabelText("Message Mcode"), "Inspect this image");
    await user.upload(screen.getByTestId("composer-attachment-input"), selectedImage);

    await waitFor(() => expect(saveClipboardFile).toHaveBeenCalledTimes(1));
    expect(Array.from(persistedBytes[0]!)).toEqual([137, 80, 78, 71]);
    expect(saveClipboardFile).toHaveBeenCalledWith(
      expect.any(Uint8Array),
      "image/png",
      "selected-image.png",
    );

    resolvePersistence(durableAttachment);

    await waitFor(() => {
      expect(screen.getByRole("img", { name: "Preview image stored-image.png" })).toHaveAttribute(
        "src",
        "blob:stored-image-preview",
      );
    });
    await user.click(screen.getByLabelText("Send message"));
    await waitFor(() => expect(mockTransport.sendMessage).toHaveBeenCalledTimes(1));
    const sentCommand = (mockTransport.sendMessage as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(sentCommand.attachments).toEqual([durableAttachment]);
    expect(getTestThreadMessages(thread.id).at(-1)?.attachments).toEqual([
      {
        id: "attachment-persisted-image",
        name: "stored-image.png",
        mimeType: "image/png",
        sizeBytes: 4,
      },
    ]);
  });

  it("waits for pathless image persistence before sending", async () => {
    const workspace = createMockWorkspace({ id: "ws-pathless-wait", is_git_repo: true });
    const thread = createMockThread({ id: "thread-pathless-wait", workspace_id: workspace.id });
    const selectedImage = new File([new Uint8Array([4, 5, 6])], "wait-image.png", {
      type: "image/png",
    });
    const durableAttachment = {
      id: "attachment-wait-image",
      name: "stored-wait-image.png",
      mimeType: "image/png",
      sizeBytes: 3,
      sourcePath: "C:\\mcode-data\\attachments\\attachment-wait-image.png",
    };
    let resolvePersistence: (value: typeof durableAttachment) => void = () => undefined;
    const persistence = new Promise<typeof durableAttachment>((resolve) => {
      resolvePersistence = resolve;
    });
    const saveClipboardFile = vi.fn(() => persistence);
    URL.createObjectURL = vi.fn(() => "blob:wait-image-preview");
    URL.revokeObjectURL = vi.fn();
    window.desktopBridge = {
      getPathForFile: () => null,
      saveClipboardFile,
    } as unknown as typeof window.desktopBridge;
    useWorkspaceStore.setState({
      workspaces: [workspace],
      activeWorkspaceId: workspace.id,
      threads: [thread],
      activeThreadId: thread.id,
      newThreadMode: "direct",
      newThreadBranch: "main",
      selectedWorktree: null,
    });
    resetThreadStoreForTests({
      currentThreadId: thread.id,
      records: seedThreadRecord(thread.id),
    });

    const user = userEvent.setup();
    render(<Composer threadId={thread.id} workspaceId={workspace.id} />);
    await user.type(screen.getByLabelText("Message Mcode"), "Wait for the image");
    await user.upload(screen.getByTestId("composer-attachment-input"), selectedImage);
    await waitFor(() => expect(saveClipboardFile).toHaveBeenCalledTimes(1));

    await user.click(screen.getByLabelText("Send message"));
    expect(mockTransport.sendMessage).not.toHaveBeenCalled();

    resolvePersistence(durableAttachment);

    await waitFor(() => expect(mockTransport.sendMessage).toHaveBeenCalledTimes(1));
    const sentCommand = (mockTransport.sendMessage as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(sentCommand.attachments).toEqual([durableAttachment]);
  });

  it("does not send a pathless image when attachment persistence fails", async () => {
    const workspace = createMockWorkspace({ id: "ws-pathless-failure", is_git_repo: true });
    const thread = createMockThread({ id: "thread-pathless-failure", workspace_id: workspace.id });
    const selectedImage = new File([new Uint8Array([1, 2, 3])], "retry-image.png", {
      type: "image/png",
    });
    let rejectPersistence: (reason: Error) => void = () => undefined;
    const persistence = new Promise<never>((_resolve, reject) => {
      rejectPersistence = reject;
    });
    const saveClipboardFile = vi.fn(() => persistence);
    URL.createObjectURL = vi.fn(() => "blob:retry-image-preview");
    URL.revokeObjectURL = vi.fn();
    window.desktopBridge = {
      getPathForFile: () => null,
      saveClipboardFile,
    } as unknown as typeof window.desktopBridge;
    useWorkspaceStore.setState({
      workspaces: [workspace],
      activeWorkspaceId: workspace.id,
      threads: [thread],
      activeThreadId: thread.id,
      newThreadMode: "direct",
      newThreadBranch: "main",
      selectedWorktree: null,
    });
    resetThreadStoreForTests({
      currentThreadId: thread.id,
      records: seedThreadRecord(thread.id),
    });

    const user = userEvent.setup();
    render(<Composer threadId={thread.id} workspaceId={workspace.id} />);
    await user.type(screen.getByLabelText("Message Mcode"), "Do not send without the image");
    await user.upload(screen.getByTestId("composer-attachment-input"), selectedImage);
    await waitFor(() => expect(saveClipboardFile).toHaveBeenCalledTimes(1));

    await user.click(screen.getByLabelText("Send message"));
    rejectPersistence(new Error("disk unavailable"));

    await waitFor(() => {
      expect(useToastStore.getState().toasts).toEqual([
        expect.objectContaining({
          kind: "failed",
          title: "Could not attach file",
          meta: "The file was not saved. Try again.",
        }),
      ]);
    });
    expect(mockTransport.sendMessage).not.toHaveBeenCalled();
    expect(getTestThreadMessages(thread.id)).toEqual([]);
    expect(screen.queryByTestId("attachment-preview")).not.toBeInTheDocument();
  });

  it("reserves capacity for delayed pathless image persistence", async () => {
    const workspace = createMockWorkspace({ id: "ws-pathless-capacity", is_git_repo: true });
    const thread = createMockThread({ id: "thread-pathless-capacity", workspace_id: workspace.id });
    const selectedImages = Array.from(
      { length: 12 },
      (_, index) =>
        new File([new Uint8Array([index])], `capacity-${String(index + 1).padStart(2, "0")}.png`, {
          type: "image/png",
        }),
    );
    const resolvePersistenceByName = new Map<
      string,
      (value: {
        id: string;
        name: string;
        mimeType: string;
        sizeBytes: number;
        sourcePath: string;
      }) => void
    >();
    const saveClipboardFile = vi.fn(
      (_bytes: Uint8Array, _mimeType: string, name: string) =>
        new Promise<{
          id: string;
          name: string;
          mimeType: string;
          sizeBytes: number;
          sourcePath: string;
        }>((resolve) => {
          resolvePersistenceByName.set(name, resolve);
        }),
    );
    URL.createObjectURL = vi.fn((file: File) => `blob:${file.name}`);
    URL.revokeObjectURL = vi.fn();
    window.desktopBridge = {
      getPathForFile: () => null,
      saveClipboardFile,
    } as unknown as typeof window.desktopBridge;
    useWorkspaceStore.setState({
      workspaces: [workspace],
      activeWorkspaceId: workspace.id,
      threads: [thread],
      activeThreadId: thread.id,
      newThreadMode: "direct",
      newThreadBranch: "main",
      selectedWorktree: null,
    });
    resetThreadStoreForTests({
      currentThreadId: thread.id,
      records: seedThreadRecord(thread.id),
    });

    const user = userEvent.setup();
    render(<Composer threadId={thread.id} workspaceId={workspace.id} />);
    const attachmentInput = screen.getByTestId("composer-attachment-input");
    for (const image of selectedImages.slice(0, 6)) {
      await user.upload(attachmentInput, image);
    }
    await waitFor(() => expect(saveClipboardFile).toHaveBeenCalledTimes(6));
    for (const image of selectedImages.slice(6)) {
      await user.upload(attachmentInput, image);
    }

    await waitFor(() => expect(saveClipboardFile).toHaveBeenCalledTimes(10));
    expect(saveClipboardFile).toHaveBeenCalledWith(
      expect.any(Uint8Array),
      "image/png",
      "capacity-10.png",
    );
    expect(saveClipboardFile).not.toHaveBeenCalledWith(
      expect.any(Uint8Array),
      "image/png",
      "capacity-11.png",
    );
    expect(saveClipboardFile).not.toHaveBeenCalledWith(
      expect.any(Uint8Array),
      "image/png",
      "capacity-12.png",
    );

    for (let index = 1; index <= 10; index++) {
      const name = `capacity-${String(index).padStart(2, "0")}.png`;
      resolvePersistenceByName.get(name)!({
        id: `attachment-${index}`,
        name,
        mimeType: "image/png",
        sizeBytes: 1,
        sourcePath: `C:\\mcode-data\\attachments\\${name}`,
      });
    }

    await waitFor(() => {
      expect(screen.getByTestId("attachment-preview")).toHaveTextContent("capacity-10.png");
    });
    expect(screen.getByTestId("attachment-preview")).not.toHaveTextContent("capacity-11.png");
    expect(screen.getByTestId("attachment-preview")).not.toHaveTextContent("capacity-12.png");
  });

  it("discards delayed pathless persistence after replacing or cancelling a queued edit", async () => {
    const workspace = createMockWorkspace({ id: "ws-pathless-edit", is_git_repo: true });
    const thread = createMockThread({ id: "thread-pathless-edit", workspace_id: workspace.id });
    const firstImage = new File([new Uint8Array([10])], "first-delayed.png", {
      type: "image/png",
    });
    const secondImage = new File([new Uint8Array([11])], "second-delayed.png", {
      type: "image/png",
    });
    let resolveFirstPersistence: (value: {
      id: string;
      name: string;
      mimeType: string;
      sizeBytes: number;
      sourcePath: string;
    }) => void = () => undefined;
    let resolveSecondPersistence: (value: {
      id: string;
      name: string;
      mimeType: string;
      sizeBytes: number;
      sourcePath: string;
    }) => void = () => undefined;
    const firstPersistence = new Promise<{
      id: string;
      name: string;
      mimeType: string;
      sizeBytes: number;
      sourcePath: string;
    }>((resolve) => {
      resolveFirstPersistence = resolve;
    });
    const secondPersistence = new Promise<{
      id: string;
      name: string;
      mimeType: string;
      sizeBytes: number;
      sourcePath: string;
    }>((resolve) => {
      resolveSecondPersistence = resolve;
    });
    const saveClipboardFile = vi.fn((_bytes: Uint8Array, _mimeType: string, name: string) =>
      name === "first-delayed.png" ? firstPersistence : secondPersistence,
    );
    URL.createObjectURL = vi.fn((file: File) => `blob:${file.name}`);
    URL.revokeObjectURL = vi.fn();
    window.desktopBridge = {
      getPathForFile: () => null,
      saveClipboardFile,
    } as unknown as typeof window.desktopBridge;
    useWorkspaceStore.setState({
      workspaces: [workspace],
      activeWorkspaceId: workspace.id,
      threads: [thread],
      activeThreadId: thread.id,
      newThreadMode: "direct",
      newThreadBranch: "main",
      selectedWorktree: null,
    });
    resetThreadStoreForTests({
      currentThreadId: thread.id,
      records: seedThreadRecord(thread.id),
    });
    useQueueStore.getState().enqueue(thread.id, {
      content: "Message A",
      displayContent: "Message A",
      mentions: undefined,
      attachments: [],
      model: "claude-sonnet-4-6",
      permissionMode: "full",
    });
    useQueueStore.getState().enqueue(thread.id, {
      content: "Message B",
      displayContent: "Message B",
      mentions: undefined,
      attachments: [],
      model: "claude-sonnet-4-6",
      permissionMode: "full",
    });

    const user = userEvent.setup();
    render(<Composer threadId={thread.id} workspaceId={workspace.id} />);
    await user.click(screen.getByLabelText("Edit Message A"));
    await user.upload(screen.getByTestId("composer-attachment-input"), firstImage);
    await waitFor(() => expect(saveClipboardFile).toHaveBeenCalledTimes(1));
    await user.click(screen.getByLabelText("Edit Message B"));

    await act(async () => {
      resolveFirstPersistence({
        id: "attachment-first-delayed",
        name: "stored-first-delayed.png",
        mimeType: "image/png",
        sizeBytes: 1,
        sourcePath: "C:\\mcode-data\\attachments\\stored-first-delayed.png",
      });
      await firstPersistence;
    });

    expect(screen.queryByTestId("attachment-preview")).not.toBeInTheDocument();
    await user.upload(screen.getByTestId("composer-attachment-input"), secondImage);
    await waitFor(() => expect(saveClipboardFile).toHaveBeenCalledTimes(2));
    await user.click(
      screen.getByRole("button", { name: "Cancel edit" }),
    );

    await act(async () => {
      resolveSecondPersistence({
        id: "attachment-second-delayed",
        name: "stored-second-delayed.png",
        mimeType: "image/png",
        sizeBytes: 1,
        sourcePath: "C:\\mcode-data\\attachments\\stored-second-delayed.png",
      });
      await secondPersistence;
    });

    expect(mockTransport.sendMessage).not.toHaveBeenCalled();
    expect(screen.queryByTestId("attachment-preview")).not.toBeInTheDocument();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it("restores a queued goal when its edit is discarded", async () => {
    const workspace = createMockWorkspace({ id: "ws-queued-goal", is_git_repo: true });
    const thread = createMockThread({ id: "thread-queued-goal", workspace_id: workspace.id });
    useWorkspaceStore.setState({
      workspaces: [workspace],
      activeWorkspaceId: workspace.id,
      threads: [thread],
      activeThreadId: thread.id,
      newThreadMode: "direct",
      newThreadBranch: "main",
      selectedWorktree: null,
    });
    resetThreadStoreForTests({
      currentThreadId: thread.id,
      records: seedThreadRecord(thread.id),
    });
    useQueueStore.getState().enqueue(thread.id, {
      content: "Finish the migration",
      displayContent: "Finish the migration",
      mentions: undefined,
      attachments: [],
      model: "claude-sonnet-4-6",
      permissionMode: "full",
      goalObjective: "Ship the migration safely",
    });

    const user = userEvent.setup();
    render(<Composer threadId={thread.id} workspaceId={workspace.id} />);
    await user.click(screen.getByLabelText("Edit Finish the migration"));
    await user.click(
      screen.getByRole("button", { name: "Cancel edit" }),
    );

    expect(useQueueStore.getState().queues[thread.id]).toEqual([
      expect.objectContaining({
        content: "Finish the migration",
        goalObjective: "Ship the migration safely",
      }),
    ]);
  });

  it("discards pathless persistence when the composer switches threads", async () => {
    const workspace = createMockWorkspace({ id: "ws-pathless-switch", is_git_repo: true });
    const threadA = createMockThread({ id: "thread-pathless-a", workspace_id: workspace.id });
    const threadB = createMockThread({ id: "thread-pathless-b", workspace_id: workspace.id });
    const selectedImage = new File([new Uint8Array([7, 8, 9])], "switch-image.png", {
      type: "image/png",
    });
    const durableAttachment = {
      id: "attachment-switch-image",
      name: "stored-switch-image.png",
      mimeType: "image/png",
      sizeBytes: 3,
      sourcePath: "C:\\mcode-data\\attachments\\attachment-switch-image.png",
    };
    let resolvePersistence: (value: typeof durableAttachment) => void = () => undefined;
    const persistence = new Promise<typeof durableAttachment>((resolve) => {
      resolvePersistence = resolve;
    });
    const saveClipboardFile = vi.fn(() => persistence);
    URL.createObjectURL = vi.fn(() => "blob:switch-image-preview");
    URL.revokeObjectURL = vi.fn();
    window.desktopBridge = {
      getPathForFile: () => null,
      saveClipboardFile,
    } as unknown as typeof window.desktopBridge;
    useWorkspaceStore.setState({
      workspaces: [workspace],
      activeWorkspaceId: workspace.id,
      threads: [threadA, threadB],
      activeThreadId: threadA.id,
      newThreadMode: "direct",
      newThreadBranch: "main",
      selectedWorktree: null,
    });
    resetThreadStoreForTests({
      currentThreadId: threadA.id,
      records: seedThreadRecord(threadA.id),
    });

    const user = userEvent.setup();
    const { rerender } = render(<Composer threadId={threadA.id} workspaceId={workspace.id} />);
    await user.type(screen.getByLabelText("Message Mcode"), "Send from thread A");
    await user.upload(screen.getByTestId("composer-attachment-input"), selectedImage);
    await waitFor(() => expect(saveClipboardFile).toHaveBeenCalledTimes(1));
    await user.click(screen.getByLabelText("Send message"));
    expect(mockTransport.sendMessage).not.toHaveBeenCalled();

    useWorkspaceStore.setState({ activeThreadId: threadB.id });
    useThreadStore.setState({
      currentThreadId: threadB.id,
      records: seedThreadRecord(threadB.id),
    });
    rerender(<Composer threadId={threadB.id} workspaceId={workspace.id} />);

    await act(async () => {
      resolvePersistence(durableAttachment);
      await persistence;
    });

    expect(mockTransport.sendMessage).not.toHaveBeenCalled();
    expect(getTestThreadMessages(threadA.id)).toEqual([]);
    expect(getTestThreadMessages(threadB.id)).toEqual([]);
    expect(screen.queryByTestId("attachment-preview")).not.toBeInTheDocument();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });
});
