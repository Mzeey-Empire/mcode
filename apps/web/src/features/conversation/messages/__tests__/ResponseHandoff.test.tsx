import { createMockMessage } from "@mcode/contracts/testing";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { preloadMarkdownContent } from "@/components/chat/LazyMarkdownContent";
import { mockTransport } from "@/__tests__/mocks/transport";
import { createEmptyThreadRecord } from "@/stores/thread-record";
import { resetThreadStoreForTests } from "@/stores/thread-store-test-utils";
import type { Message } from "@/transport";
import { NarrativeRow } from "../../narrative/NarrativeRow";
import { ENTRANCE_MS, markParagraphThreadWatched, observeParagraphThread, REVEAL_STEP_MS } from "../../narrative/paragraph-reveal";
import { SubagentProviderScope } from "../../narrative/subagent-provider";
import { MessageBubble } from "../MessageBubble";

// These tests render the real markdown, because the entrance is a class and an animation delay on its elements.
vi.mock("@/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/transport")>()),
  getTransport: () => mockTransport,
}));

beforeAll(async () => {
  await preloadMarkdownContent();
});

let leaveThread: (() => void) | undefined;

afterEach(() => {
  cleanup();
  // Every test streams the same thread, so leave it and let its departure run: a reveal kept from the last test
  // would show this one's paragraphs as already entered.
  leaveThread?.();
  leaveThread = undefined;
  vi.runOnlyPendingTimers();
  resetThreadStoreForTests();
  vi.useRealTimers();
});

const THREAD = "handoff-thread";
const answer = createMockMessage({
  id: "handoff-answer", thread_id: THREAD, role: "assistant", content: "One.\n\nTwo.\n\nThree.\n\n",
  timestamp: new Date().toISOString(), attachments: [], cost_usd: null, tokens_used: null, sequence: 1,
}) satisfies Message;

// The same answer as the turn ends: its last paragraph has no blank line after it, so the live row holds it back until the turn completes.
const endedAnswer = { ...answer, id: "handoff-ended-answer", content: "One.\n\nTwo.\n\nThree." } satisfies Message;

const shown = (container: HTMLElement) => container.textContent?.replace(/\s+/g, " ").trim();
const entering = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>(".animate-block-reveal")];

/** The streaming row and the saved message share the response key, as they do when a turn settles. */
function streamAnswerLive(message: Message = answer) {
  resetThreadStoreForTests({ records: new Map([[THREAD, {
    ...createEmptyThreadRecord(), messages: [message], currentTurnResponseKey: "live-key", assistantResponseKeys: { [message.id]: "live-key" },
  }]]) });
  leaveThread = observeParagraphThread(THREAD);
  markParagraphThreadWatched(THREAD);
  return render(
    <SubagentProviderScope threadId={THREAD}>
      <NarrativeRow rowId="delta" item={{ type: "delta", text: message.content }} />
    </SubagentProviderScope>,
  );
}

/** Streams the three paragraphs and lets `afterLastMs` pass since the last one entered. */
function streamThenSwap(afterLastMs: number) {
  vi.useFakeTimers();
  const live = streamAnswerLive();
  // One act per step: each step's effect schedules the next one's timer.
  act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
  act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
  act(() => vi.advanceTimersByTime(afterLastMs));
  expect(shown(live.container)).toBe("One. Two. Three.");
  live.unmount();
  return render(<MessageBubble message={answer} agentDisplayState={{ phase: "completed" }} />);
}

describe("the saved answer taking over from the live row", () => {
  it("carries on the entrance of the last block, from where it had got to", () => {
    const saved = streamThenSwap(100);
    expect(shown(saved.container)).toBe("One. Two. Three.");
    // One and Two began more than an entrance ago and Three 100 ms ago: only Three is still entering.
    const [three, ...others] = entering(saved.container);
    expect(others).toEqual([]);
    expect(three?.textContent).toBe("Three.");
    // A negative delay starts the animation partway through, so the saved row does not start it over.
    expect(three?.getAttribute("style")).toBe(`animation-delay: -${100}ms;`);
  });

  it("lets that entrance play out and then drops it, without rebuilding the block", () => {
    const saved = streamThenSwap(100);
    const three = entering(saved.container)[0]!;
    act(() => vi.advanceTimersByTime(ENTRANCE_MS - 100));
    expect(entering(saved.container)).toEqual([]);
    expect(saved.container.querySelectorAll("p")[2]).toBe(three);
    expect(shown(saved.container)).toBe("One. Two. Three.");
  });

  it("enters nothing when a click ended the entrances before the saved row took over", () => {
    vi.useFakeTimers();
    const live = streamAnswerLive();
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    act(() => vi.advanceTimersByTime(100));
    expect(entering(live.container).map((node) => node.textContent)).toContain("Three.");
    fireEvent.click(live.container.querySelector("p")!);
    expect(entering(live.container)).toEqual([]);
    live.unmount();
    const saved = render(<MessageBubble message={answer} agentDisplayState={{ phase: "completed" }} />);
    expect(shown(saved.container)).toBe("One. Two. Three.");
    expect(entering(saved.container)).toEqual([]);
  });

  it("enters nothing when the last entrance had already played", () => {
    const saved = streamThenSwap(ENTRANCE_MS);
    expect(shown(saved.container)).toBe("One. Two. Three.");
    expect(entering(saved.container)).toEqual([]);
  });

  it("releases the paragraph the live row held back through the saved row, and enters it like the others", () => {
    vi.useFakeTimers();
    const live = streamAnswerLive(endedAnswer);
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    act(() => vi.advanceTimersByTime(ENTRANCE_MS));
    // The live row cannot tell that Three is finished, so it shows One and Two and stops.
    expect(shown(live.container)).toBe("One. Two.");
    live.unmount();
    const saved = render(<MessageBubble message={endedAnswer} agentDisplayState={{ phase: "completed" }} />);
    expect(shown(saved.container)).toBe("One. Two.");
    expect(entering(saved.container)).toEqual([]);
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    expect(shown(saved.container)).toBe("One. Two. Three.");
    expect(entering(saved.container).map((node) => node.textContent)).toEqual(["Three."]);
  });
});
