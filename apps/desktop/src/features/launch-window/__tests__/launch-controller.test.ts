import { afterEach, describe, expect, it, vi } from "vitest";
import { LaunchController, SHOW_CARD_DELAY_MS, SHOW_UNANSWERED_CARD_MS, SUMMARY_MIN_VISIBLE_MS } from "../launch-controller.js";

afterEach(() => vi.useRealTimers());
describe("launch controller", () => {
  it("ignores old work after retry, including completion that would cancel the new timer", () => {
    vi.useFakeTimers();
    const { controller, calls } = setup();
    controller.dispatch({ type: "spawned", startupId: "new" });
    controller.dispatch({ type: "work", startupId: "new", work: { kind: "working", stage: "saving", done: 0, total: 1 } });
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "working", stage: "checking", done: 9, total: 9 } });
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "done" } });
    vi.advanceTimersByTime(400);
    expect(controller.getState()).toEqual({ kind: "updating", stage: "saving", done: 0, total: 1 });
    expect(calls).toEqual(["hidden main", "card"]);
  });
  function setup(classification: "updated" | "same" | "fresh" = "updated") {
    const calls: string[] = [];
    const published: string[] = [];
    const controller = new LaunchController({ classification, createMain: (show) => calls.push(show ? "visible main" : "hidden main"), hideMain: () => calls.push("hide"), revealMain: () => calls.push("reveal"), writeVersion: () => calls.push("version"), showCard: () => calls.push("card"), closeCard: () => calls.push("close"), publish: (state) => published.push(state.kind), schedule: (callback, milliseconds) => { const timer = setTimeout(callback, milliseconds); return () => clearTimeout(timer); } });
    controller.dispatch({ type: "spawned", startupId: "a" });
    return { controller, calls, published };
  }
  it("releases the default unanswered-card timer when disposed before its deadline", async () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const controller = new LaunchController({ classification: "updated", createMain: (show) => calls.push(show ? "visible main" : "hidden main"), hideMain: () => calls.push("hide"), revealMain: () => calls.push("reveal"), writeVersion: () => calls.push("version"), showCard: () => calls.push("card"), closeCard: () => calls.push("close"), publish: (state) => calls.push(state.kind) });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(calls).toEqual(["hidden main"]);
    controller.dispose();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toEqual(["hidden main"]);
  });
  it("never flashes a card for a quick update and writes only when ready", () => {
    vi.useFakeTimers();
    const { controller, calls } = setup();
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "working", stage: "applying", done: 0, total: 1 } });
    vi.advanceTimersByTime(399);
    expect(calls).toEqual(["hidden main"]);
    controller.dispatch({ type: "ready" });
    vi.advanceTimersByTime(1000);
    controller.dispatch({ type: "ready" });
    expect(calls).toEqual(["hidden main", "version", "reveal", "close"]);
  });
  it("shows no card when the database finishes quickly but the server connects later", () => {
    vi.useFakeTimers();
    const { controller, calls } = setup();
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "working", stage: "applying", done: 0, total: 1 } });
    vi.advanceTimersByTime(100);
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "done" } });
    vi.advanceTimersByTime(SHOW_UNANSWERED_CARD_MS + 1);
    expect(calls).toEqual(["hidden main"]);
    controller.dispatch({ type: "ready" });
    expect(calls).toEqual(["hidden main", "version", "reveal", "close"]);
  });
  it("shows the summary of a fast repair at once and reveals main and closes the card together 2500 ms later", () => {
    vi.useFakeTimers();
    const { controller, calls, published } = setup();
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "working", stage: "repairing", done: 1, total: 3 } });
    vi.advanceTimersByTime(100);
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "done", pullRequestLinks: { repaired: 3, removed: 1 } } });
    expect(calls).toEqual(["hidden main", "card"]);
    controller.cardVisible();
    vi.advanceTimersByTime(50);
    controller.dispatch({ type: "ready" });
    // Revealing the hidden main window would raise it over the card, so it waits for the hold.
    expect(calls).toEqual(["hidden main", "card", "version"]);
    vi.advanceTimersByTime(SUMMARY_MIN_VISIBLE_MS - 50 - 1);
    expect(calls).toEqual(["hidden main", "card", "version"]);
    // The card fades out on "ready", so the summary stays readable only if that state is withheld.
    expect(published).not.toContain("ready");
    vi.advanceTimersByTime(1);
    expect(calls).toEqual(["hidden main", "card", "version", "reveal", "close"]);
    expect(published.at(-1)).toBe("ready");
    expect(vi.getTimerCount()).toBe(0);
  });
  it("shows a card that loads during the hold the summary, while the launch itself counts as ready", () => {
    vi.useFakeTimers();
    const { controller } = setup();
    const summary = { kind: "updated", pullRequestLinks: { repaired: 3, removed: 1 } };
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "working", stage: "repairing", done: 1, total: 3 } });
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "done", pullRequestLinks: { repaired: 3, removed: 1 } } });
    controller.cardVisible();
    controller.dispatch({ type: "ready" });
    expect(controller.getCardState()).toEqual(summary);
    // Closing the card during the hold must not quit the app: main is already revealed.
    expect(controller.isReady()).toBe(true);
    vi.advanceTimersByTime(SUMMARY_MIN_VISIBLE_MS - 1);
    expect(controller.getCardState()).toEqual(summary);
    vi.advanceTimersByTime(1);
    expect(controller.getCardState()).toEqual({ kind: "ready" });
  });
  it("keeps the summary of a slow repair for 2500 ms after it arrived, not after the card appeared", () => {
    vi.useFakeTimers();
    const { controller, calls } = setup();
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "working", stage: "repairing", done: 1, total: 3 } });
    vi.advanceTimersByTime(SHOW_CARD_DELAY_MS);
    controller.cardVisible();
    vi.advanceTimersByTime(1000);
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "done", pullRequestLinks: { repaired: 0, removed: 2 } } });
    vi.advanceTimersByTime(500);
    controller.dispatch({ type: "ready" });
    vi.advanceTimersByTime(SUMMARY_MIN_VISIBLE_MS - 500 - 1);
    expect(calls).toEqual(["hidden main", "card", "version"]);
    vi.advanceTimersByTime(1);
    expect(calls).toEqual(["hidden main", "card", "version", "reveal", "close"]);
  });
  it("closes the card right away when the server answers after the summary was already on screen long enough", () => {
    vi.useFakeTimers();
    const { controller, calls } = setup();
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "working", stage: "repairing", done: 1, total: 3 } });
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "done", pullRequestLinks: { repaired: 1, removed: 0 } } });
    controller.cardVisible();
    vi.advanceTimersByTime(SUMMARY_MIN_VISIBLE_MS + 1);
    controller.dispatch({ type: "ready" });
    expect(calls).toEqual(["hidden main", "card", "version", "reveal", "close"]);
  });
  it("drops the summary hold when the launch fails during it", () => {
    vi.useFakeTimers();
    const { controller, calls } = setup();
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "working", stage: "repairing", done: 1, total: 3 } });
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "done", pullRequestLinks: { repaired: 3, removed: 0 } } });
    controller.dispatch({ type: "failed", failure: { kind: "unexpected", message: "Server exited" } });
    expect(vi.getTimerCount()).toBe(0);
    expect(calls).toEqual(["hidden main", "card", "hide"]);
  });
  it.each([
    ["has no counts", undefined],
    ["reports no changed links", { repaired: 0, removed: 0 }],
  ] as const)("keeps the card hidden and adds no delay when the repair %s", (_name, pullRequestLinks) => {
    vi.useFakeTimers();
    const { controller, calls } = setup();
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "working", stage: "repairing", done: 1, total: 3 } });
    vi.advanceTimersByTime(100);
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "done", pullRequestLinks } });
    vi.advanceTimersByTime(SHOW_UNANSWERED_CARD_MS + 1);
    expect(calls).toEqual(["hidden main"]);
    controller.dispatch({ type: "ready" });
    expect(calls).toEqual(["hidden main", "version", "reveal", "close"]);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("shows the summary on a same launch, over the visible main window, until 2500 ms after the card is visible", () => {
    vi.useFakeTimers();
    const { controller, calls } = setup("same");
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "working", stage: "repairing", done: 1, total: 3 } });
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "done", pullRequestLinks: { repaired: 2, removed: 1 } } });
    expect(calls).toEqual(["visible main", "card"]);
    controller.cardVisible();
    controller.dispatch({ type: "ready" });
    vi.advanceTimersByTime(SUMMARY_MIN_VISIBLE_MS - 1);
    // Main was never hidden, so revealing it would raise it over the card.
    expect(calls).toEqual(["visible main", "card", "version"]);
    vi.advanceTimersByTime(1);
    expect(calls).toEqual(["visible main", "card", "version", "close"]);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("times the hold from when the card became visible, not from when it was created", () => {
    vi.useFakeTimers();
    const { controller, calls } = setup("same");
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "working", stage: "repairing", done: 1, total: 3 } });
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "done", pullRequestLinks: { repaired: 1, removed: 0 } } });
    controller.dispatch({ type: "ready" });
    vi.advanceTimersByTime(1000);
    controller.cardVisible();
    vi.advanceTimersByTime(SUMMARY_MIN_VISIBLE_MS - 1);
    expect(calls).toEqual(["visible main", "card", "version"]);
    vi.advanceTimersByTime(1);
    expect(calls).toEqual(["visible main", "card", "version", "close"]);
  });
  it("closes a card that never becomes visible 2500 ms after it was created", () => {
    vi.useFakeTimers();
    const { controller, calls } = setup("same");
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "working", stage: "repairing", done: 1, total: 3 } });
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "done", pullRequestLinks: { repaired: 1, removed: 0 } } });
    controller.dispatch({ type: "ready" });
    vi.advanceTimersByTime(SUMMARY_MIN_VISIBLE_MS - 1);
    expect(calls).toEqual(["visible main", "card", "version"]);
    vi.advanceTimersByTime(1);
    expect(calls).toEqual(["visible main", "card", "version", "close"]);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("lets a card that never becomes visible end its hold quietly while the server has not answered", () => {
    vi.useFakeTimers();
    const { controller, calls } = setup();
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "working", stage: "repairing", done: 1, total: 3 } });
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "done", pullRequestLinks: { repaired: 1, removed: 0 } } });
    vi.advanceTimersByTime(SUMMARY_MIN_VISIBLE_MS + 1);
    // Closing the card before the launch is ready would quit the app, so only the answer closes it.
    expect(calls).toEqual(["hidden main", "card"]);
    controller.dispatch({ type: "ready" });
    expect(calls).toEqual(["hidden main", "card", "version", "reveal", "close"]);
  });
  it("gives a card that paints after the unseen-card bound its full hold while the launch is still running", () => {
    vi.useFakeTimers();
    const { controller, calls, published } = setup();
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "working", stage: "repairing", done: 1, total: 3 } });
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "done", pullRequestLinks: { repaired: 1, removed: 0 } } });
    vi.advanceTimersByTime(3000);
    controller.cardVisible();
    vi.advanceTimersByTime(100);
    controller.dispatch({ type: "ready" });
    vi.advanceTimersByTime(SUMMARY_MIN_VISIBLE_MS - 100 - 1);
    expect(calls).toEqual(["hidden main", "card", "version"]);
    expect(published).not.toContain("ready");
    expect(controller.getCardState().kind).toBe("updated");
    vi.advanceTimersByTime(1);
    expect(calls).toEqual(["hidden main", "card", "version", "reveal", "close"]);
    expect(published.at(-1)).toBe("ready");
    expect(vi.getTimerCount()).toBe(0);
  });
  it("closes a card that never painted at the bound when the launch is ready before it", () => {
    vi.useFakeTimers();
    const { controller, calls } = setup();
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "working", stage: "repairing", done: 1, total: 3 } });
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "done", pullRequestLinks: { repaired: 1, removed: 0 } } });
    vi.advanceTimersByTime(1000);
    controller.dispatch({ type: "ready" });
    vi.advanceTimersByTime(SUMMARY_MIN_VISIBLE_MS - 1000 - 1);
    expect(calls).toEqual(["hidden main", "card", "version"]);
    vi.advanceTimersByTime(1);
    expect(calls).toEqual(["hidden main", "card", "version", "reveal", "close"]);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("closes a card that never painted at ready when the launch is ready after the bound", () => {
    vi.useFakeTimers();
    const { controller, calls, published } = setup();
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "working", stage: "repairing", done: 1, total: 3 } });
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "done", pullRequestLinks: { repaired: 1, removed: 0 } } });
    vi.advanceTimersByTime(4000);
    expect(calls).toEqual(["hidden main", "card"]);
    controller.dispatch({ type: "ready" });
    expect(calls).toEqual(["hidden main", "card", "version", "reveal", "close"]);
    expect(published.at(-1)).toBe("ready");
    expect(vi.getTimerCount()).toBe(0);
  });
  it("keeps main hidden until a visible hold ends on an updated launch whose server answers during it", () => {
    vi.useFakeTimers();
    const { controller, calls } = setup();
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "working", stage: "repairing", done: 1, total: 3 } });
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "done", pullRequestLinks: { repaired: 2, removed: 0 } } });
    controller.cardVisible();
    vi.advanceTimersByTime(1000);
    controller.dispatch({ type: "ready" });
    vi.advanceTimersByTime(SUMMARY_MIN_VISIBLE_MS - 1000 - 1);
    expect(calls.filter((call) => call === "reveal")).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(calls.slice(-2)).toEqual(["reveal", "close"]);
    expect(calls.filter((call) => call === "reveal")).toHaveLength(1);
  });
  it.each([
    ["has no counts", undefined],
    ["reports no changed links", { repaired: 0, removed: 0 }],
  ] as const)("keeps the card hidden on a same launch when the repair %s", (_name, pullRequestLinks) => {
    vi.useFakeTimers();
    const { controller, calls } = setup("same");
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "working", stage: "repairing", done: 1, total: 3 } });
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "done", pullRequestLinks } });
    vi.advanceTimersByTime(SHOW_UNANSWERED_CARD_MS + 1);
    controller.dispatch({ type: "ready" });
    expect(calls).toEqual(["visible main", "version", "close"]);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("shows no card after a no-work answer while the server connects later", () => {
    vi.useFakeTimers();
    const { controller, calls } = setup();
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "no-work" } });
    vi.advanceTimersByTime(SHOW_UNANSWERED_CARD_MS + 1);
    expect(calls).toEqual(["hidden main"]);
    controller.dispatch({ type: "ready" });
    expect(calls).toEqual(["hidden main", "version", "reveal", "close"]);
  });
  it("loads main hidden before work and reveals it only on completion", () => {
    vi.useFakeTimers();
    const { controller, calls } = setup();
    vi.advanceTimersByTime(1000);
    expect(calls).toEqual(["hidden main"]);
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "working", stage: "saving", done: 0, total: 2 } });
    vi.advanceTimersByTime(400);
    expect(calls).toEqual(["hidden main", "card"]);
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "done" } });
    expect(calls).toEqual(["hidden main", "card"]);
    controller.dispatch({ type: "ready" });
    expect(calls).toEqual(["hidden main", "card", "version", "reveal", "close"]);
  });
  it("shows the card when the server has not answered after 2 s, and only once", () => {
    vi.useFakeTimers();
    const { controller, calls } = setup();
    vi.advanceTimersByTime(1999);
    expect(calls).toEqual(["hidden main"]);
    vi.advanceTimersByTime(1);
    expect(calls).toEqual(["hidden main", "card"]);
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "working", stage: "applying", done: 0, total: 3 } });
    vi.advanceTimersByTime(1000);
    expect(calls).toEqual(["hidden main", "card"]);
  });
  it("does not show a second card when work already showed one", () => {
    vi.useFakeTimers();
    const { controller, calls } = setup();
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "working", stage: "applying", done: 0, total: 3 } });
    vi.advanceTimersByTime(3000);
    expect(calls).toEqual(["hidden main", "card"]);
    controller.dispatch({ type: "ready" });
    expect(calls).toEqual(["hidden main", "card", "version", "reveal", "close"]);
  });
  it.each(["same", "fresh"] as const)("opens %s immediately without recording success", (classification) => {
    const { calls, controller } = setup(classification);
    expect(calls).toEqual(["visible main"]);
    controller.dispatch({ type: "ready" });
    expect(calls).toEqual(["visible main", "version", "close"]);
  });
  it.each(["updated", "same", "fresh"] as const)("shows a %s launch failure immediately without recording success", (classification) => {
    vi.useFakeTimers();
    const { controller, calls } = setup(classification);
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "working", stage: "saving", done: 0, total: 1 } });
    controller.dispatch({ type: "failed", failure: { kind: "unexpected", message: "Server exited" } });
    expect(calls).toEqual([classification === "updated" ? "hidden main" : "visible main", "hide", "card"]);
    expect(vi.getTimerCount()).toBe(0);
    controller.dispatch({ type: "ready" });
    vi.advanceTimersByTime(3000);
    expect(calls).not.toContain("version");
    expect(calls).not.toContain("close");
    expect(controller.getState()).toEqual({ kind: "failed", fix: null, failure: { kind: "unexpected", message: "Server exited" } });
  });
  it.each(["no-work", "done"] as const)("can fail after database %s but before the server connects", (kind) => {
    vi.useFakeTimers();
    const { controller, calls } = setup();
    controller.dispatch({ type: "work", startupId: "a", work: { kind } });
    controller.dispatch({ type: "failed", failure: { kind: "unexpected", message: "Connection failed" } });
    expect(calls).toEqual(["hidden main", "hide", "card"]);
  });
  it("reveals main after retry reuses a server, ignoring work from the failed start", () => {
    vi.useFakeTimers();
    const { controller, calls } = setup();
    controller.dispatch({ type: "failed", failure: { kind: "unexpected", message: "Connection failed" } });
    controller.dispatch({ type: "retry" });
    expect(controller.getState()).toEqual({ kind: "starting" });
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "working", stage: "saving", done: 0, total: 4 } });
    expect(controller.getState()).toEqual({ kind: "starting" });
    expect(calls).toEqual(["hidden main", "hide", "card"]);
    controller.dispatch({ type: "ready" });
    expect(calls).toEqual(["hidden main", "hide", "card", "version", "reveal", "close"]);
  });
});
