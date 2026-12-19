import { afterEach, describe, expect, it, vi } from "vitest";
import { isNewParagraphResponse, observeParagraphThread, recordOpenParagraphResponses } from "../paragraph-reveal";

afterEach(() => {
  vi.useRealTimers();
});

describe("which responses count as new in a thread", () => {
  it("counts none until the view that opened the thread says which responses existed", () => {
    const stop = observeParagraphThread("reveal-unrecorded");
    expect(isNewParagraphResponse("reveal-unrecorded", "answer")).toBe(false);
    stop();
  });

  it("counts a response that began after the thread opened, and not one that existed when it did", () => {
    const stop = observeParagraphThread("reveal-recorded");
    recordOpenParagraphResponses("reveal-recorded", ["earlier"]);
    expect(isNewParagraphResponse("reveal-recorded", "earlier")).toBe(false);
    expect(isNewParagraphResponse("reveal-recorded", "later")).toBe(true);
    stop();
  });

  it("takes only the first record of a visit, so a response that began since is not taken for history", () => {
    const stop = observeParagraphThread("reveal-first-record");
    recordOpenParagraphResponses("reveal-first-record", []);
    recordOpenParagraphResponses("reveal-first-record", ["later"]);
    expect(isNewParagraphResponse("reveal-first-record", "later")).toBe(true);
    stop();
  });

  it("counts nothing while no row of the thread is mounted", () => {
    expect(isNewParagraphResponse("reveal-nobody", "answer")).toBe(false);
  });

  it("starts over when the thread is opened again", () => {
    vi.useFakeTimers();
    const first = observeParagraphThread("reveal-reopened");
    recordOpenParagraphResponses("reveal-reopened", ["earlier"]);
    first();
    const second = observeParagraphThread("reveal-reopened");
    // The earlier visit's list does not describe this one, so nothing counts as new until the view records it.
    expect(isNewParagraphResponse("reveal-reopened", "later")).toBe(false);
    recordOpenParagraphResponses("reveal-reopened", ["earlier", "later"]);
    expect(isNewParagraphResponse("reveal-reopened", "later")).toBe(false);
    second();
    vi.runOnlyPendingTimers();
  });
});
