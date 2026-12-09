import "reflect-metadata";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockThread, createMockThreadAttention, createMockThreadPullRequest } from "@mcode/contracts/testing";
import { getDefaultSettings } from "@mcode/contracts/models/settings";
import type { ThreadPullRequestState } from "@mcode/contracts/models/thread-pull-request";
import { ThreadAutoCompleteService } from "../thread-auto-complete.js";

afterEach(() => vi.useRealTimers());

function fixture(read: () => Promise<ThreadPullRequestState>) {
  const thread = createMockThread({
    id: "thread", auto_complete_on_merge: true,
    pull_requests: [createMockThreadPullRequest({ state: "merged" }), createMockThreadPullRequest({ number: 43, state: "closed" })],
  });
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };
  const complete = vi.fn(async () => ({ ok: false, refusal: "running" as const }));
  const findById = vi.fn(() => thread);
  const service = new ThreadAutoCompleteService(
    {
      findById, listAutoCompleteCandidates: () => [thread],
      hasPendingPullRequestNotices: () => false, hasUnrepairedPullRequestLinks: () => false,
      onAutoCompleteOverrideChanged: (listener) => subscribe(() => listener(thread.id)),
    },
    {
      get: () => createMockThreadAttention({ threadId: thread.id }),
      onPublished: (listener) => subscribe(() => listener(thread.id)),
    },
    { complete, setAutoCompletionGuard: () => {} },
    { onChanged: (listener) => subscribe(() => listener(thread.id)) },
    { get: getDefaultSettings, on: (_event, listener) => subscribe(() => listener(getDefaultSettings())) },
    { read },
  );
  return { service, listeners, complete, findById };
}

describe("auto-completion scope", () => {
  it.each(["resolve", "reject"] as const)("unsubscribes and drops a late PR read that will %s", async (outcome) => {
    vi.useFakeTimers();
    const read = Promise.withResolvers<ThreadPullRequestState>();
    const requested = Promise.withResolvers<void>();
    const f = fixture(() => { requested.resolve(); return read.promise; });
    try {
      f.service.start();
      f.service.start();
      await requested.promise;
      expect(f.listeners.size).toBe(4);
      // Queue another evaluation behind the delayed read before stopping its owner.
      for (const listener of f.listeners) listener();
      f.service.dispose();
      expect(f.listeners.size).toBe(0);
      await f.service.evaluate("thread");
      if (outcome === "resolve") read.resolve("closed");
      else read.reject(new Error("GitHub unavailable"));
      await vi.advanceTimersByTimeAsync(120_000);
      expect(f.complete).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      const reads = f.findById.mock.calls.length;
      f.service.start();
      await f.service.evaluate("thread");
      expect(f.listeners.size).toBe(0);
      expect(f.findById).toHaveBeenCalledTimes(reads);
    } finally {
      f.service.dispose();
    }
  });

  it("releases a scheduled retry before it can read GitHub again", async () => {
    vi.useFakeTimers();
    const read = vi.fn(async (): Promise<ThreadPullRequestState> => { throw new Error("GitHub unavailable"); });
    const f = fixture(read);
    try {
      await f.service.evaluate("thread");
      // Flush Effect's scheduled fiber bookkeeping before counting the retry deadline.
      await vi.advanceTimersByTimeAsync(0);
      expect(read).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(1);
      f.service.dispose();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(read).toHaveBeenCalledTimes(1);
      expect(f.complete).not.toHaveBeenCalled();
    } finally {
      f.service.dispose();
    }
  });
});
