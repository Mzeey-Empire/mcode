import { mockTransport } from "@/__tests__/mocks/transport";
import { createMockMessage } from "@mcode/contracts/testing";
import type { ActionStopMarker } from "@mcode/contracts/models/message";
import type { WorkspaceEnvironmentActionRun } from "@mcode/contracts/models/workspace-environment";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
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
import { useTerminalStore } from "@/features/terminal";
import { createEmptyThreadRecord } from "@/stores/thread-record";
import { resetThreadStoreForTests } from "@/stores/thread-store-test-utils";
import { useToastStore } from "@/stores/toastStore";

const transport = {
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
  vi.clearAllMocks();
});

afterEach(() => cleanup());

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

  it("restarts that action on its thread and shows the new run", async () => {
    const next = seedRun({ runId: "run-web-2", revision: 0, status: "running", finishedAt: null, exitCode: null, terminalSessionId: "pty-web" });
    transport.restartWorkspaceAction.mockResolvedValue(next);
    renderNote();
    await userEvent.click(screen.getByRole("button", { name: "Restart" }));
    expect(transport.restartWorkspaceAction).toHaveBeenCalledWith("thread-1", "web");
    await waitFor(() => expect(screen.getByRole("button", { name: "Restart" })).toBeEnabled());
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

  it("offers no Open terminal after a newer run took over the action", () => {
    seedRun({ runId: "run-web-2", status: "running", finishedAt: null, exitCode: null });
    renderNote();
    expect(screen.queryByRole("button", { name: "Open terminal" })).toBeNull();
  });
});
