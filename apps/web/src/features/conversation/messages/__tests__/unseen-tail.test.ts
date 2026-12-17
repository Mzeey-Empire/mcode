import { describe, expect, it } from "vitest";
import { UnseenTailWatch, hasUnseenTail } from "../unseen-tail";

const SLACK = 8;
const seen = { key: "answer", height: 400 };

describe("hasUnseenTail", () => {
  it("has nothing unseen when the tail is what the reader last saw, as after opening a fold above it", () => {
    expect(hasUnseenTail(seen, { key: "answer", height: 400 }, SLACK)).toBe(false);
  });

  it("ignores row spacing that settles within the slack", () => {
    expect(hasUnseenTail(seen, { key: "answer", height: 404 }, SLACK)).toBe(false);
  });

  it("flags a tail row that streamed more text", () => {
    expect(hasUnseenTail(seen, { key: "answer", height: 520 }, SLACK)).toBe(true);
  });

  it("flags a row that arrived after the reader left the tail", () => {
    expect(hasUnseenTail(seen, { key: "footer", height: 24 }, SLACK)).toBe(true);
  });

  it("flags a transcript the reader never reached the end of", () => {
    expect(hasUnseenTail(null, { key: "answer", height: 400 }, SLACK)).toBe(true);
  });

  it("flags nothing in an empty transcript", () => {
    expect(hasUnseenTail(null, undefined, SLACK)).toBe(false);
  });
});

describe("UnseenTailWatch", () => {
  const answer = { key: "answer", height: 400 };

  it("stays caught up when a fold opens above a reader who was following the end", () => {
    const watch = new UnseenTailWatch(SLACK);
    expect(watch.caughtUp(answer, true, false)).toBe(true);
    // The fold pushes the answer below the viewport: no longer at the end, tail unchanged.
    expect(watch.caughtUp(answer, false, true)).toBe(true);
    expect(watch.caughtUp(answer, false, false)).toBe(true);
  });

  it("calls the reader behind once the tail streams more after they scroll away", () => {
    const watch = new UnseenTailWatch(SLACK);
    watch.caughtUp(answer, true, false);
    watch.caughtUp(answer, false, true);
    expect(watch.caughtUp({ key: "answer", height: 700 }, false, false)).toBe(false);
  });

  it("counts growth that landed before the first report of leaving the end as seen", () => {
    const watch = new UnseenTailWatch(SLACK);
    watch.caughtUp(answer, true, false);
    expect(watch.caughtUp({ key: "answer", height: 900 }, false, true)).toBe(true);
  });

  it("catches up again after the reader returns to the end", () => {
    const watch = new UnseenTailWatch(SLACK);
    watch.caughtUp(answer, true, false);
    watch.caughtUp(answer, false, true);
    expect(watch.caughtUp({ key: "footer", height: 24 }, false, false)).toBe(false);
    expect(watch.caughtUp({ key: "footer", height: 24 }, true, false)).toBe(true);
    expect(watch.caughtUp({ key: "footer", height: 24 }, false, false)).toBe(true);
  });

  it("shows the pill for a reader restored mid-thread who has not seen the end", () => {
    expect(new UnseenTailWatch(SLACK).caughtUp(answer, false, false)).toBe(false);
  });
});
