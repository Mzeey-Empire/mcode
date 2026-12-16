import "reflect-metadata";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ThreadCompletionResult } from "@mcode/contracts/ws/methods";
import { CompletionHolds } from "../completion-holds.js";

afterEach(() => vi.useRealTimers());

describe("completion hold scope", () => {
  it("releases waiting timers on disposal and never commits their threads", async () => {
    vi.useFakeTimers();
    const holds = new CompletionHolds();
    const commit = vi.fn(async (): Promise<ThreadCompletionResult> => ({ ok: false, refusal: "running" }));
    const first = holds.complete("first", 3_000, commit);
    const second = holds.complete("second", 5_000, commit);
    expect(vi.getTimerCount()).toBe(2);

    await vi.advanceTimersByTimeAsync(2_900);
    holds.stop();

    expect(vi.getTimerCount()).toBe(0);
    await expect(first).resolves.toEqual({ ok: false, refusal: "cancelled" });
    await expect(second).resolves.toEqual({ ok: false, refusal: "cancelled" });
    await expect(holds.complete("late", 0, commit)).resolves.toEqual({ ok: false, refusal: "cancelled" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(commit).not.toHaveBeenCalled();
    holds.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("lets an admitted commit settle when disposal follows the timer", async () => {
    vi.useFakeTimers();
    const holds = new CompletionHolds();
    const committed = Promise.withResolvers<ThreadCompletionResult>();
    const commit = vi.fn(() => committed.promise);
    const pending = holds.complete("thread", 3_000, commit);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(commit).toHaveBeenCalledTimes(1);

    holds.stop();
    expect(holds.cancel("thread")).toBe(false);
    committed.resolve({ ok: false, refusal: "running" });

    await expect(pending).resolves.toEqual({ ok: false, refusal: "running" });
    expect(vi.getTimerCount()).toBe(0);
  });
});
