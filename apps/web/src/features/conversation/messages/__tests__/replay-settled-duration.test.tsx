import { createMockMessage } from "@mcode/contracts/testing";
import type { ReplayStatus } from "@mcode/contracts/models/replay";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { ReplayClock } from "@/features/replay/replay-clock";
import { useDevThreadTools } from "@/stores/dev-thread-tools";
import { TranscriptItemRenderer } from "../timeline/TranscriptItemRenderer";
import { buildStableItems, type ChatVirtualItem } from "../virtual-items";

const THREAD = "replayed-thread";
const status = (offsetMs: number, playing = true): ReplayStatus => ({
  fixtureId: "fixture", title: "Recording", rootThreadId: THREAD, threadIds: [THREAD],
  generation: 1, cursor: 0, eventCount: 10, offsetMs, durationMs: 60_000, playing, speed: 1, loop: null, error: null,
});

/** The transport reads 0:07 when the turn ends, but wall time ran 37s because the replay sat paused. */
const TURN = { startedAt: 3_000, endedAt: 40_000, durationMs: 37_000 };

function installReplay(): void {
  const clock = new ReplayClock();
  clock.observe(status(0), 1_000);
  clock.observe(status(2_000), 3_000);
  clock.observe(status(2_000, false), 3_500);
  clock.observe(status(9_000), 40_000);
  useWorkspaceStore.setState({ activeThreadId: THREAD });
  useDevThreadTools.setState({ threads: new Map([[THREAD, {
    sidebarVisible: true, generation: 1, playing: true, position: 9_000,
    now: () => clock.now(), stamp: (wallMs) => clock.offsetAt(wallMs), reached: (wallMs) => clock.reached(wallMs), Toolbar: () => null, retryTurn: async () => {}, failure: { cause: null, retries: 0, failedAt: null },
  }]]) });
}

const rendered = (item: ChatVirtualItem) => (
  <TranscriptItemRenderer item={item} currentTurnMessageIdByThread={{}} threadId={THREAD} showParentAgentProvenance={false} />
);
const fold: ChatVirtualItem = { key: "work-fold:a", type: "work-fold", messageId: "a", messageContent: "Done", ...TURN };
const header: ChatVirtualItem = { key: "turn-meta-line:a", type: "turn-meta-line", messageId: "a", ...TURN };

afterEach(() => {
  cleanup();
  useDevThreadTools.setState({ threads: new Map(), projects: new Set() });
  useWorkspaceStore.setState({ activeThreadId: null });
});

describe("a settled turn's duration", () => {
  it.each([["fold", fold], ["header", header]])("reads the transport's clock in a replay for the %s", (_name, item) => {
    installReplay();
    const view = render(rendered(item));
    // Wall time says 37s; the transport moved from 0:02 to 0:09.
    expect(view.container.textContent).toContain("Worked for 7s");
  });

  it.each([["fold", fold], ["header", header]])("stays wall time outside a replay for the %s", (_name, item) => {
    const view = render(rendered(item));
    expect(view.container.textContent).toContain("Worked for 37s");
  });

  it("follows the transport when it seeks while the fold is on screen", () => {
    installReplay();
    const view = render(rendered(fold));
    expect(view.container.textContent).toContain("Worked for 7s");
    const clock = new ReplayClock();
    clock.observe(status(0), 1_000);
    clock.observe(status(2_000), 3_000);
    clock.observe(status(2_000, false), 3_500);
    clock.observe(status(5_000), 40_000);
    act(() => {
      useDevThreadTools.setState({ threads: new Map([[THREAD, {
        sidebarVisible: true, generation: 1, playing: false, position: 5_000,
        now: () => clock.now(), stamp: (wallMs) => clock.offsetAt(wallMs), reached: (wallMs) => clock.reached(wallMs), Toolbar: () => null, retryTurn: async () => {}, failure: { cause: null, retries: 0, failedAt: null },
      }]]) });
    });
    expect(view.container.textContent).toContain("Worked for 3s");
  });

  it("holds a settled turn's duration until the transport reports where it ended, then keeps it", () => {
    const clock = new ReplayClock();
    clock.observe(status(0), 1_000);
    clock.observe(status(2_000), 3_000);
    // The turn ends at wall 40_000, after the latest status, so its end position is still unknown.
    const publish = (position: number) => act(() => {
      useDevThreadTools.setState({ threads: new Map([[THREAD, {
        sidebarVisible: true, generation: 1, playing: true, position,
        now: () => clock.now(), stamp: (wallMs) => clock.offsetAt(wallMs), reached: (wallMs) => clock.reached(wallMs), Toolbar: () => null, retryTurn: async () => {}, failure: { cause: null, retries: 0, failedAt: null },
      }]]) });
    });
    useWorkspaceStore.setState({ activeThreadId: THREAD });
    publish(2_000);
    const view = render(rendered(fold));
    expect(view.container.textContent).not.toMatch(/Worked/);
    clock.observe(status(9_000), 40_500);
    publish(9_000);
    expect(view.container.textContent).toContain("Worked for 7s");
    // A later status moves the transport on, but not the turn's end.
    clock.observe(status(15_000), 46_500);
    publish(15_000);
    expect(view.container.textContent).toContain("Worked for 7s");
  });

  it.each([["fold", fold], ["header", header]])("keeps the live clock's words, never a bare Worked, until the end position arrives for the %s", (_name, item) => {
    const clock = new ReplayClock();
    clock.observe(status(0), 1_000);
    clock.observe(status(2_000), 3_000);
    const publish = (position: number) => act(() => {
      useDevThreadTools.setState({ threads: new Map([[THREAD, {
        sidebarVisible: true, generation: 1, playing: true, position,
        now: () => clock.now(), stamp: (wallMs) => clock.offsetAt(wallMs), reached: (wallMs) => clock.reached(wallMs), Toolbar: () => null, retryTurn: async () => {}, failure: { cause: null, retries: 0, failedAt: null },
      }]]) });
    });
    useWorkspaceStore.setState({ activeThreadId: THREAD });
    publish(2_000);
    const view = render(rendered(item));
    // The one change a reader sees is "Working" becoming "Worked for 7s".
    expect(view.container.textContent).toMatch(/^Working\b/);
    expect(view.container.textContent).not.toMatch(/^Worked\b/);
    clock.observe(status(9_000), 40_500);
    publish(9_000);
    expect(view.container.textContent).toBe("Worked for 7s");
  });

  it("carries the turn's bounds from its summary to the fold", () => {
    const message = createMockMessage({ id: "a", role: "assistant", thread_id: THREAD, content: "Done", sequence: 1 });
    const summaries = { a: { counts: { steps: 2, thoughts: 0, subagents: 0 }, ...TURN } };
    const records = { a: { approvals: [], hooks: [], tools: [], thoughts: [{
      id: "t", message_id: "a", text: "Thinking", started_at: "2026-01-01T00:00:00Z", ended_at: "2026-01-01T00:00:01Z", sort_order: 0,
    }] } };
    const items = buildStableItems([message], undefined, undefined, undefined, records, summaries);
    expect(items.find((item) => item.type === "work-fold")).toMatchObject({ durationMs: 37_000, startedAt: 3_000, endedAt: 40_000 });
  });
});
