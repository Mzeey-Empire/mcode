// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { waitForWebPreviewIframe } from "../browserAutomationHostNavigation";

afterEach(() => {
  vi.useRealTimers();
});

describe("preview iframe navigation deadline", () => {
  it("releases the deadline when the request aborts and preserves its reason", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const reason = new Error("Navigation cancelled");
    const pending = waitForWebPreviewIframe("workspace", "thread", "tab", window.location.href, Date.now() + 50, controller.signal);
    expect(vi.getTimerCount()).toBe(1);

    controller.abort(reason);

    await expect(pending).rejects.toBe(reason);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects at the original deadline and releases the timer", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const pending = waitForWebPreviewIframe("workspace", "thread", "tab", window.location.href, Date.now() + 50, controller.signal);
    const rejected = expect(pending).rejects.toBeInstanceOf(Error);

    await vi.advanceTimersByTimeAsync(49);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);

    await rejected;
    expect(vi.getTimerCount()).toBe(0);
  });
});
