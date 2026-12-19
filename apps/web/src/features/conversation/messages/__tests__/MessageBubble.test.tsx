import { createMockMessage } from "@mcode/contracts/testing";
import { afterEach, beforeAll, beforeEach, describe, it, expect, vi } from "vitest";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Message, StoredAttachment } from "@/transport";
import type { PreviewAnnotationBundle } from "@mcode/contracts/models/browser-preview";
import { MessageBubble } from "../MessageBubble";
import { ShortTranscriptContext, userPromptMaxHeight } from "../short-transcript";
import { NarrationLine } from "../../narrative/NarrationLine";
import { NarrativeRow } from "../../narrative/NarrativeRow";
import { markParagraphThreadWatched, observeParagraphThread, recordOpenParagraphResponses, REVEAL_STEP_MS } from "../../narrative/paragraph-reveal";
import { SubagentProviderScope } from "../../narrative/subagent-provider";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useToastStore } from "@/stores/toastStore";
import { createEmptyThreadRecord } from "@/stores/thread-record";
import { resetThreadStoreForTests } from "@/stores/thread-store-test-utils";
import { usePlanStore } from "@/stores/planStore";
import { useThreadStore } from "@/stores/threadStore";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { useWorkspaceGithubRepositoryStore } from "@/features/pull-requests/tokens/workspaceGithubRepositoryStore";
import { mockTransport } from "@/__tests__/mocks/transport";
import type { PlanVersion } from "@mcode/contracts/models/plan";
import {
  clearAttachmentTransportWsUrlCache,
  setAttachmentTransportWsUrl,
} from "@/lib/attachment-url";

beforeEach(() => {
  useToastStore.setState({ toasts: [] });
  usePlanStore.setState({ plansByThread: {}, activeVersionByThread: {} });
  resetThreadStoreForTests({ records: new Map([["thread-1", {
    ...createEmptyThreadRecord(),
    narrativeByMessage: {
      "msg-1": { tools: [], thoughts: [], approvals: [], hooks: [] },
      "msg-asst": { tools: [], thoughts: [], approvals: [], hooks: [] },
    },
  }]]) });
});

/** A wake shows in its own open thread, about the project's own pull request, so the workspace repository is o/r. */
function setWorkspaceRepository() {
  useWorkspaceStore.setState({ activeWorkspaceId: "ws-1", activeThreadId: "thread-1" });
  useWorkspaceGithubRepositoryStore.setState({ repositories: { "ws-1": "o/r" }, pending: {} });
}

const WAKE_TOKEN_NAME = "Pull request #412";

afterEach(() => {
  cleanup();
  resetThreadStoreForTests();
});

vi.mock("@/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/transport")>()),
  getTransport: () => mockTransport,
}));

const openUrlInPreview = vi.hoisted(() => vi.fn());
vi.mock("@/features/preview/navigation/open-url-in-preview", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/preview/navigation/open-url-in-preview")>()),
  openUrlInPreview,
}));

// Mock MarkdownContent to detect when it's used
vi.mock("@/components/chat/MarkdownContent", () => ({
  __esModule: true,
  default: ({ content, variant, blockEntrances = [] }: { content: string; variant?: string; blockEntrances?: readonly { start: number; end: number; delayMs: number }[] }) => (
    <div data-testid="markdown-content" data-variant={variant}
      data-entering={blockEntrances.map(({ start, end, delayMs }) => `${content.slice(start, end).trim()}@${delayMs}`).join("|")}>{content}</div>
  ),
  MarkdownContent: ({ content, variant }: { content: string; variant?: string }) => (
    <div data-testid="markdown-content" data-variant={variant}>{content}</div>
  ),
}));

vi.mock("@/components/chat/ImageAttachmentLightbox", () => ({
  ImageAttachmentLightbox: ({
    open,
    items,
    initialIndex = 0,
  }: {
    open: boolean;
    items: { src: string; title: string }[];
    initialIndex?: number;
  }) =>
    open ? (
      <div
        data-testid="mock-lightbox"
        data-slide-count={String(items.length)}
        data-initial-index={String(initialIndex)}
        data-active-src={items[initialIndex]?.src ?? ""}
        data-active-title={items[initialIndex]?.title ?? ""}
      />
    ) : null,
}));

function makeMessage(content: string): Message {
  return createMockMessage({
    id: "msg-1",
    thread_id: "thread-1",
    role: "user",
    content,
    timestamp: new Date().toISOString(),
    attachments: [] as StoredAttachment[],
    cost_usd: null,
    tokens_used: null,
    sequence: 1,
  });
}

describe("hidden plan messages", () => {
  it.each(["", "The plan adds the helper."])("points to the saved plan for an assistant response containing %j", async (content) => {
    const plan: PlanVersion = {
      id: "plan-1", threadId: "thread-1", messageId: "msg-1", version: 1,
      title: "Add the helper", contentMd: "# Add the helper", author: "agent",
      providerId: "codex", captureSource: "native", baseVersionId: null,
      revision: 0, acceptedAt: null, acceptedMessageId: null, status: "ready",
      createdAt: "2026-10-30T00:00:00.000Z", updatedAt: "2026-10-30T00:00:00.000Z",
    };
    usePlanStore.getState().addPlan("thread-1", plan);
    const message = createMockMessage({ id: "msg-1", thread_id: "thread-1", role: "assistant", content });
    const { container, rerender } = render(<MessageBubble message={message} />);
    expect(container.textContent).toContain("Plan v1 is in the Plan tab.");
    rerender(<MessageBubble message={{ ...message, id: "another-response" }} />);
    await act(async () => {});
    expect(container.textContent).not.toContain("Plan v1 is in the Plan tab.");
  });

  it("lets a completed empty question list continue planning without inventing answers", async () => {
    const message = createMockMessage({ id: "msg-1", thread_id: "thread-1", role: "assistant", content: "```plan-questions\n[]\n```" });
    resetThreadStoreForTests({ records: new Map([["thread-1", { ...createEmptyThreadRecord(), messages: [message], runtimePhase: "completed" }]]) });
    const answer = vi.mocked(mockTransport.answerPlanQuestions).mockResolvedValue(undefined);
    const { getByRole, queryByRole, container } = render(<MessageBubble message={message} />);
    await userEvent.click(getByRole("button", { name: "Continue planning" }));
    await waitFor(() => expect(answer).toHaveBeenCalledWith("thread-1", [], "full", undefined, undefined));
    act(() => useThreadStore.getState().markPlanAnswered("thread-1", message.id));
    expect(queryByRole("button", { name: "Continue planning" })).toBeNull();
    expect(container.textContent).toContain("No questions to answer.");
  });

  it("keeps empty-question recovery available when submission fails", async () => {
    const message = createMockMessage({ id: "msg-1", thread_id: "thread-1", role: "assistant", content: "```plan-questions\n[ \n ]\n```" });
    resetThreadStoreForTests({ records: new Map([["thread-1", { ...createEmptyThreadRecord(), messages: [message], runtimePhase: "completed" }]]) });
    vi.mocked(mockTransport.answerPlanQuestions).mockRejectedValueOnce(new Error("Provider unavailable"));
    const { getByRole } = render(<MessageBubble message={message} />);
    await userEvent.click(getByRole("button", { name: "Continue planning" }));
    await waitFor(() => expect(useThreadStore.getState().records.get("thread-1")).toMatchObject({ errorSource: "send", planQuestionsStatus: "pending" }));
    expect(useToastStore.getState().toasts).toEqual([
      expect.objectContaining({ kind: "failed", title: "Could not send message", meta: "Provider unavailable" }),
    ]);
    expect(getByRole("button", { name: "Continue planning" }).hasAttribute("disabled")).toBe(false);
  });

  it("does not offer empty-question continuation before settlement or after a newer message", () => {
    const message = createMockMessage({ id: "msg-1", thread_id: "thread-1", role: "assistant", content: "```plan-questions\n[]\n```" });
    resetThreadStoreForTests({ records: new Map([["thread-1", { ...createEmptyThreadRecord(), messages: [message], runtimePhase: "running" }]]) });
    const { container, queryByRole, rerender } = render(<MessageBubble message={message} agentDisplayState={{ phase: "streaming" }} />);
    expect(container.textContent).toBe("");
    const newer = createMockMessage({ id: "newer", thread_id: "thread-1", role: "user", content: "Change the request" });
    act(() => resetThreadStoreForTests({ records: new Map([["thread-1", { ...createEmptyThreadRecord(), messages: [message, newer], runtimePhase: "completed" }]]) }));
    rerender(<MessageBubble message={message} />);
    expect(queryByRole("button", { name: "Continue planning" })).toBeNull();
    expect(container.textContent).toContain("No questions to answer.");
  });

  it.each([
    '```plan-output\n{"title":"Historic plan"}\n```',
    "````mcode-plan\n# Plan\n```ts\ncode();\n```\n````",
  ])("leaves no empty assistant bubble for a protocol-only message", (content) => {
    const message = { ...makeMessage(content), role: "assistant" as const };
    const { container } = render(<MessageBubble message={message} />);
    expect(container.innerHTML).toBe("");
  });

  it("hides an unfinished plan fence while it streams and shows it once the message is finished uncaptured", () => {
    const message = { ...makeMessage("````mcode-plan\n# Truncated plan"), role: "assistant" as const };
    expect(render(<MessageBubble message={message} textIsStreaming />).container.innerHTML).toBe("");
    // A thought can end the text stream at a boundary while the turn still streams the fence.
    expect(render(<MessageBubble message={message} textIsStreaming={false} agentDisplayState={{ phase: "streaming" }} />)
      .container.textContent).not.toContain("Truncated plan");
    expect(render(<MessageBubble message={message} />).container.textContent).toContain("Truncated plan");
  });
});

type V1Bundle = Extract<PreviewAnnotationBundle, { schemaVersion: 1 }>;

function makePreviewAnnotationBundle(): V1Bundle {
  return {
    schemaVersion: 1,
    annotations: [
      {
        id: "550e8400-e29b-41d4-a716-446655440001",
        displayNumber: 1,
        pageIdentity: "http://localhost:44354/product-preview",
        pageContext: {
          schemaVersion: 2,
          pageUrl: "http://localhost:44354/product-preview",
          pageTitle: "Product preview",
          capturedAt: new Date().toISOString(),
          bounds: { x: 0, y: 0, width: 1280, height: 720 },
        },
        targetContext: {
          label: "html",
          selectorHint: "html",
          bounds: { x: 12, y: 16, width: 240, height: 80 },
        },
        note: "Make the product content flush with the edge on narrow screens.",
        snapshot: {
          id: "shot-1",
          name: "annotation.png",
          mimeType: "image/png",
          sizeBytes: 128,
          sourcePath: "preview/annotation.png",
          capture: {
            schemaVersion: 2,
            pageUrl: "http://localhost:44354/product-preview",
            pageTitle: "Product preview",
            capturedAt: new Date().toISOString(),
            bounds: { x: 12, y: 16, width: 240, height: 80 },
          },
        },
      },
    ],
  };
}

function makePreviewAnnotationBundleV2(): PreviewAnnotationBundle {
  const pageUrl = "http://localhost:44354/product-preview";
  const capture = {
    schemaVersion: 2 as const,
    pageUrl,
    pageTitle: "Product preview",
    capturedAt: new Date().toISOString(),
    bounds: { x: 0, y: 0, width: 1280, height: 720 },
  };
  return {
    schemaVersion: 2,
    pages: [
      {
        pageIdentity: pageUrl,
        url: pageUrl,
        title: "Product preview",
        faviconUrl: null,
        snapshot: {
          id: "page-shot-1",
          name: "Product preview.png",
          mimeType: "image/png",
          sizeBytes: 128,
          sourcePath: "preview/page.png",
          capture,
          scroll: { x: 0, y: 0 },
        },
      },
    ],
    annotations: [
      {
        id: "550e8400-e29b-41d4-a716-446655440011",
        displayNumber: 1,
        pageIdentity: pageUrl,
        pageContext: capture,
        targetContext: { label: "html", selectorHint: "html", bounds: { x: 12, y: 16, width: 240, height: 80 } },
        note: "Make the product content flush with the edge on narrow screens.",
      },
    ],
  };
}

function makeCodeCommentBundle(): V1Bundle {
  return {
    schemaVersion: 1,
    annotations: [
      {
        kind: "diff",
        id: "550e8400-e29b-41d4-a716-446655440002",
        displayNumber: 1,
        filePath: "apps/web/src/features/conversation/composer/Composer.tsx",
        side: "right",
        line: 946,
        lineContent: "const diffAnnotationRows = usePreviewAnnotationStore(...);",
        note: "Keep this review target attached to the next prompt.",
      },
    ],
  };
}

/** Two pages: page one holds notes 1 and 3 (snapshots shot-1, shot-3), page two holds note 2 (shot-2). */
function makeTwoPageV1Bundle(): V1Bundle {
  const base = makePreviewAnnotationBundle().annotations[0];
  if (!("pageIdentity" in base)) throw new Error("fixture must be a browser note");
  const note = (displayNumber: number, shotId: string, pageUrl: string, pageTitle: string, text: string): V1Bundle["annotations"][number] => ({
    ...base,
    id: `550e8400-e29b-41d4-a716-4466554400${displayNumber}0`,
    displayNumber,
    pageIdentity: pageUrl,
    pageContext: { ...base.pageContext, pageUrl, pageTitle },
    note: text,
    snapshot: { ...base.snapshot, id: shotId, name: `${shotId}.png` },
  });
  const home = "http://localhost:44354/product-preview";
  const pricing = "http://localhost:44354/pricing";
  return {
    schemaVersion: 1,
    annotations: [
      note(1, "shot-1", home, "Product preview", "first note"),
      note(2, "shot-2", pricing, "Pricing", "second note"),
      note(3, "shot-3", home, "Product preview", "third note"),
    ],
  };
}

function makeMixedFeedbackBundle(): V1Bundle {
  const preview = makePreviewAnnotationBundle().annotations[0];
  const comment = makeCodeCommentBundle().annotations[0];
  return {
    schemaVersion: 1,
    annotations: [preview, { ...comment, displayNumber: 2 }],
  };
}

describe("MessageBubble copy", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    useToastStore.setState({ toasts: [] });
  });

  it("reports a failed clipboard write instead of doing nothing", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("Write permission denied"));
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const { getByRole } = render(<MessageBubble message={makeMessage("copy me")} />);

    fireEvent.click(getByRole("button", { name: "Copy message" }));

    await waitFor(() => expect(useToastStore.getState().toasts).toEqual([
      expect.objectContaining({ kind: "failed", title: "Couldn't copy message" }),
    ]));
    expect(writeText).toHaveBeenCalledWith("copy me");
  });
});

describe("MessageBubble user messages", () => {
  describe("pull request wake notes", () => {
    const initialWorkspaceState = useWorkspaceStore.getState();
    beforeEach(setWorkspaceRepository);
    afterEach(() => {
      // Unmount first: resetting the stores under a mounted token would update it outside act().
      cleanup();
      useWorkspaceStore.setState(initialWorkspaceState, true);
      useWorkspaceGithubRepositoryStore.setState({ repositories: {}, pending: {} });
    });

    it.each([
      ["checks-passed", "Checks passed on #412"], ["changes-requested", "Changes requested on #412"],
      ["review", "New review on #412"], ["comment", "New comment on #412"],
      ["conflicted", "#412 has conflicts"], ["closed", "#412 closed"],
      ["watch-ended", "Stopped watching #412: checks stalled"], ["checks-failed", "lint and build failed on #412"],
    ] as const)("renders the %s timeline note without exposing its prompt", async (changeKind, text) => {
      const view = render(<TooltipProvider><MessageBubble message={createMockMessage({ role: "user", content: "private provider prompt",
        systemNotice: { kind: "delegated-task", presentation: "timeline" },
        pullRequestWake: [{ number: 412, repository: "o/r", watchInstance: "instance", changeKind,
          failedCheckCount: 2, failedCheckNames: ["lint", "build"], endReason: changeKind === "watch-ended" ? "checks-stalled" : null }],
      })} /></TooltipProvider>);
      expect(view.getByRole("note")).toHaveTextContent(text);
      expect(await view.findByRole("link", { name: WAKE_TOKEN_NAME })).toBeVisible();
      expect(view.queryByText("private provider prompt")).toBeNull();
      expect(view.queryByText("Prompt")).toBeNull();
    });
    it("opens a wake note's pull request by the click rule, in the in-app Browser on Ctrl+click", async () => {
      openUrlInPreview.mockClear();
      const view = render(<TooltipProvider><MessageBubble message={createMockMessage({ role: "user", thread_id: "thread-1", content: "prompt",
        systemNotice: { kind: "delegated-task", presentation: "timeline" },
        pullRequestWake: [{ number: 412, repository: "o/r", watchInstance: "instance", changeKind: "review",
          failedCheckCount: 0, failedCheckNames: [], endReason: null }],
      })} /></TooltipProvider>);
      fireEvent.click(await view.findByRole("link", { name: WAKE_TOKEN_NAME }), { ctrlKey: true });
      expect(openUrlInPreview).toHaveBeenCalledWith({ url: "https://github.com/o/r/pull/412", threadId: "thread-1" });
    });
    it("opens a delegated child's wake with the provider's continuation line, without its prompt", () => {
      const wake = createMockMessage({ id: "wake", thread_id: "thread-1", role: "user", content: "private wake prompt",
        systemNotice: { kind: "delegated-task", presentation: "timeline", delegatedTasks: [{
          taskId: "task-1", threadId: "child", title: "Replay child", providerId: "claude", status: "completed",
        }] } });
      const record = createEmptyThreadRecord();
      record.messages = [createMockMessage({ id: "first-answer", thread_id: "thread-1", role: "assistant", provider: "claude" }), wake];
      resetThreadStoreForTests({ records: new Map([["thread-1", record]]) });
      const view = render(<TooltipProvider><MessageBubble message={wake} /></TooltipProvider>);
      expect(view.getByText("Claude continued after a delegated task finished")).toBeVisible();
      // It reads as a note under the work fold, in the fold's muted small type, never as a heading.
      expect(view.getByText("Claude continued after a delegated task finished")).toHaveClass("text-body-small", "text-muted");
      expect(view.queryByText("private wake prompt")).toBeNull();
      expect(view.queryByText("Replay child")).toBeNull();
    });
    it.each([false, true])("hides the wake prompt with PR evidence (mixed: %s)", async (mixed) => {
      const message = createMockMessage({
        role: "user", content: "private wake prompt",
        systemNotice: { kind: "delegated-task", presentation: "timeline", delegatedTasks: mixed ? [{
          taskId: "task-1", threadId: "child", title: "Implementation", providerId: "codex", status: "completed",
        }] : undefined },
        pullRequestWake: [{ number: 412, repository: "o/r", watchInstance: "watch-1", changeKind: "checks-failed",
          failedCheckCount: 19, failedCheckNames: ["lint"], endReason: null }],
      });
      const view = render(<TooltipProvider><MessageBubble message={message} /></TooltipProvider>);
      expect(view.getAllByRole("note").at(-1)).toHaveTextContent("Error: 19 checks failed on #412");
      expect(await view.findByRole("link", { name: WAKE_TOKEN_NAME })).toHaveAttribute("href", "https://github.com/o/r/pull/412");
      expect(view.queryByText("Prompt")).toBeNull();
      expect(view.queryByText("private wake prompt")).toBeNull();
      expect(view.queryByText("Implementation")).toBeNull();
      expect(view.queryByTestId("delegated-task-wake-up")).toBeNull();
    });
  });
  it("offers Copy but no Fork on a user message", () => {
    const { getByRole, queryByRole } = render(<MessageBubble message={makeMessage("Plan the release")} onBranch={vi.fn()} />);

    expect(getByRole("button", { name: /copy/i })).toBeInTheDocument();
    expect(queryByRole("button", { name: /fork/i })).not.toBeInTheDocument();
  });

  it("names the fork glyph on keyboard focus, in the words of its accessible name", async () => {
    const user = userEvent.setup();
    const message = { ...makeMessage("Final answer"), role: "assistant" as const };
    const view = render(<TooltipProvider><MessageBubble message={message} onBranch={vi.fn()} agentDisplayState={{ phase: "completed" }} /></TooltipProvider>);
    const fork = view.getByRole("button", { name: "Fork from this message" });
    await act(async () => { await user.tab(); });
    while (document.activeElement !== fork && document.activeElement !== document.body) await act(async () => { await user.tab(); });
    expect(fork).toHaveFocus();
    // The glyph has no text of its own, so the only visible words come from the tooltip.
    const tip = await view.findByText("Fork from this message");
    expect(tip).toBeInTheDocument();
    // Beside the row's far end, so it covers neither the answer above, the continuation below, nor Copy and the step counts.
    expect(tip.closest("[data-slot='tooltip-content']")).toHaveAttribute("data-side", "right");
  });

  it("places the fork tooltip past the right end of the footer row, not beside the glyph", async () => {
    const user = userEvent.setup();
    const message = { ...makeMessage("Final answer"), role: "assistant" as const };
    const view = render(<TooltipProvider><MessageBubble message={message} onBranch={vi.fn()} agentDisplayState={{ phase: "completed" }} /></TooltipProvider>);
    // jsdom has no viewport, so every side would collide and flip.
    vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(1000);
    vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(800);
    const row = view.getByTestId("agent-message-actions");
    const box = (left: number, right: number) => ({ x: left, y: 100, left, right, top: 100, bottom: 124, width: right - left, height: 24, toJSON: () => ({}) });
    vi.spyOn(row, "getBoundingClientRect").mockReturnValue(box(0, 600));
    vi.spyOn(row.lastElementChild!, "getBoundingClientRect").mockReturnValue(box(180, 320));
    await user.hover(view.getByRole("button", { name: "Fork from this message" }));
    const tip = (await view.findByText("Fork from this message")).closest("[data-slot='tooltip-content']")!;
    // Base UI reports the room right of the anchor: past the last control (320) leaves about 670px of the 1000px viewport,
    // where an anchor on the glyph at the row's start would leave over 900px.
    const room = Number.parseFloat((tip.parentElement as HTMLElement).style.getPropertyValue("--available-width"));
    expect(tip).toHaveAttribute("data-side", "right");
    expect(room).toBeLessThan(700);
  });

  it("hides a legacy ladder handoff anchor instead of printing its raw document", () => {
    const anchor = '<!-- mcode-handoff {"parentThreadId":"p1"} -->\n# Handoff\nPrior context';
    const { container } = render(<MessageBubble message={{ ...makeMessage(anchor), role: "system" }} />);

    expect(container).not.toHaveTextContent("Prior context");
    expect(container.querySelector("[role='note']")).toBeNull();
  });

  it("renders a provider-started turn's opening line as a tool row, not a hairline note or a user bubble", () => {
    const { container, getByText, queryByRole } = render(
      <MessageBubble message={{ ...makeMessage("Background command \"sleep 20\" completed"), systemNotice: { kind: "provider-turn", presentation: "timeline" } }} />,
    );

    expect(getByText("Background command \"sleep 20\" completed")).toBeInTheDocument();
    expect(queryByRole("note")).toBeNull();
    expect(container.querySelector("[data-testid='markdown-content']")).toBeNull();
  });

  it.each(["completed", "failed", "cancelled", "interrupted", "denied", "needs_input", "setup_blocked"] as const)("hides a %s delegated-task wake-up and its prompt", (status) => {
    const { container, queryByRole, queryByText } = render(
      <MessageBubble message={{
        ...makeMessage("[Delegated task Fix login] completed\nSummary: done"),
        systemNotice: {
          kind: "delegated-task", presentation: "timeline",
          delegatedTasks: [{ taskId: "t1", threadId: "child-1", title: "Fix login", providerId: "codex", status }],
        },
      }} />,
    );

    expect(queryByRole("button", { name: "Open Fix login subagent details" })).toBeNull();
    expect(queryByRole("note")).toBeNull();
    expect(queryByText("Prompt")).toBeNull();
    expect(container).not.toHaveTextContent("Summary: done");
    expect(container.querySelector("[data-testid='markdown-content']")).toBeNull();
  });

  it("renders user message through MarkdownContent with variant='user'", async () => {
    const { container } = render(
      <MessageBubble message={makeMessage("Hello **world**")} />,
    );
    await waitFor(() => {
      const md = container.querySelector("[data-testid='markdown-content']");
      expect(md).toBeInTheDocument();
      expect(md?.getAttribute("data-variant")).toBe("user");
    });
  });

  describe("long prompts", () => {
    afterEach(() => vi.restoreAllMocks());

    /** jsdom has no layout, so the text box reports the heights a browser would measure. */
    function textBoxHeights(heights: { scroll: number; client: number }) {
      vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(() => heights.scroll);
      vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(() => heights.client);
    }

    it("offers no toggle for a prompt that fits its eight lines", async () => {
      textBoxHeights({ scroll: 96, client: 96 });
      const { findByTestId, queryByRole } = render(<MessageBubble message={makeMessage("Short prompt")} />);
      await findByTestId("markdown-content");
      expect(queryByRole("button", { name: "Show full message" })).toBeNull();
    });

    it("holds a prompt taller than eight lines behind Show full message and opens and closes it", async () => {
      textBoxHeights({ scroll: 408, client: 192 });
      const { findByRole, getByRole } = render(<MessageBubble message={makeMessage("line\n".repeat(17))} />);
      const showFull = await findByRole("button", { name: "Show full message" });
      expect(showFull).toHaveAttribute("aria-expanded", "false");

      fireEvent.click(showFull);
      const showLess = getByRole("button", { name: "Show less" });
      expect(showLess).toHaveAttribute("aria-expanded", "true");

      fireEvent.click(showLess);
      expect(getByRole("button", { name: "Show full message" })).toBeInTheDocument();
    });

    it("holds a prompt to three lines in a short transcript, so the live work keeps the room", async () => {
      textBoxHeights({ scroll: 192, client: 72 });
      const message = makeMessage("line\n".repeat(8));
      const full = render(<MessageBubble message={message} />);
      await full.findByTestId("markdown-content");
      expect(full.getByTestId("user-message-text").style.maxHeight).toBe("19.2rem");
      full.unmount();

      const short = render(<ShortTranscriptContext.Provider value><MessageBubble message={message} /></ShortTranscriptContext.Provider>);
      await short.findByTestId("markdown-content");
      expect(short.getByTestId("user-message-text").style.maxHeight).toBe("7.2rem");
      // The shortened prompt still offers the rest, and opening it lifts the cap.
      fireEvent.click(short.getByRole("button", { name: "Show full message" }));
      expect(short.getByTestId("user-message-text").style.maxHeight).toBe("");
    });

    it("keeps whole lines of the 24px leading in both layouts", () => {
      expect(userPromptMaxHeight(false)).toBe("19.2rem");
      expect(userPromptMaxHeight(true)).toBe("7.2rem");
    });
  });

  it("renders persisted selected-text comments as read-only annotation chips", async () => {
    const user = userEvent.setup();
    const message: Message = {
      ...makeMessage("Please explain this."),
      selectedTextComments: [{
        id: "550e8400-e29b-41d4-a716-446655440003",
        displayNumber: 1,
        source: {
          threadId: "thread-1",
          messageId: "completed-user-message",
          sourceRole: "user",
          start: 3,
          end: 8,
          quote: "focus",
        },
        note: "Explain this choice.",
        mentions: [],
      }],
    };

    const { container, getByRole, getByTestId, queryByRole, queryByTestId } = render(<MessageBubble message={message} />);
    const chip = getByRole("button", { name: "1 annotation. Preview available." });
    const attachment = getByTestId("selected-text-comment-attachment");
    const textBubble = container.querySelector("[data-selected-text-content]");

    expect(attachment).toHaveAttribute("data-selected-text-exclude", "true");
    expect(attachment.compareDocumentPosition(textBubble!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(queryByRole("button", { name: "Remove 1 annotation" })).not.toBeInTheDocument();

    await user.hover(chip);

    expect(getByTestId("selected-text-comment-preview")).toHaveTextContent("focus");
    expect(getByTestId("selected-text-comment-preview")).toHaveTextContent("Explain this choice.");
    expect(queryByRole("button", { name: "Open source for comment 1" })).not.toBeInTheDocument();
    expect(queryByRole("button", { name: "Edit comment 1" })).not.toBeInTheDocument();
    expect(queryByRole("button", { name: "Delete comment 1" })).not.toBeInTheDocument();

    await user.unhover(chip);
    await waitFor(() => {
      expect(queryByTestId("selected-text-comment-preview")).not.toBeInTheDocument();
    });
    fireEvent.focus(chip);

    expect(getByTestId("selected-text-comment-preview")).toHaveTextContent("focus");
  });

  it("preserves selected entity identity in the sent user bubble", () => {
    const content = "Use /impeccable with @reviewer_qa on @src/App.ts";
    const commandStart = content.indexOf("/impeccable");
    const agentStart = content.indexOf("@reviewer_qa");
    const fileStart = content.indexOf("@src/App.ts");
    const message: Message = {
      ...makeMessage(content),
      mentions: [
        {
          id: "command:skill:impeccable",
          kind: "command",
          label: "impeccable",
          namespace: "skill",
          range: { start: commandStart, end: commandStart + "/impeccable".length },
        },
        {
          id: "agent:reviewer_qa",
          kind: "agent",
          label: "reviewer_qa",
          name: "reviewer_qa",
          path: "agents/reviewer-qa.toml",
          provider: "codex",
          range: { start: agentStart, end: agentStart + "@reviewer_qa".length },
        },
        {
          id: "file:src/App.ts",
          kind: "file",
          label: "src/App.ts",
          path: "src/App.ts",
          range: { start: fileStart, end: fileStart + "@src/App.ts".length },
        },
      ],
    };

    const { container } = render(<MessageBubble message={message} />);
    const command = container.querySelector('[data-entity-token="skill"]');
    expect(command).toHaveTextContent("impeccable");
    expect(command?.querySelector("[data-entity-icon='skill']")).toBeInTheDocument();
    expect(container.querySelector('[data-entity-token="agent"]')).toHaveTextContent("@reviewer_qa");
    expect(container.querySelector('[data-entity-token="file"]')).toHaveTextContent(/^App.ts$/);
  });

  it("renders leading /goal set commands as stripped user bubbles with a receipt", async () => {
    const { container, getByText, queryByText } = render(
      <MessageBubble message={makeMessage("/goal ship the release")} />,
    );
    await waitFor(() => {
      expect(getByText("ship the release")).toBeInTheDocument();
    });
    expect(queryByText("/goal ship the release")).not.toBeInTheDocument();
    expect(getByText("Sent as goal")).toBeInTheDocument();
    expect(container.querySelector("[data-testid='goal-pill']")).toBeNull();
  });

  it("opens image preview when user activates an image attachment control", async () => {
    const user = userEvent.setup();
    const threadUuid = "550e8400-e29b-41d4-a716-446655440000";
    const message: Message = {
      ...makeMessage(""),
      thread_id: threadUuid,
      attachments: [
        {
          id: "a1",
          name: "shot.png",
          mimeType: "image/png",
          sizeBytes: 128,
        },
      ],
    };
    const { container } = render(<MessageBubble message={message} />);
    const btn = container.querySelector('[aria-label="Preview image shot.png"]');
    expect(btn).toBeTruthy();
    await user.click(btn!);
    const lb = container.querySelector("[data-testid='mock-lightbox']");
    expect(lb).toBeTruthy();
    expect(lb?.getAttribute("data-slide-count")).toBe("1");
    expect(lb?.getAttribute("data-initial-index")).toBe("0");
    expect(lb?.getAttribute("data-active-src")).toBe(
      `mcode-attachment://${threadUuid}/a1.png`,
    );
    expect(lb?.getAttribute("data-active-title")).toBe("shot.png");
  });

  it("retries a sent image attachment before replacing it with the broken-image fallback", async () => {
    vi.useFakeTimers();
    try {
      const threadUuid = "550e8400-e29b-41d4-a716-446655440000";
      const message: Message = {
        ...makeMessage(""),
        thread_id: threadUuid,
        attachments: [
          {
            id: "a1",
            name: "shot.png",
            mimeType: "image/png",
            sizeBytes: 128,
          },
        ],
      };

      const { container } = render(<MessageBubble message={message} />);
      const img = container.querySelector('img[alt="shot.png"]');
      expect(img).toHaveAttribute("src", `mcode-attachment://${threadUuid}/a1.png`);

      fireEvent.error(img!);

      expect(container.querySelector('img[alt="shot.png"]')).toBeInTheDocument();

      await act(async () => {
        vi.advanceTimersByTime(250);
      });

      expect(container.querySelector('img[alt="shot.png"]')).toHaveAttribute(
        "src",
        `mcode-attachment://${threadUuid}/a1.png?mcodeRetry=1`,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("updates mounted image and lightbox sources when the transport becomes ready", async () => {
    const user = userEvent.setup();
    const threadId = "550e8400-e29b-41d4-a716-446655440000";
    const message: Message = {
      ...makeMessage(""),
      thread_id: threadId,
      attachments: [
        {
          id: "sent-image",
          name: "sent.png",
          mimeType: "image/png",
          sizeBytes: 128,
        },
      ],
    };

    clearAttachmentTransportWsUrlCache();
    try {
      const { getByAltText, getByTestId } = render(<MessageBubble message={message} />);
      const image = getByAltText("sent.png");

      expect(image).toHaveAttribute(
        "src",
        `mcode-attachment://${threadId}/sent-image.png`,
      );
      await user.click(image);
      expect(getByTestId("mock-lightbox")).toHaveAttribute(
        "data-active-src",
        `mcode-attachment://${threadId}/sent-image.png`,
      );

      await act(async () => {
        setAttachmentTransportWsUrl("ws://127.0.0.1:19400");
      });

      expect(image).toHaveAttribute(
        "src",
        `http://127.0.0.1:19400/attachments/${threadId}/sent-image.png`,
      );
      expect(getByTestId("mock-lightbox")).toHaveAttribute(
        "data-active-src",
        `http://127.0.0.1:19400/attachments/${threadId}/sent-image.png`,
      );
    } finally {
      act(() => clearAttachmentTransportWsUrlCache());
    }
  });

  it("passes full slide tray and clicked index when several images attach", async () => {
    const user = userEvent.setup();
    const threadUuid = "550e8400-e29b-41d4-a716-446655440000";
    const message: Message = {
      ...makeMessage(""),
      thread_id: threadUuid,
      attachments: [
        {
          id: "a1",
          name: "one.png",
          mimeType: "image/png",
          sizeBytes: 1,
        },
        {
          id: "a2",
          name: "two.png",
          mimeType: "image/png",
          sizeBytes: 1,
        },
      ],
    };
    const { container } = render(<MessageBubble message={message} />);
    const btn = container.querySelector('[aria-label="Preview image two.png"]');
    expect(btn).toBeTruthy();
    await user.click(btn!);
    const lb = container.querySelector("[data-testid='mock-lightbox']");
    expect(lb?.getAttribute("data-slide-count")).toBe("2");
    expect(lb?.getAttribute("data-initial-index")).toBe("1");
    expect(lb?.getAttribute("data-active-src")).toBe(
      `mcode-attachment://${threadUuid}/a2.png`,
    );
    expect(lb?.getAttribute("data-active-title")).toBe("two.png");
  });

  it("renders one tile for an annotation-only message", () => {
    const message: Message = { ...makeMessage(""), previewAnnotations: makePreviewAnnotationBundle() };

    const { getByTestId, queryByText } = render(<MessageBubble message={message} />);

    expect(getByTestId("sent-browser-notes-tile")).toHaveTextContent("1 note");
    expect(getByTestId("sent-browser-notes-tile")).toHaveTextContent("Product preview");
    expect(queryByText("bundle")).not.toBeInTheDocument();
  });

  it("shows a v1 message as one card per page with each note's original number", async () => {
    const user = userEvent.setup();
    const message: Message = { ...makeMessage(""), previewAnnotations: makeTwoPageV1Bundle() };

    const { findByTestId, getByTestId, getAllByTestId } = render(<MessageBubble message={message} />);

    expect(getByTestId("sent-browser-notes-tile")).toHaveTextContent("3 notes");
    await user.hover(getByTestId("sent-browser-notes-tile"));
    const card = await findByTestId("sent-browser-notes-card");
    expect(within(card).getByText("Product preview")).toBeVisible();
    expect(within(card).getByText("Pricing")).toBeVisible();
    expect(getAllByTestId("sent-browser-note-row").map((row) => row.textContent)).toEqual([
      expect.stringMatching(/^1.*first note/),
      expect.stringMatching(/^3.*third note/),
      expect.stringMatching(/^2.*second note/),
    ]);
  });

  it("opens the notes card on keyboard focus and closes it on Escape", async () => {
    const user = userEvent.setup();
    const message: Message = { ...makeMessage(""), previewAnnotations: makeTwoPageV1Bundle() };

    const { findByTestId, getAllByTestId, getByTestId, queryByTestId } = render(<MessageBubble message={message} />);
    await user.tab();

    expect(getByTestId("sent-browser-notes-tile")).toHaveFocus();
    expect(await findByTestId("sent-browser-notes-card")).toBeVisible();
    await user.tab();
    expect(getAllByTestId("sent-browser-note-row")[0]).toHaveFocus();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(queryByTestId("sent-browser-notes-card")).not.toBeInTheDocument());
  });

  it("reads a v2 bundle's page snapshot as the tile thumbnail", async () => {
    const threadUuid = "550e8400-e29b-41d4-a716-446655440000";
    const message: Message = { ...makeMessage(""), thread_id: threadUuid, previewAnnotations: makePreviewAnnotationBundleV2() };

    const { getByTestId } = render(<MessageBubble message={message} />);

    expect(getByTestId("sent-browser-notes-tile")).toHaveTextContent("1 note");
    expect(getByTestId("sent-browser-notes-tile").querySelector("img")).toHaveAttribute(
      "src",
      `mcode-attachment://${threadUuid}/page-shot-1.png`,
    );
  });

  it("re-points the tile thumbnail and viewer when the web transport connects after mount", async () => {
    const user = userEvent.setup();
    const threadUuid = "550e8400-e29b-41d4-a716-446655440000";
    const message: Message = { ...makeMessage(""), thread_id: threadUuid, previewAnnotations: makePreviewAnnotationBundleV2() };

    clearAttachmentTransportWsUrlCache();
    try {
      const { getByTestId } = render(<MessageBubble message={message} />);
      const tile = getByTestId("sent-browser-notes-tile");
      expect(tile.querySelector("img")).toHaveAttribute("src", `mcode-attachment://${threadUuid}/page-shot-1.png`);

      await act(async () => {
        setAttachmentTransportWsUrl("ws://127.0.0.1:19400");
      });

      const httpSrc = `http://127.0.0.1:19400/attachments/${threadUuid}/page-shot-1.png`;
      expect(tile.querySelector("img")).toHaveAttribute("src", httpSrc);
      await user.click(tile);
      expect(getByTestId("mock-lightbox")).toHaveAttribute("data-active-src", httpSrc);
    } finally {
      act(() => clearAttachmentTransportWsUrlCache());
    }
  });

  it("keeps note snapshots out of the attachment row and leaves other images", () => {
    const threadUuid = "550e8400-e29b-41d4-a716-446655440000";
    const message: Message = {
      ...makeMessage(""),
      thread_id: threadUuid,
      previewAnnotations: makePreviewAnnotationBundleV2(),
      attachments: [
        { id: "page-shot-1", name: "Product preview.png", mimeType: "image/png", sizeBytes: 128 },
        { id: "pasted", name: "pasted.png", mimeType: "image/png", sizeBytes: 64 },
      ],
    };

    const { container } = render(<MessageBubble message={message} />);

    expect(container.querySelector('[aria-label="Preview image Product preview.png"]')).toBeNull();
    expect(container.querySelector('[aria-label="Preview image pasted.png"]')).toBeTruthy();
  });

  it("hides every v1 per-note snapshot from the attachment row", () => {
    const message: Message = {
      ...makeMessage(""),
      previewAnnotations: makeTwoPageV1Bundle(),
      attachments: ["shot-1", "shot-2", "shot-3"].map((id) => ({
        id,
        name: `Annotation ${id}.png`,
        mimeType: "image/png",
        sizeBytes: 128,
      })),
    };

    const { container } = render(<MessageBubble message={message} />);

    expect(container.querySelectorAll('[aria-label^="Preview image"]')).toHaveLength(0);
  });

  it("opens the viewer on the page of the clicked note", async () => {
    const user = userEvent.setup();
    const threadUuid = "550e8400-e29b-41d4-a716-446655440000";
    const message: Message = { ...makeMessage(""), thread_id: threadUuid, previewAnnotations: makeTwoPageV1Bundle() };

    const { container, findByTestId, getAllByTestId } = render(<MessageBubble message={message} />);
    await user.hover(await findByTestId("sent-browser-notes-tile"));
    await findByTestId("sent-browser-notes-card");
    await user.click(getAllByTestId("sent-browser-note-row")[2]);

    const lb = container.ownerDocument.querySelector("[data-testid='mock-lightbox']");
    expect(lb?.getAttribute("data-slide-count")).toBe("2");
    expect(lb?.getAttribute("data-initial-index")).toBe("1");
    expect(lb?.getAttribute("data-active-src")).toBe(`mcode-attachment://${threadUuid}/shot-2.png`);
  });

  it("opens the viewer on the page annotated last when the tile is clicked", async () => {
    const user = userEvent.setup();
    const threadUuid = "550e8400-e29b-41d4-a716-446655440000";
    const message: Message = { ...makeMessage(""), thread_id: threadUuid, previewAnnotations: makeTwoPageV1Bundle() };

    const { getByTestId } = render(<MessageBubble message={message} />);
    await user.click(getByTestId("sent-browser-notes-tile"));

    expect(getByTestId("mock-lightbox").getAttribute("data-active-src")).toBe(`mcode-attachment://${threadUuid}/shot-3.png`);
  });

  it("labels code review feedback as comments", async () => {
    const user = userEvent.setup();
    const message: Message = { ...makeMessage(""), previewAnnotations: makeCodeCommentBundle() };

    const { findByTestId, getByTestId } = render(<MessageBubble message={message} />);

    expect(getByTestId("sent-browser-notes-tile")).toHaveTextContent("1 comment");
    await user.hover(getByTestId("sent-browser-notes-tile"));
    expect(await findByTestId("sent-code-comment-row")).toHaveTextContent(
      "apps/web/src/features/conversation/composer/Composer.tsx:946",
    );
  });

  it("keeps notes and comments distinct in mixed feedback", () => {
    const message: Message = { ...makeMessage(""), previewAnnotations: makeMixedFeedbackBundle() };

    const { getByTestId } = render(<MessageBubble message={message} />);

    expect(getByTestId("sent-browser-notes-tile")).toHaveTextContent("1 note · 1 comment");
  });

});

describe("MessageBubble agent response state", () => {
  it("adds Hooks beside copy and fork only after the final response completes", async () => {
    resetThreadStoreForTests({
      records: new Map([["thread-1", {
        ...createEmptyThreadRecord(),
        narrativeByMessage: { "msg-1": { tools: [], thoughts: [], approvals: [], hooks: [{
          id: "hook-1", message_id: "msg-1", hook_name: "SessionStart:startup",
          tool_name: null, phase: "stop", payload: "Hidden hook output",
          duration_ms: 1, did_block: false, started_at: "2026-08-27T11:12:00.000Z",
          ended_at: "2026-08-27T11:12:00.001Z", sort_order: 1,
        }] } },
      }]]),
    });
    const user = userEvent.setup();
    const message = { ...makeMessage("Final answer"), role: "assistant" as const };
    const onBranch = vi.fn();
    const view = render(<MessageBubble message={message} onBranch={onBranch} agentDisplayState={{ phase: "streaming" }} />);
    expect(view.queryByRole("button", { name: "Hooks" })).not.toBeInTheDocument();
    view.rerender(<MessageBubble message={message} onBranch={onBranch} agentDisplayState={{ phase: "finalizing" }} />);
    expect(view.queryByRole("button", { name: "Hooks" })).not.toBeInTheDocument();
    view.rerender(<MessageBubble message={message} onBranch={onBranch} agentDisplayState={{ phase: "completed" }} />);
    const actions = within(view.getByTestId("agent-message-actions"));
    expect(actions.getByRole("button", { name: /copy/i })).toBeInTheDocument();
    expect(actions.getByRole("button", { name: /fork/i })).toBeInTheDocument();
    expect(view.getAllByRole("button", { name: "Hooks" })).toHaveLength(1);
    await user.hover(actions.getByRole("button", { name: "Hooks" }));
    const dialog = await view.findByRole("dialog", { name: "Hooks" });
    expect(dialog).toHaveTextContent("SessionStart");
    expect(dialog).toHaveTextContent("startup");
    expect(dialog).toHaveTextContent("1 run");
    expect(dialog).not.toHaveTextContent("Hidden hook output");
  });

  const makeAgentMessage = (): Message => ({
    ...makeMessage("Completed response"),
    role: "assistant",
    model: "gpt-5.6",
    tokens_used: 128,
    cost_usd: 0.0123,
    timestamp: "2026-08-27T11:12:00.000Z",
  });

  it("shows fork and copy at rest, reachable by keyboard, with no model or cost metadata", async () => {
    const user = userEvent.setup();
    const { getByTestId, queryByText } = render(
      <MessageBubble
        message={makeAgentMessage()}
        onBranch={vi.fn()}
        agentDisplayState={{ phase: "completed" }}
      />,
    );

    const actions = getByTestId("agent-message-actions");
    const fork = within(actions).getByRole("button", { name: /fork/i });
    const copy = within(actions).getByRole("button", { name: /copy/i });
    for (const element of [actions, fork, copy]) expect(element.className).not.toMatch(/opacity-0/);
    await user.tab();
    expect(fork).toHaveFocus();
    await user.tab();
    expect(copy).toHaveFocus();
    expect(queryByText(/128 tok/)).not.toBeInTheDocument();
  });

  it("puts the turn's step counts in the same row as the actions, in the body font, once the agent completes", () => {
    const counts = { steps: 4, subagents: 1 };
    const message = makeAgentMessage();
    const view = render(<MessageBubble message={message} onBranch={vi.fn()} agentDisplayState={{ phase: "finalizing" }} turnCounts={counts} />);
    expect(view.queryByTestId("turn-counts")).not.toBeInTheDocument();

    view.rerender(<MessageBubble message={message} onBranch={vi.fn()} agentDisplayState={{ phase: "completed" }} turnCounts={counts} />);
    const row = view.getByTestId("agent-message-actions");
    const summary = within(row).getByTestId("turn-counts");
    expect(summary).toHaveTextContent("4 steps · 1 sub-agent");
    expect(summary.className).not.toMatch(/font-mono/);
    expect(within(row).getByRole("button", { name: /fork/i })).toBeInTheDocument();
  });

  it("keeps a turn without calls to the actions alone", () => {
    const view = render(<MessageBubble message={makeAgentMessage()} onBranch={vi.fn()} agentDisplayState={{ phase: "completed" }} />);
    expect(view.getByTestId("agent-message-actions")).toBeInTheDocument();
    expect(view.queryByTestId("turn-counts")).not.toBeInTheDocument();
  });

  it("withholds response actions until the agent completes", () => {
    const { queryByTestId } = render(
      <MessageBubble
        message={makeAgentMessage()}
        onBranch={vi.fn()}
        agentDisplayState={{ phase: "finalizing" }}
      />,
    );

    expect(queryByTestId("agent-message-actions")).not.toBeInTheDocument();
  });
});

describe("MessageBubble provider notices", () => {
  afterEach(() => {
    cleanup();
    resetThreadStoreForTests();
  });

  it("suppresses only notices represented by the current Composer collection", () => {
    const notice: Message = {
      ...makeMessage("Review the workspace permissions."),
      role: "system",
      systemNotice: {
        kind: "security",
        presentation: "timeline",
        scope: "turn",
        noticeKey: "security-warning",
      },
    };

    resetThreadStoreForTests({
      records: new Map([["thread-1", {
        ...createEmptyThreadRecord(),
        sessionNotices: [notice],
      }]]),
    });

    const { container, rerender } = render(<MessageBubble message={notice} />);
    expect(container).toBeEmptyDOMElement();

    act(() => resetThreadStoreForTests({
      records: new Map([["thread-1", createEmptyThreadRecord()]]),
    }));
    rerender(<MessageBubble message={notice} />);

    expect(container).toHaveTextContent("Review the workspace permissions.");
  });
});

describe("MessageBubble assistant plan-questions suppression", () => {
  const makeAssistantMessage = (content: string): Message => createMockMessage({
    id: "msg-asst",
    thread_id: "thread-1",
    role: "assistant",
    content,
    timestamp: new Date().toISOString(),
    attachments: [] as StoredAttachment[],
    cost_usd: null,
    tokens_used: null,
    sequence: 2,
  });

  it("renders goal-cleared receipts once", () => {
    const { container } = render(
      <MessageBubble message={makeAssistantMessage("Goal cleared.")} />,
    );

    expect(container.querySelector("[data-testid='goal-pill']")).toBeInTheDocument();
    expect((container.textContent ?? "").match(/Goal cleared/g)).toHaveLength(1);
  });

  it("renders Goal achieved as a milestone receipt, not a faint hairline pill", () => {
    const { container, getByText } = render(
      <MessageBubble message={makeAssistantMessage("Goal achieved in 42s.")} />,
    );

    // Same receipt vocabulary as the user-side "Sent as goal" marker.
    expect(container.querySelector("[data-testid='goal-receipt']")).toBeInTheDocument();
    expect(getByText("Goal achieved")).toBeInTheDocument();
    expect(getByText("in 42s")).toBeInTheDocument();
    // Not the hairline chapter-break used for control acknowledgements.
    expect(container.querySelector("[data-testid='goal-pill']")).toBeNull();
  });

  it("renders nothing when the assistant body is exclusively a plan-questions block", () => {
    const planQuestionsOnly = [
      "```plan-questions",
      JSON.stringify([
        {
          id: "q1",
          category: "ARCHITECTURE",
          question: "Which approach?",
          options: [
            { id: "o1", title: "A", description: "First" },
            { id: "o2", title: "B", description: "Second" },
          ],
        },
      ]),
      "```",
    ].join("\n");

    const { container } = render(
      <MessageBubble message={makeAssistantMessage(planQuestionsOnly)} />,
    );
    // The wizard renders the questions; an empty assistant bubble must not show
    // up as a stray ASSISTANT header with no body.
    expect(container.textContent ?? "").not.toMatch(/assistant/i);
    expect(container.querySelector("[data-testid='markdown-content']")).toBeNull();
  });

  it("still renders the assistant bubble when prose surrounds the plan-questions block", () => {
    const mixed = [
      "Here are some questions:",
      "```plan-questions",
      "[]",
      "```",
      "Let me know.",
    ].join("\n");

    const { container } = render(
      <MessageBubble message={makeAssistantMessage(mixed)} />,
    );
    expect(container.querySelector("[data-testid='markdown-content']")).not.toBeNull();
  });

  it("renders nothing when the assistant body is only whitespace", () => {
    const { container } = render(
      <MessageBubble message={makeAssistantMessage("   \n  \n")} />,
    );
    expect(container.textContent ?? "").not.toMatch(/assistant/i);
  });

  it("renders assistant image attachments even when the text body is empty", async () => {
    const user = userEvent.setup();
    const threadUuid = "550e8400-e29b-41d4-a716-446655440000";
    const message: Message = {
      ...makeAssistantMessage(""),
      thread_id: threadUuid,
      attachments: [
        {
          id: "img-1",
          name: "generated.png",
          mimeType: "image/png",
          sizeBytes: 128,
        },
      ],
    };

    const { container } = render(<MessageBubble message={message} />);

    const tray = container.querySelector("[data-testid='assistant-image-attachments']");
    expect(tray).toBeTruthy();
    const btn = container.querySelector('[aria-label="Preview image generated.png"]');
    expect(btn).toBeTruthy();
    expect(container.querySelector("[data-testid='markdown-content']")).toBeNull();

    await user.click(btn!);
    const lb = container.querySelector("[data-testid='mock-lightbox']");
    expect(lb?.getAttribute("data-active-src")).toBe(
      `mcode-attachment://${threadUuid}/img-1.png`,
    );
    expect(lb?.getAttribute("data-active-title")).toBe("generated.png");
  });
});


describe("assistant response reveal", () => {
  // Reveals are shared per thread, so each test answers in a thread of its own.
  const answerIn = (threadId: string) => ({ ...makeMessage("One.\n\nTwo.\n\nThree.\n\n"), id: "reveal-answer", thread_id: threadId, role: "assistant" }) satisfies Message;
  const shown = (container: HTMLElement) => container.textContent?.replace(/\s+/g, " ").trim();
  // The streaming narrative row reveals under the thread's live response key, which the persisted answer then claims.
  const answeredUnderLiveKey = (answer: Message, messages: Message[] = []) => {
    resetThreadStoreForTests({ records: new Map([[answer.thread_id, {
      ...createEmptyThreadRecord(), messages, currentTurnResponseKey: "live-key", assistantResponseKeys: { [answer.id]: "live-key" },
    }]]) });
  };
  // A live row that mounts with its text reveals it only in a thread this client watched text arrive in.
  const watch = (threadId: string) => {
    const leave = observeParagraphThread(threadId);
    markParagraphThreadWatched(threadId);
    return leave;
  };

  beforeAll(async () => {
    const warm = render(<MessageBubble message={answerIn("thread-warm")} agentDisplayState={{ phase: "completed" }} />);
    await warm.findByTestId("markdown-content");
    warm.unmount();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps revealing paragraphs after the turn completes instead of showing the whole answer", () => {
    vi.useFakeTimers();
    const answer = answerIn("thread-reveal-completes");
    watch(answer.thread_id);
    const { container, rerender } = render(<MessageBubble message={answer} agentDisplayState={{ phase: "streaming" }} textIsStreaming />);
    expect(shown(container)).toBe("One.");
    rerender(<MessageBubble message={answer} agentDisplayState={{ phase: "completed" }} />);
    expect(shown(container)).toBe("One.");
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    expect(shown(container)).toBe("One. Two.");
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    expect(shown(container)).toBe("One. Two. Three.");
  });

  it("continues on the persisted message that replaces the streaming row", () => {
    vi.useFakeTimers();
    const answer = answerIn("thread-reveal-replaces");
    watch(answer.thread_id);
    const live = render(<MessageBubble message={answer} agentDisplayState={{ phase: "streaming" }} textIsStreaming />);
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    expect(shown(live.container)).toBe("One. Two.");
    live.unmount();
    const persisted = render(<MessageBubble message={answer} agentDisplayState={{ phase: "completed" }} />);
    expect(shown(persisted.container)).toBe("One. Two.");
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    expect(shown(persisted.container)).toBe("One. Two. Three.");
  });

  it("continues on the persisted message that replaces the streaming narrative row", () => {
    vi.useFakeTimers();
    const answer = answerIn("thread-reveal-narrative-row");
    answeredUnderLiveKey(answer);
    watch(answer.thread_id);
    const live = render(
      <SubagentProviderScope threadId={answer.thread_id}>
        <NarrativeRow rowId="delta" item={{ type: "delta", text: answer.content }} />
      </SubagentProviderScope>,
    );
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    expect(shown(live.container)).toBe("One. Two.");
    live.unmount();
    const persisted = render(<MessageBubble message={answer} agentDisplayState={{ phase: "completed" }} />);
    expect(shown(persisted.container)).toBe("One. Two.");
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    expect(shown(persisted.container)).toBe("One. Two. Three.");
  });

  it("shows the whole answer when the turn is stopped mid-reveal", () => {
    vi.useFakeTimers();
    const answer = answerIn("thread-reveal-stopped");
    watch(answer.thread_id);
    const { container, rerender } = render(<MessageBubble message={answer} agentDisplayState={{ phase: "streaming" }} textIsStreaming />);
    expect(shown(container)).toBe("One.");
    rerender(<MessageBubble message={answer} agentDisplayState={{ phase: "interrupted" }} />);
    expect(shown(container)).toBe("One. Two. Three.");
  });

  it("shows a settled answer at once", () => {
    const { container } = render(<MessageBubble message={answerIn("thread-reveal-history")} agentDisplayState={{ phase: "completed" }} />);
    expect(shown(container)).toBe("One. Two. Three.");
  });

  describe("an answer that arrives whole in a watched thread", () => {
    const holdMessages = (threadId: string, messages: Message[]) => {
      resetThreadStoreForTests({ records: new Map([[threadId, { ...createEmptyThreadRecord(), messages }]]) });
    };

    it("reveals one paragraph per step", () => {
      vi.useFakeTimers();
      const answer = answerIn("thread-whole-watched");
      holdMessages(answer.thread_id, [answer]);
      watch(answer.thread_id);
      const { container } = render(<MessageBubble message={answer} agentDisplayState={{ phase: "completed" }} />);
      expect(shown(container)).toBe("One.");
      act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
      expect(shown(container)).toBe("One. Two.");
      act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
      expect(shown(container)).toBe("One. Two. Three.");
    });

    it("reveals a first answer whose text, saved message and completion arrive before any streaming row rendered", () => {
      vi.useFakeTimers();
      const answer = answerIn("thread-first-answer-one-batch");
      holdMessages(answer.thread_id, [answer]);
      // The thread opened empty, and no row ever saw text arrive, so nothing marked it watched.
      const leave = observeParagraphThread(answer.thread_id);
      recordOpenParagraphResponses(answer.thread_id, []);
      const { container } = render(<MessageBubble message={answer} agentDisplayState={{ phase: "completed" }} />);
      expect(shown(container)).toBe("One.");
      expect(container.querySelector('[data-testid="markdown-content"]')?.getAttribute("data-entering")).toBe("One.@0");
      act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
      expect(shown(container)).toBe("One. Two.");
      act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
      expect(shown(container)).toBe("One. Two. Three.");
      leave();
    });

    it("still shows an answer that existed when the thread opened whole, with no entrance", () => {
      const answer = answerIn("thread-first-answer-history");
      holdMessages(answer.thread_id, [answer]);
      const leave = observeParagraphThread(answer.thread_id);
      recordOpenParagraphResponses(answer.thread_id, [answer.id]);
      const { container } = render(<MessageBubble message={answer} agentDisplayState={{ phase: "completed" }} />);
      expect(shown(container)).toBe("One. Two. Three.");
      expect(container.querySelector('[data-testid="markdown-content"]')?.getAttribute("data-entering") ?? "").toBe("");
      leave();
    });

    it("shows an answer that streamed one paragraph at a time whole on its persisted message, entering nothing once it has played", () => {
      vi.useFakeTimers();
      const answer = answerIn("thread-streamed-in-deltas");
      answeredUnderLiveKey(answer, [answer]);
      const deltaRow = (text: string) => (
        <SubagentProviderScope threadId={answer.thread_id}>
          <NarrativeRow rowId="delta" item={{ type: "delta", text }} />
        </SubagentProviderScope>
      );
      const entering = (container: HTMLElement) => container.querySelector('[data-testid="markdown-content"]')?.getAttribute("data-entering");
      const live = render(deltaRow("One.\n\n"));
      act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
      live.rerender(deltaRow("One.\n\nTwo.\n\n"));
      act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
      live.rerender(deltaRow(answer.content));
      expect(shown(live.container)).toBe("One. Two. Three.");
      // Three entered a moment ago. Its entrance carries on in the saved row; ResponseHandoff.test.tsx checks that with the real renderer.
      live.unmount();
      const swapped = render(<MessageBubble message={answer} agentDisplayState={{ phase: "completed" }} />);
      expect(shown(swapped.container)).toBe("One. Two. Three.");
      swapped.unmount();
      act(() => vi.advanceTimersByTime(1000));
      const settled = render(<MessageBubble message={answer} agentDisplayState={{ phase: "completed" }} />);
      expect(shown(settled.container)).toBe("One. Two. Three.");
      expect(entering(settled.container) ?? "").toBe("");
    });

    it("keeps an earlier answer that opens the same way whole while the newest one reveals", () => {
      vi.useFakeTimers();
      const threadId = "thread-same-opening";
      const earlier = { ...answerIn(threadId), id: "earlier-answer", sequence: 1 };
      const answer = { ...answerIn(threadId), content: "One.\n\nFour.\n\nFive.\n\n", sequence: 2 };
      holdMessages(threadId, [earlier, answer]);
      watch(threadId);
      const { container } = render(
        <>
          <MessageBubble message={earlier} agentDisplayState={{ phase: "completed" }} />
          <MessageBubble message={answer} agentDisplayState={{ phase: "completed" }} />
        </>,
      );
      const [first, latest] = container.querySelectorAll<HTMLElement>('[data-testid="assistant-response-text"]');
      expect(shown(latest!)).toBe("One.");
      expect(shown(first!)).toBe("One. Two. Three.");
      act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
      expect(shown(latest!)).toBe("One. Four.");
      expect(shown(first!)).toBe("One. Two. Three.");
      act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
      expect(shown(latest!)).toBe("One. Four. Five.");
      expect(shown(first!)).toBe("One. Two. Three.");
    });

    it("keeps an earlier answer that opens the same way whole while the next answer's streaming row reveals", () => {
      vi.useFakeTimers();
      const threadId = "thread-same-opening-streaming";
      const earlier = { ...answerIn(threadId), id: "earlier-answer", sequence: 1 };
      holdMessages(threadId, [earlier, { ...makeMessage("Again."), id: "again", thread_id: threadId, role: "user", sequence: 2 }]);
      watch(threadId);
      const { container } = render(
        <>
          <MessageBubble message={earlier} agentDisplayState={{ phase: "completed" }} />
          <SubagentProviderScope threadId={threadId}>
            <NarrativeRow rowId="delta" item={{ type: "delta", text: "One.\n\nFour.\n\nFive.\n\n" }} />
          </SubagentProviderScope>
        </>,
      );
      const response = container.querySelector<HTMLElement>('[data-testid="assistant-response-text"]')!;
      expect(shown(container)).toBe("One. Two. Three. One.");
      act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
      expect(shown(response)).toBe("One. Two. Three.");
    });

    it("reveals an answer that arrives whole while an earlier answer keeps its thread on screen", () => {
      vi.useFakeTimers();
      const threadId = "thread-plain-turns";
      const earlier = { ...answerIn(threadId), id: "earlier-answer", content: "Earlier." };
      holdMessages(threadId, [earlier]);
      render(<MessageBubble message={earlier} agentDisplayState={{ phase: "completed" }} />);
      // The view opened the thread with only the earlier answer in it, so the one that follows is new.
      recordOpenParagraphResponses(threadId, [earlier.id]);
      const live = render(
        <SubagentProviderScope threadId={threadId}>
          <NarrativeRow rowId="delta" item={{ type: "delta", text: "One.\n\nTwo.\n\nThree.\n\n" }} />
        </SubagentProviderScope>,
      );
      expect(shown(live.container)).toBe("One.");
      act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
      expect(shown(live.container)).toBe("One. Two.");
      act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
      expect(shown(live.container)).toBe("One. Two. Three.");
    });

    it("keeps both answers whole while the next turn streams narration first", async () => {
      vi.useFakeTimers();
      const threadId = "thread-two-turns";
      const first = { ...answerIn(threadId), id: "first-answer", sequence: 1 };
      const second = { ...answerIn(threadId), id: "second-answer", content: "Four.\n\nFive.\n\nSix.\n\n", sequence: 3 };
      const ask = (sequence: number) => ({ ...makeMessage("Again."), id: `ask-${sequence}`, thread_id: threadId, role: "user", sequence }) satisfies Message;
      const view = (answers: Message[], narration?: string) => (
        <>
          {answers.map((answer) => <MessageBubble key={answer.id} message={answer} agentDisplayState={{ phase: "completed" }} />)}
          {narration !== undefined && (
            <SubagentProviderScope threadId={threadId}><NarrationLine text={narration} isStreaming /></SubagentProviderScope>
          )}
        </>
      );
      const settle = async () => {
        for (const ms of [REVEAL_STEP_MS, REVEAL_STEP_MS, 280]) await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
      };
      holdMessages(threadId, [first]);
      watch(threadId);
      const { container, rerender } = render(view([first]));
      const responses = () => [...container.querySelectorAll<HTMLElement>('[data-testid="assistant-response-text"]')].map(shown);
      expect(responses()).toEqual(["One."]);
      await settle();
      expect(responses()).toEqual(["One. Two. Three."]);

      act(() => holdMessages(threadId, [first, ask(2)]));
      for (const narration of ["Looking again. ", "Looking again. Still looking. "]) {
        rerender(view([first], narration));
        expect(responses()).toEqual(["One. Two. Three."]);
        await settle();
        expect(responses()).toEqual(["One. Two. Three."]);
      }
      act(() => holdMessages(threadId, [first, ask(2), second]));
      rerender(view([first, second], "Looking again. Still looking. "));
      expect(responses()).toEqual(["One. Two. Three.", "Four."]);
      await settle();
      expect(responses()).toEqual(["One. Two. Three.", "Four. Five. Six."]);

      act(() => holdMessages(threadId, [first, ask(2), second, ask(4)]));
      rerender(view([first, second], "Once more. "));
      expect(responses()).toEqual(["One. Two. Three.", "Four. Five. Six."]);
      await settle();
      expect(responses()).toEqual(["One. Two. Three.", "Four. Five. Six."]);
    });

    it("shows the whole answer when the thread is not being watched", () => {
      const answer = answerIn("thread-whole-unwatched");
      holdMessages(answer.thread_id, [answer]);
      const { container } = render(<MessageBubble message={answer} agentDisplayState={{ phase: "completed" }} />);
      expect(shown(container)).toBe("One. Two. Three.");
    });

    it("shows an earlier answer whole when a later message follows it", () => {
      const answer = answerIn("thread-whole-earlier");
      holdMessages(answer.thread_id, [answer, { ...makeMessage("Next."), id: "next", thread_id: answer.thread_id }]);
      watch(answer.thread_id);
      const { container } = render(<MessageBubble message={answer} agentDisplayState={{ phase: "completed" }} />);
      expect(shown(container)).toBe("One. Two. Three.");
    });

    it("shows a saved answer in a watched thread at once when it mounts as history", () => {
      const answer = answerIn("thread-history-mount");
      holdMessages(answer.thread_id, [answer, { ...makeMessage("Next."), id: "next", thread_id: answer.thread_id }]);
      watch(answer.thread_id);
      const { container } = render(<MessageBubble message={answer} agentDisplayState={{ phase: "completed" }} />);
      expect(shown(container)).toBe("One. Two. Three.");
      expect(container.querySelector('[data-testid="markdown-content"]')?.getAttribute("data-entering") ?? "").toBe("");
    });

    it("keeps its markdown element once the last paragraph has faded in", async () => {
      vi.useFakeTimers();
      const answer = answerIn("thread-whole-settles");
      holdMessages(answer.thread_id, [answer]);
      watch(answer.thread_id);
      const { container } = render(<MessageBubble message={answer} agentDisplayState={{ phase: "completed" }} />);
      const markdown = container.querySelector('[data-testid="markdown-content"]')!;
      expect(shown(container)).toBe("One.");
      for (const ms of [REVEAL_STEP_MS, REVEAL_STEP_MS, 280]) await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
      expect(shown(container)).toBe("One. Two. Three.");
      // Settling reconciles the markdown the reveal built; a swap to a settled branch would replace the node.
      expect(container.querySelector('[data-testid="markdown-content"]')).toBe(markdown);
    });

    it("settles at once with reduced motion", async () => {
      vi.useFakeTimers();
      vi.stubGlobal("matchMedia", (query: string): MediaQueryList => ({
        matches: true, media: query, onchange: null,
        addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true,
      }));
      const answer = answerIn("thread-whole-reduced");
      holdMessages(answer.thread_id, [answer]);
      watch(answer.thread_id);
      const { container } = render(<MessageBubble message={answer} agentDisplayState={{ phase: "completed" }} />);
      const markdown = container.querySelector('[data-testid="markdown-content"]')!;
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(shown(container)).toBe("One. Two. Three.");
      expect(container.querySelector('[data-testid="markdown-content"]')).toBe(markdown);
      vi.unstubAllGlobals();
    });

    it("shows a finished answer at once when its message remounts", () => {
      vi.useFakeTimers();
      const answer = answerIn("thread-whole-remounts");
      holdMessages(answer.thread_id, [answer]);
      watch(answer.thread_id);
      const first = render(<MessageBubble message={answer} agentDisplayState={{ phase: "completed" }} />);
      for (const ms of [REVEAL_STEP_MS, REVEAL_STEP_MS, 280]) act(() => vi.advanceTimersByTime(ms));
      first.unmount();
      const second = render(<MessageBubble message={answer} agentDisplayState={{ phase: "completed" }} />);
      expect(shown(second.container)).toBe("One. Two. Three.");
    });

    it("shows the whole answer when its thread was left and entered again mid-reveal", () => {
      vi.useFakeTimers();
      const answer = answerIn("thread-whole-reentered");
      holdMessages(answer.thread_id, [answer]);
      const leave = watch(answer.thread_id);
      const first = render(<MessageBubble message={answer} agentDisplayState={{ phase: "completed" }} />);
      act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
      expect(shown(first.container)).toBe("One. Two.");
      first.unmount();
      leave();
      act(() => vi.advanceTimersByTime(200));
      const second = render(<MessageBubble message={answer} agentDisplayState={{ phase: "completed" }} />);
      expect(shown(second.container)).toBe("One. Two. Three.");
    });

    it("shows the whole answer once the thread was left", () => {
      vi.useFakeTimers();
      const answer = answerIn("thread-whole-left");
      holdMessages(answer.thread_id, [answer]);
      watch(answer.thread_id)();
      act(() => vi.advanceTimersByTime(1100));
      const { container } = render(<MessageBubble message={answer} agentDisplayState={{ phase: "completed" }} />);
      expect(shown(container)).toBe("One. Two. Three.");
    });
  });
});

it("settles the response text independently of a still-running native turn", async () => {
  const message = { ...makeMessage("Finished response"), role: "assistant" } satisfies Message;
  const { container, rerender } = render(<MessageBubble message={message} agentDisplayState={{ phase: "streaming" }} textIsStreaming />);
  expect(container).not.toHaveTextContent("Finished response");
  rerender(<MessageBubble message={message} agentDisplayState={{ phase: "streaming" }} textIsStreaming={false} />);
  await waitFor(() => expect(container).toHaveTextContent("Finished response"));
  expect(container.querySelector("[data-testid='assistant-response-text']")?.getAttribute("data-selected-text-eligible")).toBe("false");
  rerender(<MessageBubble message={message} agentDisplayState={{ phase: "completed" }} />);
  expect(container.querySelector("[data-testid='assistant-response-text']")?.getAttribute("data-selected-text-eligible")).toBe("true");
});
