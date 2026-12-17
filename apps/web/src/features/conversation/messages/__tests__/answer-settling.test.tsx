import type { AgentEvent } from "@mcode/contracts/events/agent-event";
import { act, cleanup, render } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resetThreadStoreForTests } from "@/stores/thread-store-test-utils";
import { useThreadStore } from "@/stores/threadStore";
import recording from "../../../../../../../fixtures/provider-recordings/8ce40024-3764-4688-9a25-e1632752abf4.mcrec.jsonl?raw";
import { TranscriptNarrativeRow } from "../TranscriptNarrativeRow";
import { isWorkFoldOpen } from "../transcript-narrative-items";
import { TranscriptItemRenderer } from "../timeline/TranscriptItemRenderer";
import { useMessageListData } from "../useMessageListData";
import { useMessageListItems } from "../useMessageListItems";
import { claudeRecordingEvents } from "./claude-recording-events";

const THREAD = "answer-settling-thread";

/** Renders the rows the way MessageList does, keyed by row key, so a changed element type shows as a remount. */
function Transcript({ openFold }: { openFold?: { current: ((key: string) => void) | undefined } }) {
  const data = useMessageListData(THREAD);
  const [folds, setFolds] = useState<ReadonlySet<string>>(new Set());
  const toggle = (key: string) => setFolds((previous) => {
    const next = new Set(previous);
    if (!next.delete(key)) next.add(key);
    return next;
  });
  if (openFold) openFold.current = toggle;
  // In the app the canonical projection names the turn's messages; this harness has only the store, so it names them itself.
  const currentTurnMessageIds = data.messages.filter((message) => message.role === "assistant").map((message) => message.id);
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
  vi.useRealTimers();
  resetThreadStoreForTests();
});

const EXECUTION = "answer-settling-execution";

/** Streams a recorded turn in frames and returns the live header row and the response element it ends with. */
async function streamRecordedTurn(view: ReturnType<typeof render>, turn: ReturnType<typeof claudeRecordingEvents>) {
  send({ type: "turnStarted", threadId: THREAD });
  act(() => useThreadStore.getState().applyThreadRuntimeSnapshot({ threadId: THREAD, turnExecutionId: EXECUTION, phase: "running" }));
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
  it("settles the Claude text recording in the element it streamed in", async () => {
    const turn = claudeRecordingEvents(recording, THREAD);
    expect(turn.answer).toContain("**Replay Fidelity**");
    const view = render(<Transcript />);
    const { header } = await streamRecordedTurn(view, turn);

    const response = view.container.querySelector('[data-testid="assistant-response-text"]')!;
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

    settle(turn.answer);
    await frame(2000);
    expect(view.container.querySelector('[data-testid="assistant-response-text"]')).toBe(response);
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
    // Before any tool, the text is the live answer.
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

  it("keeps narration above a tool and the post-tool text as the answer when the provider sends no boundaries", async () => {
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

    expect(view.container.textContent?.split("Let me read the file.").length).toBe(2);
    const response = view.container.querySelector('[data-testid="assistant-response-text"]')!;
    expect(response.textContent).toContain("It works.");
    expect(response.textContent).not.toContain("Let me read the file.");
    expect(response.querySelector("h2")?.textContent).toBe("Result");
    const before = answerText(view.container);

    settle("## Result\n\nIt works.\n\nNothing else changed.");
    await frame(2000);
    expect(view.container.querySelector('[data-testid="assistant-response-text"]')).toBe(response);
    expect(answerText(view.container).length).toBeGreaterThanOrEqual(before.length);
    expect(response.querySelector("h2")?.textContent).toBe("Result");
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

    send(textDelta("The fix is in place. ", true));
    send(textDelta("Nothing else changed.", true));
    await frame(1000);
    const response = view.container.querySelector('[data-testid="assistant-response-text"]')!;
    expect(response.textContent).toContain("The fix is in place.");
    const paragraph = response.querySelector("p");
    expect(paragraph).not.toBeNull();

    // The final boundary gives the answer a thread id and chat highlighting; that must not rebuild its paragraphs.
    send(boundary(true));
    await frame(50);
    expect(response.querySelector("p")).toBe(paragraph);
    settle("The fix is in place.");
    expect(response.querySelector("p")).toBe(paragraph);
    await frame(2000);
    expect(view.container.querySelector('[data-testid="assistant-response-text"]')).toBe(response);
    expect(response.querySelector("p")).toBe(paragraph);
    expect(answerText(view.container)).toBe("The fix is in place.");
  });
});
