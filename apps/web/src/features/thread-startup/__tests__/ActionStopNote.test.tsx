import { mockTransport } from "@/__tests__/mocks/transport";
import { createMockMessage, createMockThread } from "@mcode/contracts/testing";
import type { StartupFix } from "@mcode/contracts/startup-fix";
import type { ActionStopMarker } from "@mcode/contracts/models/message";
import type { WorkspaceEnvironmentActionRun } from "@mcode/contracts/models/workspace-environment";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";

vi.mock("@/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/transport")>()),
  getTransport: () => mockTransport,
}));

import { MessageBubble } from "@/features/conversation/messages/MessageBubble";
import { createTranscriptItemProjector } from "@/features/conversation/messages/virtual-items";
import { useProjectActionStore } from "@/features/projects/environment/state/project-action-store";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { StartupFixParentLink } from "../StartupFixLinks";
import { useStartupFixStore } from "../state/startup-fix-store";
import { useTerminalStore } from "@/features/terminal";
import { createEmptyThreadRecord } from "@/stores/thread-record";
import { resetThreadStoreForTests } from "@/stores/thread-store-test-utils";
import { useThreadStore } from "@/stores/threadStore";
import { useToastStore } from "@/stores/toastStore";

const transport = {
  startStartupFix: vi.mocked(mockTransport.startStartupFix),
  stopStartupFix: vi.mocked(mockTransport.stopStartupFix),
  dismissActionStop: vi.mocked(mockTransport.dismissActionStop),
  restartWorkspaceAction: vi.mocked(mockTransport.restartWorkspaceAction),
};

const stop: ActionStopMarker = {
  actionId: "web",
  actionName: "web",
  runId: "run-web-1",
  exitCode: 1,
  startedAt: "2026-12-08T10:00:00.000Z",
  stoppedAt: "2026-12-08T10:04:12.000Z",
  causeLine: "error: Cannot find module './routes/health' from 'src/server.ts'",
  tail: "starting web\nerror: Cannot find module './routes/health' from 'src/server.ts'",
  dismissedAt: null,
};

function stopMessage(overrides: Partial<ActionStopMarker> = {}) {
  return createMockMessage({
    id: "action-stop:run-web-1",
    thread_id: "thread-1",
    role: "system",
    content: "web stopped",
    actionStop: { ...stop, ...overrides },
  });
}

function seedRun(overrides: Partial<WorkspaceEnvironmentActionRun> = {}): WorkspaceEnvironmentActionRun {
  const run: WorkspaceEnvironmentActionRun = {
    threadId: "thread-1",
    workspaceId: "workspace-1",
    actionId: "web",
    runId: "run-web-1",
    revision: 3,
    terminalSessionId: "pty-web",
    trigger: "startup",
    actionName: "web",
    status: "failed",
    snapshot: { platform: "linux", script: "bun run dev", checkoutPath: "/repo", terminal: null, environmentNames: [] },
    createdAt: stop.startedAt,
    startedAt: stop.startedAt,
    finishedAt: stop.stoppedAt,
    exitCode: 1,
    port: null,
    ...overrides,
  };
  useProjectActionStore.getState().applyRun(run);
  return run;
}

function renderNote(message = stopMessage()) {
  return render(<TooltipProvider><MessageBubble message={message} /></TooltipProvider>);
}

beforeEach(() => {
  resetThreadStoreForTests({ records: new Map([["thread-1", createEmptyThreadRecord()]]) });
  useProjectActionStore.setState({ runsByThread: {} });
  useToastStore.setState({ toasts: [] });
  useStartupFixStore.setState({ fixesById: {} });
  useWorkspaceStore.setState({ threads: [
    createMockThread({ id: "thread-1", title: "Add a /health route" }),
    createMockThread({ id: "fix-1", title: "Fix run: web" }),
  ] });
  vi.clearAllMocks();
});

afterEach(() => cleanup());

const T0 = Date.parse("2026-12-08T10:10:00.000Z");
const at = (seconds: number) => new Date(T0 + seconds * 1_000).toISOString();

function actionFix(overrides: Partial<StartupFix> = {}): StartupFix {
  return {
    fixId: "00000000-0000-4000-8000-0000000000a1",
    parentThreadId: "thread-1",
    fixThreadId: "fix-1",
    target: { kind: "action", actionId: "web", runId: "run-web-1" },
    state: "running",
    stopCause: null,
    followUp: null,
    createdAt: at(0),
    endedAt: null,
    revision: 1,
    ...overrides,
  };
}

function seedFix(overrides: Partial<StartupFix> = {}): StartupFix {
  const fix = actionFix(overrides);
  useStartupFixStore.getState().apply(fix);
  return fix;
}

describe("a stopped startup action in the timeline", () => {
  it("names the action, its exit code and how long it ran, the cause, and offers Restart and Dismiss", () => {
    renderNote();
    const note = screen.getByTestId("action-stop-note");
    expect(note).toHaveTextContent("web stopped");
    expect(note).toHaveTextContent("exit 1 · ran 4m 12s");
    expect(note).toHaveTextContent("error: Cannot find module './routes/health' from 'src/server.ts'");
    expect(screen.getByRole("button", { name: "Restart" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeEnabled();
  });

  it("keeps Dismiss with the title and the run caption below the error", () => {
    renderNote();
    const title = screen.getByText("stopped").parentElement;
    const cause = screen.getByText(stop.causeLine);
    const caption = screen.getByText("exit 1 · ran 4m 12s");
    expect(title).toContainElement(screen.getByRole("button", { name: "Dismiss" }));
    expect(title).not.toContainElement(screen.getByRole("button", { name: "Restart" }));
    expect(title).not.toContainElement(caption);
    expect(cause.nextElementSibling).toBe(caption);
  });

  it("reads only the time when the process died without an exit code", () => {
    renderNote(stopMessage({ exitCode: null }));
    expect(screen.getByTestId("action-stop-note")).toHaveTextContent("ran 4m 12s");
    expect(screen.getByTestId("action-stop-note")).not.toHaveTextContent("exit");
  });

  it("renders nothing once the note is dismissed", () => {
    renderNote(stopMessage({ dismissedAt: "2026-12-08T10:05:00.000Z" }));
    expect(screen.queryByTestId("action-stop-note")).toBeNull();
    expect(screen.queryByText(/stopped/)).toBeNull();
  });

  it("removes the rendered note when its cached transcript row receives a dismissed marker", () => {
    const projectTranscript = createTranscriptItemProjector();
    const message = stopMessage();
    const transcript = (nextMessage: typeof message) => (
      <TooltipProvider>
        {projectTranscript({ messages: [nextMessage], toolCalls: [], agentDisplayState: { phase: "completed" }, agentStartTime: undefined, streamingText: "" })
          .map((item) => item.type === "message" ? <MessageBubble key={item.key} message={item.message} /> : null)}
      </TooltipProvider>
    );
    const { rerender } = render(transcript(message));
    expect(screen.getByTestId("action-stop-note")).toHaveTextContent("web stopped");

    rerender(transcript({ ...message, actionStop: { ...stop, dismissedAt: "2026-12-08T10:05:00.000Z" } }));

    expect(screen.queryByTestId("action-stop-note")).toBeNull();
    expect(screen.queryByRole("button", { name: "Restart" })).toBeNull();
  });

  it("dismisses by thread and message id, and shows it pending until the call settles", async () => {
    let settle: () => void = () => undefined;
    transport.dismissActionStop.mockReturnValue(new Promise<void>((resolve) => { settle = resolve; }));
    renderNote();
    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(transport.dismissActionStop).toHaveBeenCalledWith("thread-1", "action-stop:run-web-1");
    expect(screen.getByRole("button", { name: "Restart" })).toBeDisabled();
    await act(async () => settle());
    await waitFor(() => expect(screen.getByRole("button", { name: "Restart" })).toBeEnabled());
  });

  it("binds Restart to the note's run and retires its actions when the server returns a successor", async () => {
    const next = { ...seedRun(), runId: "run-web-2", revision: 0, status: "running", createdAt: "2026-12-08T10:05:00.000Z", finishedAt: null, exitCode: null } satisfies WorkspaceEnvironmentActionRun;
    transport.restartWorkspaceAction.mockResolvedValue(next);
    renderNote();
    await userEvent.click(screen.getByRole("button", { name: "Restart" }));
    expect(transport.restartWorkspaceAction).toHaveBeenCalledWith("thread-1", "web", "run-web-1");
    await waitFor(() => expect(screen.queryByRole("button", { name: "Restart" })).toBeNull());
    expect(screen.queryByRole("button", { name: "Fix with agent" })).toBeNull();
    expect(screen.getByTestId("action-stop-note")).toHaveTextContent("web stopped");
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeEnabled();
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it("surfaces a failed restart as a toast and keeps the note", async () => {
    transport.restartWorkspaceAction.mockRejectedValue(new Error("terminal still closing"));
    renderNote();
    await userEvent.click(screen.getByRole("button", { name: "Restart" }));
    await waitFor(() => expect(useToastStore.getState().toasts).toEqual([
      expect.objectContaining({ kind: "failed", title: "Couldn't restart web. Try again.", meta: "terminal still closing" }),
    ]));
    expect(screen.getByTestId("action-stop-note")).toBeInTheDocument();
  });

  it("opens the run's terminal while it exists", async () => {
    seedRun();
    renderNote();
    await userEvent.click(screen.getByRole("button", { name: "Open terminal" }));
    expect(useTerminalStore.getState().activeTerminalByScope["thread-1"]).toBe("pty-web");
  });

  it("offers no Open terminal once the run's terminal is gone", () => {
    seedRun({ terminalSessionId: null });
    renderNote();
    expect(screen.queryByRole("button", { name: "Open terminal" })).toBeNull();
  });

  it("offers neither Restart nor Fix with agent after a running successor took over the action", () => {
    seedRun({ runId: "run-web-2", status: "running", finishedAt: null, exitCode: null });
    renderNote();
    expect(screen.queryByRole("button", { name: "Open terminal" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Restart" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Fix with agent" })).toBeNull();
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeEnabled();
  });
});

describe("Fix with agent on a stopped startup action", () => {
  it("is offered only while no Turn runs in the thread", () => {
    useThreadStore.setState({ runningThreadIds: new Set(["thread-1"]) });
    renderNote();
    expect(screen.queryByRole("button", { name: "Fix with agent" })).toBeNull();
    expect(screen.getByRole("button", { name: "Restart" })).toBeEnabled();
    act(() => useThreadStore.setState({ runningThreadIds: new Set() }));
    expect(screen.getByRole("button", { name: "Fix with agent" })).toBeEnabled();
  });

  it("starts the fix for this note's message and applies the fix it returns", async () => {
    transport.startStartupFix.mockImplementation(async () => seedFix());
    renderNote();
    await userEvent.click(screen.getByRole("button", { name: "Fix with agent" }));
    expect(transport.startStartupFix).toHaveBeenCalledWith({
      threadId: "thread-1",
      clientRequestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      target: { kind: "action", messageId: "action-stop:run-web-1" },
    });
    expect(await screen.findByTestId("action-fix-running")).toBeInTheDocument();
  });

  it("surfaces a server rejection as a toast and keeps the note", async () => {
    transport.startStartupFix.mockRejectedValue(new Error("STARTUP_FIX_TURN_RUNNING"));
    renderNote();
    await userEvent.click(screen.getByRole("button", { name: "Fix with agent" }));
    await waitFor(() => expect(useToastStore.getState().toasts).toEqual([
      expect.objectContaining({ kind: "failed", title: "Could not start the fix", meta: "STARTUP_FIX_TURN_RUNNING" }),
    ]));
    expect(screen.getByRole("button", { name: "Fix with agent" })).toBeEnabled();
  });

  it("is hidden while another fix of this thread runs", () => {
    seedFix({ fixId: "00000000-0000-4000-8000-0000000000a2", target: { kind: "setup", actionId: "install", attemptId: "attempt-1" } });
    renderNote();
    expect(screen.queryByRole("button", { name: "Fix with agent" })).toBeNull();
  });
});

describe("the note while its action fix runs", () => {
  it("reads Fixing web in the fix thread, with Stop fix in place of the actions", () => {
    seedFix();
    renderNote();
    const row = screen.getByTestId("action-fix-running");
    expect(row).toHaveTextContent("Fixing web in Fix run: web");
    expect(within(row).getByRole("link", { name: "Fix run: web" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Stop fix" })).toBeEnabled();
    for (const name of ["Fix with agent", "Restart", "Open terminal", "Dismiss"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
    expect(screen.queryByText(/Cannot find module/)).toBeNull();
  });

  it("stops the parent thread's fix from Stop fix", async () => {
    seedFix();
    transport.stopStartupFix.mockResolvedValue(actionFix({ state: "stopped", stopCause: "user", endedAt: at(8), revision: 2 }));
    renderNote();
    await userEvent.click(screen.getByRole("button", { name: "Stop fix" }));
    expect(transport.stopStartupFix).toHaveBeenCalledWith("thread-1");
    expect(await screen.findByTestId("startup-fix-outcome")).toHaveAttribute("data-state", "stopped");
  });

  it("is not changed by a fix for a different run of the action", () => {
    seedFix({ target: { kind: "action", actionId: "web", runId: "run-web-0" } });
    renderNote();
    expect(screen.queryByTestId("action-fix-running")).toBeNull();
    expect(screen.getByTestId("action-stop-note")).toHaveTextContent("web stopped");
    expect(screen.getByRole("button", { name: "Restart" })).toBeEnabled();
  });

  it("shows no outcome from a different run's finished fix", () => {
    seedFix({ target: { kind: "action", actionId: "web", runId: "run-web-0" }, state: "completed", endedAt: at(41), followUp: "done" });
    renderNote();
    expect(screen.queryByTestId("startup-fix-outcome")).toBeNull();
    expect(screen.getByRole("button", { name: "Fix with agent" })).toBeEnabled();
  });
});

describe("the outcome of an action fix on the note", () => {
  it("shows Fixed web in the fix thread and how long it took, and leaves the quiet actions", () => {
    seedRun();
    seedFix({ state: "completed", endedAt: at(41), followUp: "done" });
    renderNote();
    const outcome = screen.getByTestId("startup-fix-outcome");
    expect(outcome).toHaveAttribute("data-state", "completed");
    expect(outcome).toHaveTextContent("Fixed web in Fix run: web");
    expect(outcome).toHaveTextContent("41s");
    expect(screen.getByTestId("action-stop-note")).toHaveTextContent("web stopped");
    expect(screen.getByRole("button", { name: "Restart" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Open terminal" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Fix with agent" })).toBeNull();
  });

  it.each([
    ["failed", "Fix failed in Fix run: web"],
    ["stopped", "Fix stopped in Fix run: web"],
  ] as const)("shows %s and keeps every action, including another Fix with agent", (state, text) => {
    seedRun();
    seedFix({ state, endedAt: at(30), stopCause: state === "stopped" ? "user" : null });
    renderNote();
    expect(screen.getByTestId("startup-fix-outcome")).toHaveTextContent(text);
    for (const name of ["Fix with agent", "Restart", "Open terminal", "Dismiss"]) {
      expect(screen.getByRole("button", { name })).toBeEnabled();
    }
  });
});

describe("a fix thread made from an action fix", () => {
  it("links back to its parent, as a Setup fix thread does", () => {
    seedFix();
    render(<StartupFixParentLink threadId="fix-1" />);
    expect(screen.getByTestId("startup-fix-parent")).toHaveTextContent("From Add a /health route");
  });
});
