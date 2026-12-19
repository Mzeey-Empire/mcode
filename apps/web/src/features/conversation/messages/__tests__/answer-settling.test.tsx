import type { AcceptedCanonicalAgentEventEnvelope } from "@mcode/contracts/compat/agent-model";
import type { AgentEvent } from "@mcode/contracts/events/agent-event";
import type { CanonicalAgentProgressFrame } from "@mcode/contracts/models/canonical-agent-progress";
import { act, cleanup, render } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockBackgroundCommand } from "@mcode/contracts/testing";
import { useBackgroundCommandStore } from "@/features/background-commands/backgroundCommandStore";
import { createMockMessage } from "@mcode/contracts/testing";
import { resetThreadStoreForTests, seedThreadRecord } from "@/stores/thread-store-test-utils";
import { useThreadStore } from "@/stores/threadStore";
import recording from "../../../../../../../fixtures/provider-recordings/8ce40024-3764-4688-9a25-e1632752abf4.mcrec.jsonl?raw";
import { TranscriptNarrativeRow } from "../TranscriptNarrativeRow";
import { isWorkFoldOpen } from "../transcript-narrative-items";
import { TranscriptItemRenderer } from "../timeline/TranscriptItemRenderer";
import { useMessageListData } from "../useMessageListData";
import { useMessageListItems } from "../useMessageListItems";
import { REVEAL_STEP_MS } from "../../narrative/paragraph-reveal";
import { SubagentProviderScope } from "../../narrative/subagent-provider";
import { claudeRecordingEvents } from "./claude-recording-events";

const THREAD = "answer-settling-thread";
const EPOCH = "00000000-0000-4000-8000-0000000000b1";

/** Renders the rows the way MessageList does, keyed by row key, so a changed element type shows as a remount. */
function Transcript({ openFold, anchored = true }: { openFold?: { current: ((key: string) => void) | undefined }; anchored?: boolean }) {
  const data = useMessageListData(THREAD);
  const [folds, setFolds] = useState<ReadonlySet<string>>(new Set());
  const toggle = (key: string) => setFolds((previous) => {
    const next = new Set(previous);
    if (!next.delete(key)) next.add(key);
    return next;
  });
  if (openFold) openFold.current = toggle;
  // In the app the canonical projection names the turn's messages; this harness has only the store, so it names them itself.
  // A turn that has not saved a message yet names none, so the answers of earlier turns stay settled.
  const currentTurnMessageIds = anchored ? data.messages.filter((message) => message.role === "assistant").map((message) => message.id) : [];
  const { items } = useMessageListItems({ ...data, currentTurnMessageIds, expandedFolds: folds, expandedGroups: new Set() });
  return (
    <>
      {items.map((item) => (
        <div key={item.key} data-row-key={item.key} data-row-type={item.type}>
          {item.type === "narrative-row" || item.type === "tool-row" ? (
            <TranscriptNarrativeRow row={item} threadId={THREAD} expanded={false} onToggle={() => {}} />
          ) : item.type === "fold-note" || item.type === "leading-content" || item.type === "after-first-user-content" ? null : (
            <TranscriptItemRenderer item={item} expanded={isWorkFoldOpen(item, folds)} onToggleGroup={toggle}
              currentTurnMessageIdByThread={data.currentTurnMessageIdByThread} threadId={THREAD} showParentAgentProvenance={false} />
          )}
        </div>
      ))}
    </>
  );
}

function send(event: AgentEvent): void {
  act(() => useThreadStore.getState().handleAgentEvent(event));
}

/** One frame: the store batches deltas on requestAnimationFrame, and the reveal paces on timers. */
async function frame(ms = 16): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

function answerText(container: HTMLElement): string {
  return container.querySelector('[data-testid="assistant-response-text"]')?.textContent ?? "";
}

/** Text of prose blocks that are narration lines, not the response. */
function narrationTexts(container: HTMLElement): string[] {
  return [...container.querySelectorAll<HTMLElement>("div.text-prose.text-ink")]
    .filter((element) => !element.closest('[data-testid="assistant-response-text"]'))
    .map((element) => element.textContent ?? "");
}

function settle(answer: string): void {
  send({ type: "message", threadId: THREAD, content: answer, tokens: null });
  send({ type: "turnComplete", threadId: THREAD, reason: "end_turn", costUsd: null, tokensIn: 0, tokensOut: 0 });
  if (useThreadStore.getState().records.get(THREAD)?.canonicalAgent.state.turns["answer-settling-turn"]) completeCanonicalTurn();
}

// The real markdown renderer loads lazily; load it once so streaming does not wait on the module graph under fake timers.
beforeAll(async () => { await import("@/components/chat/MarkdownContent"); });

beforeEach(() => {
  vi.useFakeTimers();
  resetThreadStoreForTests({ currentThreadId: THREAD });
  // Saved answers load their persisted narrative through the transport, which this test does not start.
  useThreadStore.setState({ loadNarrativeForMessage: async () => {} });
});

afterEach(() => {
  cleanup();
  // Unmounting the last row starts the countdown after which the thread counts as left, so the next test opens it fresh.
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
  resetThreadStoreForTests();
});

const EXECUTION = "00000000-0000-4000-8000-0000000000a1";

/**
 * The app learns a turn is running from two sources: the runtime snapshot that answers the send, and the
 * canonical turnStarted publication. Either can arrive first, and the live answer must hold one row key in both.
 */
type TurnStartOrder = "turnStarted first" | "snapshot first" | "canonical turn first";

const NOW = "2026-08-11T12:00:00.000Z";

/** The accepted frame that creates and starts the turn, as the server sends it before any text. */
function canonicalTurnFrame(startedAt = NOW): CanonicalAgentProgressFrame {
  const envelope = (sequence: number, payload: AcceptedCanonicalAgentEventEnvelope["payload"]): AcceptedCanonicalAgentEventEnvelope => ({
    eventId: `start:${sequence}`,
    routing: { threadId: THREAD, ...(payload.type === "thread.recorded" ? {} : { turnId: "answer-settling-turn" }), executionId: EXECUTION },
    sourceProviderId: "claude", sourceIdentities: [], acceptedSequence: sequence, serverTimestamps: { acceptedAt: NOW },
    payload, progressPosition: { epoch: EPOCH, sequence },
  });
  const events = [
    envelope(1, { type: "thread.recorded", thread: { id: THREAD, workspaceId: "workspace-1", rootThreadId: THREAD, providerId: "claude", providerIdentities: [],
      activityState: "Active", conversationRevision: 1, rosterRevision: 0, createdAt: NOW, updatedAt: NOW } }),
    envelope(2, { type: "turn.created", turn: { id: "answer-settling-turn", threadId: THREAD, status: "Pending", trigger: { kind: "user" }, permissionMode: "full",
      approvalReviewMode: "manual", approvalReviewReason: "manual-requested", attemptOf: null, providerIdentities: [], startedAt: null, providerStartedAt: null,
      ending: null, endedAt: null, createdAt: NOW, updatedAt: NOW } }),
    envelope(3, { type: "turn.started", startedAt }),
  ];
  return { phase: "accepted", threadId: THREAD, epoch: EPOCH, from: 0, through: events.length, events };
}

/** The canonical turn is the runtime's authority, so a turn it started ends only when it says so. */
function completeCanonicalTurn(): void {
  const completed: AcceptedCanonicalAgentEventEnvelope = {
    eventId: "start:4", routing: { threadId: THREAD, turnId: "answer-settling-turn", executionId: EXECUTION },
    sourceProviderId: "claude", sourceIdentities: [], acceptedSequence: 4, serverTimestamps: { acceptedAt: NOW },
    payload: { type: "turn.completed", endedAt: NOW }, progressPosition: { epoch: EPOCH, sequence: 4 },
  };
  act(() => useThreadStore.getState().handleCanonicalProgress({ phase: "accepted", threadId: THREAD, epoch: EPOCH, from: 3, through: 4, events: [completed] }));
}

function startTurn(order: TurnStartOrder): void {
  const snapshot = () => act(() => useThreadStore.getState().applyThreadRuntimeSnapshot({ threadId: THREAD, turnExecutionId: EXECUTION, phase: "running" }));
  if (order === "turnStarted first") {
    send({ type: "turnStarted", threadId: THREAD });
    snapshot();
    return;
  }
  if (order === "snapshot first") snapshot();
  // The canonical turn marks the thread running, so the turnStarted that follows has nothing left to start.
  else act(() => useThreadStore.getState().handleCanonicalProgress(canonicalTurnFrame()));
  send({ type: "turnStarted", threadId: THREAD, turnExecutionId: EXECUTION });
}

/** Streams a recorded turn in frames and returns the live header row and the response element it ends with. */
async function streamRecordedTurn(view: ReturnType<typeof render>, turn: ReturnType<typeof claudeRecordingEvents>, order: TurnStartOrder = "turnStarted first") {
  startTurn(order);
  await frame();
  const header = view.container.querySelector('[data-row-type="live-turn-header"]');
  expect(header).not.toBeNull();

  let longest = 0;
  let midStream = false;
  for (let start = 0; start < turn.stream.length; start += 6) {
    for (const event of turn.stream.slice(start, start + 6)) send(event);
    await frame();
    await frame(120);
    // The answer only grows: a collapse to its first heading is the bug where streamed text re-rendered as the final answer.
    const length = answerText(view.container).length;
    expect(length).toBeGreaterThanOrEqual(longest);
    longest = length;
    if (!midStream && answerText(view.container).includes("Reproducibility and Debugging")) {
      midStream = true;
      const response = view.container.querySelector('[data-testid="assistant-response-text"]')!;
      expect(response.querySelector("strong")?.textContent).toBe("Replay Fidelity");
      expect(response.querySelectorAll("p").length).toBeGreaterThanOrEqual(2);
      expect(narrationTexts(view.container).join(" ")).not.toContain("Replay fidelity refers");
    }
  }
  expect(midStream).toBe(true);
  return { header };
}

const textDelta = (delta: string, isFinalResponse?: boolean): AgentEvent => ({
  type: "textDelta", threadId: THREAD, delta, ...(isFinalResponse === undefined ? {} : { isFinalResponse }),
});
const boundary = (isFinalResponse: boolean): AgentEvent => ({ type: "assistantMessageBoundary", threadId: THREAD, isFinalResponse });

describe("answer settling", () => {
  it("keeps the live header counting from when the turn was sent once the server's later turn start arrives", async () => {
    const view = render(<Transcript />);
    startTurn("turnStarted first");
    await frame(3000);
    // The server stamps the start after the client sent it (a queue, the provider's startup, a replay releasing the event).
    act(() => useThreadStore.getState().handleCanonicalProgress(canonicalTurnFrame(new Date().toISOString())));
    send(textDelta("Replay fidelity is how closely a replay matches the recording."));
    await frame(200);
    // Taking the server's start when the answer began read "Working for 0s" three seconds into the turn.
    expect(view.getByTestId("work-fold").textContent).toBe("Working for 3s");
    await frame(2000);
    expect(view.getByTestId("work-fold").textContent).toBe("Working for 5s");
  });

  it.each<TurnStartOrder>(["turnStarted first", "snapshot first", "canonical turn first"])("settles the Claude text recording in the element it streamed in (%s)", async (order) => {
    const turn = claudeRecordingEvents(recording, THREAD);
    expect(turn.answer).toContain("**Replay Fidelity**");
    const view = render(<Transcript />);
    const { header } = await streamRecordedTurn(view, turn, order);

    const response = view.container.querySelector('[data-testid="assistant-response-text"]')!;
    const rowKey = response.closest("[data-row-key]")?.getAttribute("data-row-key");
    // The pending key is the fallback for a turn that has no response key yet; a row under it cannot be the saved answer's row.
    expect(rowKey).not.toMatch(/:pending$/);
    const firstParagraph = response.querySelector("p");
    const before = answerText(view.container);
    expect(firstParagraph).not.toBeNull();

    settle(turn.answer);
    // Right after settling, before any timer runs: the same elements, holding at least what was shown.
    expect(view.container.querySelector('[data-testid="assistant-response-text"]')).toBe(response);
    expect(response.querySelector("p")).toBe(firstParagraph);
    expect(answerText(view.container).length).toBeGreaterThanOrEqual(before.length);
    await frame(2000);
    expect(view.container.querySelector('[data-testid="assistant-response-text"]')).toBe(response);
    expect(response.querySelector("p")).toBe(firstParagraph);
    expect(response.closest("[data-row-key]")?.getAttribute("data-row-key")).toBe(rowKey);
    expect(answerText(view.container)).toContain("catching regressions and behavioral changes");

    // The recording has no reasoning and no tools, so there is nothing to open: its time takes the live header's row.
    expect(view.container.querySelector('[data-row-type="live-turn-header"]')).toBeNull();
    const settled = view.container.querySelector('[data-row-type="turn-meta-line"]');
    expect(settled).toBe(header);
    expect(settled?.textContent).toMatch(/^Worked( for \d+s)?$/);
    expect(view.queryAllByRole("button", { name: /^Worked/ })).toHaveLength(0);
  });

  it("folds a recorded turn's reasoning under Worked for, in the live header's row", async () => {
    const turn = claudeRecordingEvents(recording, THREAD, { thinking: "The user wants three paragraphs, starting with fidelity." });
    const view = render(<Transcript />);
    const { header } = await streamRecordedTurn(view, turn);
    const response = view.container.querySelector('[data-testid="assistant-response-text"]')!;

    // The reasoning folded when the answer began, so settling changes only the header's label.
    const rowTypes = () => [...view.container.querySelectorAll("[data-row-type]")].map((row) => row.getAttribute("data-row-type"));
    expect(rowTypes()).not.toContain("narrative-row");
    expect(view.container.textContent).not.toMatch(/Thought for/);
    const working = view.getByRole("button", { name: /^Working for/ });
    expect(working.closest("[data-row-key]")).toBe(header);
    expect(working.getAttribute("aria-expanded")).toBe("false");
    const answerRowBefore = response.closest("[data-row-key]");
    const rowsAboveAnswer = (row: Element | null) => { let count = 0; for (let node = row?.previousElementSibling; node; node = node.previousElementSibling) count += 1; return count; };
    const above = rowsAboveAnswer(answerRowBefore);

    settle(turn.answer);
    await frame(2000);
    expect(view.container.querySelector('[data-testid="assistant-response-text"]')).toBe(response);
    expect(rowsAboveAnswer(response.closest("[data-row-key]"))).toBe(above);
    const folds = view.getAllByRole("button", { name: /^Worked/ });
    expect(folds).toHaveLength(1);
    expect(folds[0]!.textContent).toMatch(/^Worked( for \d+s)?$/);
    expect(folds[0]!.getAttribute("aria-expanded")).toBe("false");
    expect(folds[0]!.closest("[data-row-key]")).toBe(header);
    expect(view.container.textContent).not.toMatch(/Thought for/);

    act(() => folds[0]!.click());
    expect(view.container.textContent).toMatch(/Thought for/);
  });

  it("keeps narration before a tool as one line above it, and settles the answer after it in place", async () => {
    const view = render(<Transcript />);
    send({ type: "turnStarted", threadId: THREAD });
    act(() => useThreadStore.getState().applyThreadRuntimeSnapshot({ threadId: THREAD, turnExecutionId: EXECUTION, phase: "running" }));
    send(textDelta("Let me read the file. "));
    send(textDelta("It is short."));
    await frame(1000);
    // Before any tool the text is the live answer, but a paragraph that is still being written shows nothing.
    expect(answerText(view.container)).toBe("");
    send(textDelta("\n\n"));
    await frame(1000);
    expect(answerText(view.container)).toContain("Let me read the file.");

    // The Claude mapper ends each assistant message with a boundary, then the tool call follows.
    send(boundary(false));
    send({ type: "toolUse", threadId: THREAD, toolCallId: "read-1", toolName: "Read", toolInput: { file_path: "a.ts" } });
    await frame(200);
    // The tool start demotes it to narration; it is not shown twice.
    expect(answerText(view.container)).toBe("");
    expect(view.container.textContent?.split("Let me read the file.").length).toBe(2);

    send({ type: "toolResult", threadId: THREAD, toolCallId: "read-1", output: "ok", isError: false });
    send(textDelta("## Result\n\nIt works.\n\nNothing else changed."));
    await frame(1000);
    const response = view.container.querySelector('[data-testid="assistant-response-text"]')!;
    expect(response.textContent).toContain("It works.");
    expect(response.textContent).not.toContain("Let me read the file.");
    expect(response.querySelector("h2")?.textContent).toBe("Result");

    send(boundary(true));
    settle("## Result\n\nIt works.\n\nNothing else changed.");
    await frame(2000);
    expect(view.container.querySelector('[data-testid="assistant-response-text"]')).toBe(response);
    expect(view.getAllByRole("button", { name: /^Worked/ })).toHaveLength(1);
    // The narration and tool now sit inside the collapsed fold.
    expect(view.container.textContent).not.toContain("Let me read the file.");
  });

  it("folds narration under the header when the post-tool text starts as the answer, with no provider boundaries", async () => {
    const view = render(<Transcript />);
    send({ type: "turnStarted", threadId: THREAD });
    act(() => useThreadStore.getState().applyThreadRuntimeSnapshot({ threadId: THREAD, turnExecutionId: EXECUTION, phase: "running" }));
    send(textDelta("Let me read the file. "));
    send(textDelta("It is short."));
    await frame(1000);
    // OpenCode and Copilot send neither a boundary nor a final-response flag around the tool.
    send({ type: "toolUse", threadId: THREAD, toolCallId: "read-1", toolName: "Read", toolInput: { file_path: "a.ts" } });
    send({ type: "toolResult", threadId: THREAD, toolCallId: "read-1", output: "ok", isError: false });
    send(textDelta("## Result\n\nIt works.\n\nNothing else changed."));
    await frame(1000);

    const response = view.container.querySelector('[data-testid="assistant-response-text"]')!;
    expect(response.textContent).toContain("It works.");
    expect(response.textContent).not.toContain("Let me read the file.");
    expect(response.querySelector("h2")?.textContent).toBe("Result");
    // The narration and the tool folded under the header when the answer began, so settling moves nothing above it.
    expect(view.container.textContent).not.toContain("Let me read the file.");
    const header = view.getByRole("button", { name: /^Working for/ });
    expect(header.getAttribute("aria-expanded")).toBe("false");
    act(() => header.click());
    expect(view.container.textContent?.split("Let me read the file.").length).toBe(2);
    act(() => header.click());
    const before = answerText(view.container);

    settle("## Result\n\nIt works.\n\nNothing else changed.");
    await frame(2000);
    expect(view.container.querySelector('[data-testid="assistant-response-text"]')).toBe(response);
    expect(answerText(view.container).length).toBeGreaterThanOrEqual(before.length);
    expect(response.querySelector("h2")?.textContent).toBe("Result");
  });

  it("settles an answer whose turn leaves a background command running in the element it streamed in", async () => {
    const view = render(<Transcript />);
    send({ type: "turnStarted", threadId: THREAD });
    act(() => useThreadStore.getState().applyThreadRuntimeSnapshot({ threadId: THREAD, turnExecutionId: EXECUTION, phase: "running" }));
    send({ type: "toolUse", threadId: THREAD, toolCallId: "bg-1", toolName: "Bash", toolInput: { command: "sleep 50", run_in_background: true } });
    send({ type: "toolResult", threadId: THREAD, toolCallId: "bg-1", output: "started", isError: false });
    // The server lists the job as soon as it starts, long before the answer settles.
    act(() => useBackgroundCommandStore.setState({
      loads: new Map([[THREAD, { kind: "ready", commands: [createMockBackgroundCommand({ toolCallId: "bg-1", label: "sleep 50" })] }]]),
    }));
    send(textDelta("Background started.\n\nThe job runs on.", true));
    await frame(1000);
    const response = view.container.querySelector('[data-testid="assistant-response-text"]')!;
    const paragraph = response.querySelector("p");
    // The reveal holds the last paragraph back until the answer ends.
    expect(response.textContent).toContain("Background started.");
    expect(response.textContent).not.toContain("The job runs on.");
    expect(paragraph).not.toBeNull();
    // The job belongs to the group that appears after the answer settles, so the live answer does not move for it.
    expect(view.queryByRole("region", { name: "Still running" })).toBeNull();

    send(boundary(true));
    settle("Background started.\n\nThe job runs on.");
    // The turn settled while its job still runs: the group opens below the answer and the answer keeps its node.
    expect(view.container.querySelector('[data-testid="assistant-response-text"]')).toBe(response);
    expect(response.querySelector("p")).toBe(paragraph);
    await frame(2000);
    expect(view.container.querySelector('[data-testid="assistant-response-text"]')).toBe(response);
    expect(response.querySelector("p")).toBe(paragraph);
    expect(response.textContent?.replace(/\s+/g, " ")).toBe("Background started. The job runs on.");
    const group = view.getByRole("region", { name: "Still running" });
    expect(response.compareDocumentPosition(group) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(group.textContent).toContain("sleep 50");

    // The job ends later; the group leaves and the answer is still the same element.
    act(() => useBackgroundCommandStore.setState({
      loads: new Map([[THREAD, { kind: "ready", commands: [createMockBackgroundCommand({ toolCallId: "bg-1", label: "sleep 50", status: "completed" })] }]]),
    }));
    await frame(3000);
    expect(view.container.querySelector('[data-testid="assistant-response-text"]')).toBe(response);
    expect(response.querySelector("p")).toBe(paragraph);
  });

  // The finished tile closing a commit after the answer painted slid the answer's first lines up by the tile's height.
  it("closes a finished Still running tile in the render where the next answer first shows", async () => {
    const view = render(<Transcript anchored={false} />);
    const command = (status: "running" | "completed") => act(() => useBackgroundCommandStore.setState({
      loads: new Map([[THREAD, { kind: "ready", commands: [createMockBackgroundCommand({ toolCallId: "bg-1", label: "sleep 50", status })] }]]),
    }));
    send({ type: "turnStarted", threadId: THREAD });
    act(() => useThreadStore.getState().applyThreadRuntimeSnapshot({ threadId: THREAD, turnExecutionId: EXECUTION, phase: "running" }));
    send({ type: "toolUse", threadId: THREAD, toolCallId: "bg-1", toolName: "Bash", toolInput: { command: "sleep 50", run_in_background: true } });
    send({ type: "toolResult", threadId: THREAD, toolCallId: "bg-1", output: "started", isError: false });
    command("running");
    send(textDelta("Background started.\n\nThe job runs on.", true));
    await frame(1000);
    send(boundary(true));
    settle("Background started.\n\nThe job runs on.");
    await frame(2000);
    expect(view.getByRole("region", { name: "Still running" })).not.toBeNull();

    // The job ends and its tile reads Finished for a beat, then a continuation turn starts to answer.
    command("completed");
    await frame(200);
    expect(view.getByRole("region", { name: "Still running" }).querySelector("[data-tile]")?.getAttribute("data-exit")).toBeNull();
    send({ type: "turnStarted", threadId: THREAD });
    await frame(50);

    // Each batch of DOM changes is one commit's result: the first one that holds the answer must already have the tile shut.
    const seen: (string | null | undefined)[] = [];
    const observer = new MutationObserver(() => {
      if (view.container.querySelector('[data-testid="assistant-response-text"]') === null) return;
      seen.push(view.queryByRole("region", { name: "Still running" })?.querySelector("[data-tile]")?.getAttribute("data-exit"));
    });
    observer.observe(view.container, { childList: true, subtree: true, attributes: true });
    send(textDelta("The continuation answer lands here.\n\n", true));
    await frame(1000);
    observer.disconnect();

    expect(seen.length).toBeGreaterThan(0);
    // Gone (no region) or cut (shut, with no beat left to run); never open or fading under the answer.
    expect(seen[0] === undefined || seen[0] === "cut").toBe(true);
  });

  it("shows Codex commentary as narration and its final answer as the response", async () => {
    const view = render(<Transcript />);
    send({ type: "turnStarted", threadId: THREAD });
    act(() => useThreadStore.getState().applyThreadRuntimeSnapshot({ threadId: THREAD, turnExecutionId: EXECUTION, phase: "running" }));
    send(textDelta("Checking the repo.", false));
    send(boundary(false));
    await frame(400);
    expect(answerText(view.container)).not.toContain("Checking the repo.");
    expect(view.container.textContent?.split("Checking the repo.").length).toBe(2);

    send(textDelta("The fix is in place.\n\n", true));
    send(textDelta("Nothing else changed.", true));
    await frame(1000);
    const response = view.container.querySelector('[data-testid="assistant-response-text"]')!;
    expect(response.textContent).toContain("The fix is in place.");
    expect(response.textContent).not.toContain("Nothing else changed.");
    const paragraph = response.querySelector("p");
    expect(paragraph).not.toBeNull();

    // The final boundary gives the answer a thread id and chat highlighting; that must not rebuild its paragraphs.
    send(boundary(true));
    await frame(50);
    expect(response.querySelector("p")).toBe(paragraph);
    settle("The fix is in place.\n\nNothing else changed.");
    expect(response.querySelector("p")).toBe(paragraph);
    await frame(2000);
    expect(view.container.querySelector('[data-testid="assistant-response-text"]')).toBe(response);
    expect(response.querySelector("p")).toBe(paragraph);
    expect(answerText(view.container).replace(/\s+/g, " ")).toBe("The fix is in place. Nothing else changed.");
  });

  // The first answer of a thread has no narration or earlier answer before it, so no row of the thread exists when its first
  // delta lands: only the conversation view is there to say the thread was open, and this client is watching.
  it("reveals the first answer of an empty thread one block per step, even when its first delta holds whole paragraphs", async () => {
    const view = render(<Transcript />);
    await frame(1000);
    startTurn("turnStarted first");
    await frame();
    send(textDelta("One.\n\nTwo.\n\nThree.\n\nFour"));
    await frame();
    const paragraphs = () => [...view.container.querySelectorAll('[data-testid="assistant-response-text"] p')];
    const entering = () => paragraphs().filter((paragraph) => paragraph.classList.contains("animate-block-reveal")).map((paragraph) => paragraph.textContent);
    expect(paragraphs().map((paragraph) => paragraph.textContent)).toEqual(["One."]);
    expect(entering()).toEqual(["One."]);
    await frame(REVEAL_STEP_MS);
    expect(paragraphs().map((paragraph) => paragraph.textContent)).toEqual(["One.", "Two."]);
    await frame(REVEAL_STEP_MS);
    expect(paragraphs().map((paragraph) => paragraph.textContent)).toEqual(["One.", "Two.", "Three."]);
    // The paragraph still being written is not shown until the turn ends, and then it enters like the others.
    await frame(1000);
    expect(answerText(view.container)).not.toContain("Four");
    settle("One.\n\nTwo.\n\nThree.\n\nFour");
    await frame(REVEAL_STEP_MS);
    expect(answerText(view.container)).toContain("Four");
    expect(entering()).toContain("Four");
  });

  // A replay releases its first answer the moment the thread opens. What marks it as new is that no answer existed
  // when the thread opened, not how long the thread has been open.
  it("reveals a first answer that arrives in the instant the thread opens, one block per step", async () => {
    const view = render(<Transcript />);
    startTurn("turnStarted first");
    send(textDelta("One.\n\nTwo.\n\nThree.\n\nFour"));
    await frame();
    const paragraphs = () => [...view.container.querySelectorAll('[data-testid="assistant-response-text"] p')].map((paragraph) => paragraph.textContent);
    expect(paragraphs()).toEqual(["One."]);
    await frame(REVEAL_STEP_MS);
    expect(paragraphs()).toEqual(["One.", "Two."]);
  });

  // Saved narration reaches the store when its fold's records load, which can be after the thread opened, so the keys the view
  // took at opening never name it. It is still saved text: nothing here watched it arrive.
  it("shows the narration of an older turn whole when its work fold is opened after the thread mounted", async () => {
    const asked = createMockMessage({ id: "older-ask", thread_id: THREAD, role: "user", content: "Look into it", sequence: 1 });
    const answered = createMockMessage({ id: "older-answer", thread_id: THREAD, role: "assistant", content: "All done.", sequence: 2 });
    act(() => useThreadStore.setState({ records: seedThreadRecord(THREAD, { messages: [asked, answered] }) }));
    const openFold: { current: ((key: string) => void) | undefined } = { current: undefined };
    const view = render(
      <SubagentProviderScope threadId={THREAD}>
        <Transcript openFold={openFold} anchored={false} />
      </SubagentProviderScope>,
    );
    await frame(1000);
    const thought = { id: "older-note", message_id: "older-answer", text: "Checked the files.\n\nFound the cause.\n\nFixed it.", started_at: NOW, ended_at: NOW, sort_order: 1 };
    act(() => useThreadStore.setState({ records: seedThreadRecord(THREAD, { narrativeByMessage: { "older-answer": { tools: [], hooks: [], approvals: [], thoughts: [thought] } } }) }));
    await frame();
    act(() => openFold.current?.("work-fold:older-answer"));
    await frame();
    const paragraphs = [...view.container.querySelectorAll("div.text-prose.text-ink > div")].map((paragraph) => paragraph.textContent);
    expect(paragraphs).toEqual(["Checked the files.", "Found the cause.", "Fixed it."]);
    expect(view.container.querySelector(".animate-block-reveal")).toBeNull();
  });
});
