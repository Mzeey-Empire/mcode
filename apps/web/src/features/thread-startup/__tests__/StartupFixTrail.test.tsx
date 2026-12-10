import { mockTransport } from "@/__tests__/mocks/transport";
import { createMockMessage, createMockThread } from "@mcode/contracts/testing";
import type { StartupFix } from "@mcode/contracts/startup-fix";
import type { ThreadStartup, ThreadStartupAction, ThreadStartupStep } from "@mcode/contracts/thread-startup";
import { act, cleanup, render, renderHook, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";

vi.mock("@/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/transport")>()),
  getTransport: () => mockTransport,
}));

import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { useConnectionStore } from "@/stores/connectionStore";
import { useToastStore } from "@/stores/toastStore";
import { StartupFixParentLink } from "../StartupFixLinks";
import { MessageBubble } from "@/features/conversation/messages/MessageBubble";
import { createEmptyThreadRecord } from "@/stores/thread-record";
import { resetThreadStoreForTests } from "@/stores/thread-store-test-utils";
import { useThreadStore } from "@/stores/threadStore";
import { readThreadRowState, useThreadRowState } from "@/features/thread-attention/thread-row-presentation";
import { StartupStepsTrail } from "../StartupStepsTrail";
import { useStartupFixStore } from "../state/startup-fix-store";
import { useThreadStartupStore } from "../state/thread-startup-store";

const T0 = "2026-09-02T12:00:00.000Z";
const at = (seconds: number) => new Date(Date.parse(T0) + seconds * 1_000).toISOString();
const failedAction: ThreadStartupAction = { actionId: "install", scriptHash: "a".repeat(64), runId: "run-1", outcome: "failed" };

function stoppedStartup(setup: ThreadStartupStep): ThreadStartup {
  return {
    startupId: "00000000-0000-4000-8000-000000000001",
    failureSeenAt: null,
    workspaceId: "workspace-1",
    kind: "managed-worktree",
    state: "blocked",
    phase: "setup",
    steps: [{ phase: "thread", state: "completed" }, setup, { phase: "agent", state: "pending" }],
    transcript: [],
    cancellation: "none",
    revision: 1,
    threadId: "thread-1",
    createdAt: T0,
    updatedAt: T0,
    block: { code: "SETUP_FAILED", message: "Project Setup did not complete successfully", actions: ["retry", "continue"], detail: "error: lockfile had changes" },
  };
}

const failedSetup = () => stoppedStartup({
  phase: "setup", state: "blocked", startedAt: at(2), endedAt: at(8),
  detail: { phase: "setup", actions: [failedAction], exitCode: 1 },
});

function fix(overrides: Partial<StartupFix> = {}): StartupFix {
  return {
    fixId: "00000000-0000-4000-8000-0000000000f1",
    parentThreadId: "thread-1",
    fixThreadId: "fix-1",
    target: { kind: "setup", actionId: "install", attemptId: "attempt-1" },
    state: "running",
    stopCause: null,
    followUp: null,
    createdAt: at(8),
    endedAt: null,
    revision: 1,
    ...overrides,
  };
}

function seedThreads() {
  useWorkspaceStore.setState({
    threads: [
      createMockThread({ id: "thread-1", title: "Add a /health route" }),
      createMockThread({ id: "fix-1", title: "Fix setup: install" }),
    ],
  });
}

function renderTrail(startup: ThreadStartup) {
  return render(<TooltipProvider><StartupStepsTrail startup={startup} kind="managed-worktree" /></TooltipProvider>);
}

function actionNames(): (string | null)[] {
  return within(screen.getByTestId("startup-actions")).getAllByRole("button").map((button) => button.textContent);
}

describe("fix thread links in the startup trail", () => {
  beforeEach(() => {
    seedThreads();
    vi.mocked(mockTransport.listWorkspaceActionRuns).mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
    resetThreadStoreForTests();
    vi.mocked(mockTransport.startStartupFix).mockReset();
    vi.mocked(mockTransport.stopStartupFix).mockReset();
    useStartupFixStore.setState({ fixesById: {} });
    useThreadStartupStore.setState({ recordsByStartupId: {}, startupIdByThreadId: {} });
    useWorkspaceStore.setState({ threads: [] });
    useToastStore.setState({ toasts: [] });
    useConnectionStore.setState({ status: "connecting" });
  });

  it("starts a Setup fix with a request id that survives a retry of the same click", async () => {
    vi.mocked(mockTransport.startStartupFix)
      .mockRejectedValueOnce(new Error("socket closed"))
      .mockResolvedValueOnce(fix());
    renderTrail(failedSetup());

    await userEvent.click(screen.getByRole("button", { name: "Fix with agent" }));
    expect(useToastStore.getState().toasts).toMatchObject([{ title: "Could not start the fix", meta: "socket closed" }]);
    await userEvent.click(screen.getByRole("button", { name: "Fix with agent" }));

    const [first, second] = vi.mocked(mockTransport.startStartupFix).mock.calls.map(([input]) => input);
    expect(first).toMatchObject({ threadId: "thread-1", target: { kind: "setup" } });
    expect(first!.clientRequestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(second!.clientRequestId).toBe(first!.clientRequestId);
    expect(await screen.findByRole("link", { name: "Fix setup: install" })).toBeInTheDocument();
  });

  it("shows the running fix as a link and offers only Stop fix", async () => {
    act(() => useStartupFixStore.getState().apply(fix({ createdAt: new Date(Date.now() - 23_000).toISOString() })));
    const open = vi.fn();
    useWorkspaceStore.setState({ setActiveThread: open });
    renderTrail(failedSetup());

    expect(screen.getByTestId("startup-step-setup")).toHaveTextContent(/^Fixing setup in Fix setup: install2[3-5]s$/);
    expect(screen.getByTestId("startup-step-setup")).toHaveAttribute("data-tone", "live");
    expect(screen.getByRole("status")).toHaveTextContent("Fixing setup");
    expect(actionNames()).toEqual(["Continue without setup", "Stop fix"]);
    expect(screen.queryByTestId("startup-detail")).toBeNull();
    expect(screen.getByTestId("startup-step-agent")).toHaveAttribute("data-tone", "pending");

    await userEvent.click(screen.getByRole("link", { name: "Fix setup: install" }));
    expect(open).toHaveBeenCalledWith("fix-1");
  });

  it("stops the fix from Stop fix", async () => {
    act(() => useStartupFixStore.getState().apply(fix()));
    vi.mocked(mockTransport.stopStartupFix).mockResolvedValue(fix({ state: "stopped", stopCause: "user", revision: 2 }));
    renderTrail(failedSetup());

    await userEvent.click(screen.getByRole("button", { name: "Stop fix" }));

    expect(mockTransport.stopStartupFix).toHaveBeenCalledWith("thread-1");
    expect(await screen.findByRole("button", { name: "Fix with agent" })).toBeInTheDocument();
  });

  it("shows the parent's own Running state after Continue completes startup before the fix stop arrives", async () => {
    const startup = failedSetup();
    useThreadStartupStore.getState().apply(startup);
    useStartupFixStore.getState().apply(fix());
    const { result } = renderHook(() => useThreadRowState("thread-1"));
    renderTrail(startup);
    expect(result.current).toEqual({ kind: "setting-up", phase: "setup" });

    await userEvent.click(screen.getByRole("button", { name: "Continue without setup" }));

    expect(mockTransport.continueAutomaticSetup).toHaveBeenCalledWith("thread-1");
    expect(mockTransport.stopStartupFix).not.toHaveBeenCalled();

    const skipped: ThreadStartup = {
      ...startup, state: "running", phase: "agent", block: undefined, revision: 2,
      steps: [{ phase: "thread", state: "completed" },
        { phase: "setup", state: "skipped", detail: { phase: "setup", skipReason: "user-skipped" } },
        { phase: "agent", state: "running" }],
    };
    act(() => {
      useThreadStartupStore.getState().apply(skipped);
      useThreadStore.setState({ runningThreadIds: new Set(["thread-1"]) });
    });
    // The parent's own turn is running, so it outranks the startup record that has not completed yet.
    expect(result.current).toEqual({ kind: "running" });
    act(() => useThreadStartupStore.getState().apply({
      ...skipped, state: "completed", revision: 3,
      steps: skipped.steps.map((step) => step.phase === "agent" ? { ...step, state: "completed" } : step),
    }));
    expect(result.current).toEqual({ kind: "running" });
    expect(readThreadRowState("thread-1")).toEqual({ kind: "running" });
    act(() => useStartupFixStore.getState().apply(fix({ state: "stopped", endedAt: at(30), stopCause: "user", revision: 2 })));
    expect(result.current).toEqual({ kind: "running" });
  });

  it.each(["stopped", "failed", "completed"] as const)("shows the failed Setup step and its actions again after a %s fix", (state) => {
    act(() => useStartupFixStore.getState().apply(fix()));
    renderTrail(failedSetup());
    expect(actionNames()).toEqual(["Continue without setup", "Stop fix"]);

    act(() => useStartupFixStore.getState().apply(fix({ state, revision: 2, endedAt: at(30) })));

    expect(screen.getByTestId("startup-step-setup")).toHaveAttribute("data-tone", "failed");
    expect(screen.getByTestId("startup-step-setup")).toHaveTextContent("Setup failed");
    expect(screen.getByTestId("startup-detail")).toHaveTextContent("error: lockfile had changes");
    expect(within(screen.getByTestId("startup-trail")).getAllByRole("button").map((button) => button.textContent))
      .toEqual(["Show output", "Fix with agent", "Continue without setup", "Retry setup"]);
  });

  describe("the fix outcome above the Setup step", () => {
    const outcome = () => screen.getByTestId("startup-fix-outcome");
    const ended = (state: "completed" | "failed" | "stopped", overrides: Partial<StartupFix> = {}) =>
      fix({ state, revision: 2, endedAt: at(49), followUp: state === "completed" ? "done" : null, ...overrides });
    const buttonNames = () => within(screen.getByTestId("startup-trail")).getAllByRole("button").map((button) => button.textContent);
    const rerunningSetup = (): ThreadStartup => ({
      ...stoppedStartup({ phase: "setup", state: "running", startedAt: at(49) }),
      state: "running",
      block: undefined,
    });

    it("shows Fixed setup in the fix duration and Rerunning setup while the server has not started the rerun", () => {
      act(() => useStartupFixStore.getState().apply(ended("completed", { followUp: "pending" })));
      renderTrail(failedSetup());

      expect(outcome()).toHaveTextContent(/^Fixed setup in Fix setup: install41s$/);
      expect(screen.getByRole("link", { name: "Fix setup: install" })).toBeInTheDocument();
      expect(outcome().compareDocumentPosition(screen.getByTestId("startup-step-setup")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(screen.getByTestId("startup-step-setup")).toHaveAttribute("data-tone", "live");
      expect(screen.getByTestId("startup-step-setup")).toHaveTextContent("Rerunning setup");
      expect(screen.getByRole("status")).toHaveTextContent("Rerunning setup");
      expect(screen.queryByTestId("startup-detail")).toBeNull();
      expect(screen.queryByRole("button", { name: "Fix with agent" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Retry setup" })).toBeNull();
    });

    it("keeps Fixed setup above the running Setup row once the rerun has started", () => {
      act(() => useStartupFixStore.getState().apply(ended("completed")));
      renderTrail(rerunningSetup());

      expect(outcome()).toHaveTextContent(/^Fixed setup in Fix setup: install41s$/);
      expect(screen.getByTestId("startup-step-setup")).toHaveAttribute("data-tone", "live");
      expect(screen.getByTestId("startup-step-setup")).toHaveTextContent("Rerunning setup");
      expect(screen.getByRole("status")).toHaveTextContent("Rerunning setup");
    });

    it.each([undefined, "failed", "stopped"] as const)("keeps Running setup for a manual retry after a %s fix", (state) => {
      if (state) act(() => useStartupFixStore.getState().apply(ended(state)));
      renderTrail(rerunningSetup());

      expect(screen.getByTestId("startup-step-setup")).toHaveTextContent(/^Running setup/);
      expect(screen.getByRole("status")).toHaveTextContent("Running setup");
    });

    it("returns the failed step and its three actions under Fixed setup when the rerun fails again", () => {
      act(() => useStartupFixStore.getState().apply(ended("completed")));
      renderTrail(failedSetup());

      expect(outcome()).toHaveTextContent("Fixed setup in Fix setup: install41s");
      expect(screen.getByTestId("startup-step-setup")).toHaveAttribute("data-tone", "failed");
      expect(screen.getByTestId("startup-detail")).toHaveTextContent("error: lockfile had changes");
      expect(buttonNames()).toEqual(["Show output", "Fix with agent", "Continue without setup", "Retry setup"]);
      expect(screen.getByRole("status")).toHaveTextContent("Setup failed");
      expect(screen.getByTestId("startup-trail")).not.toHaveTextContent(/attempt|again/i);
    });

    it("shows Fix failed and offers Fix with agent again", () => {
      act(() => useStartupFixStore.getState().apply(ended("failed", { endedAt: at(60) })));
      renderTrail(failedSetup());

      expect(outcome()).toHaveTextContent(/^Fix failed in Fix setup: install52s$/);
      expect(screen.getByTestId("startup-step-setup")).toHaveAttribute("data-tone", "failed");
      expect(screen.getByRole("status")).toHaveTextContent("Fix failed");
      expect(buttonNames()).toEqual(["Show output", "Fix with agent", "Continue without setup", "Retry setup"]);
    });

    it("shows Fix stopped quietly with the failed step and its actions", () => {
      act(() => useStartupFixStore.getState().apply(ended("stopped", { stopCause: "user", endedAt: at(27) })));
      renderTrail(failedSetup());

      expect(outcome()).toHaveTextContent(/^Fix stopped in Fix setup: install19s$/);
      expect(outcome().innerHTML).not.toContain("text-error");
      expect(outcome().innerHTML).not.toContain("text-ink");
      expect(screen.getByRole("status")).toHaveTextContent("Fix stopped");
      expect(buttonNames()).toContain("Fix with agent");
    });

    it("reports only the newest fix: a second running fix replaces the first one's outcome", () => {
      act(() => useStartupFixStore.getState().apply(ended("failed")));
      act(() => useStartupFixStore.getState().apply(fix({ fixId: "00000000-0000-4000-8000-0000000000f2", createdAt: at(70) })));
      renderTrail(failedSetup());

      expect(screen.queryByTestId("startup-fix-outcome")).toBeNull();
      expect(screen.getByTestId("startup-step-setup")).toHaveTextContent(/^Fixing setup/);
    });

    it("shows no outcome once startup completed or when Setup was skipped", () => {
      act(() => useStartupFixStore.getState().apply(ended("completed")));
      const { container } = renderTrail({ ...failedSetup(), state: "completed", block: undefined, steps: [{ phase: "thread", state: "completed" }, { phase: "setup", state: "completed" }, { phase: "agent", state: "completed" }] });
      expect(container).toBeEmptyDOMElement();
      cleanup();

      renderTrail({ ...failedSetup(), state: "running", phase: "agent", block: undefined, steps: [{ phase: "thread", state: "completed" }, { phase: "setup", state: "skipped" }, { phase: "agent", state: "running", startedAt: at(50) }] });
      expect(screen.queryByTestId("startup-fix-outcome")).toBeNull();
    });
  });

  it("links a fix thread back to its parent above only its first user bubble", async () => {
    act(() => useStartupFixStore.getState().apply(fix()));
    const open = vi.fn();
    useWorkspaceStore.setState({ setActiveThread: open });
    const first = createMockMessage({ id: "first", thread_id: "fix-1", role: "user", content: "Repair the setup" });
    const second = createMockMessage({ id: "second", thread_id: "fix-1", role: "user", content: "Try again" });
    resetThreadStoreForTests({ records: new Map([["fix-1", { ...createEmptyThreadRecord(), messages: [first, second] }]]) });
    const { container } = render(<TooltipProvider><MessageBubble message={first} /><MessageBubble message={second} /></TooltipProvider>);

    const parent = screen.getByTestId("startup-fix-parent");
    expect(parent).toHaveTextContent("From Add a /health route");
    const firstRow = container.querySelector('[data-message-id="first"]')!;
    const bubble = firstRow.querySelector("[data-selected-text-content]")!;
    expect(firstRow).toContainElement(parent);
    expect(parent.parentElement).toBe(firstRow);
    expect(bubble.parentElement).not.toContainElement(parent);
    expect(parent.compareDocumentPosition(bubble) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(container.querySelector('[data-message-id="second"]')).not.toContainElement(parent);
    expect(parent.closest("header")).toBeNull();
    await userEvent.click(screen.getByRole("link", { name: "Add a /health route" }));
    expect(open).toHaveBeenCalledWith("thread-1");
  });

  it("does not label a later user message while older history is unloaded", () => {
    act(() => useStartupFixStore.getState().apply(fix()));
    const message = createMockMessage({ thread_id: "fix-1", role: "user", content: "Try again" });
    resetThreadStoreForTests({ records: new Map([["fix-1", { ...createEmptyThreadRecord(), messages: [message], hasMoreMessages: true }]]) });
    render(<TooltipProvider><MessageBubble message={message} /></TooltipProvider>);
    expect(screen.queryByTestId("startup-fix-parent")).toBeNull();
  });

  it("draws no From link on a thread that no fix created", () => {
    act(() => useStartupFixStore.getState().apply(fix()));
    render(<StartupFixParentLink threadId="thread-1" />);
    expect(screen.queryByTestId("startup-fix-parent")).toBeNull();
  });

  it.each(["running", "completed"] as const)("keeps the %s fix thread's skipped setup and its reason visible", (state) => {
    renderTrail({
      ...failedSetup(),
      state,
      phase: "agent",
      block: undefined,
      threadId: "fix-1",
      steps: [
        { phase: "thread", state: "completed" },
        { phase: "worktree", state: "completed", detail: { phase: "worktree", mode: "opened", folderName: "mcode-3f2a", path: "/w/mcode-3f2a" } },
        { phase: "setup", state: "skipped", detail: { phase: "setup", skipReason: "fixing-setup" } },
        { phase: "agent", state, startedAt: at(2), endedAt: state === "completed" ? at(3) : undefined },
      ],
    });
    expect(screen.getByTestId("startup-step-worktree")).toHaveTextContent(/^Opened worktreemcode-3f2a$/);
    expect(screen.getByTestId("startup-step-setup")).toHaveTextContent(/^Skipped setup· fixing setup$/);
    expect(screen.getByTestId("startup-step-setup")).toHaveAttribute("data-tone", "skipped");
    expect(screen.getByTestId("startup-step-agent")).toHaveTextContent(state === "completed" ? /^Started thread/ : /^Starting thread/);
  });
});
