import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockOpen, mockWhich } = vi.hoisted(() => ({
  mockOpen: vi.fn(),
  mockWhich: vi.fn(),
}));

vi.mock("which", () => ({ default: mockWhich }));

import { warmCodexAppServer } from "../../private/codex/codex-app-server.js";

describe("warmCodexAppServer discovery budget", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("releases the discovery timer when its owner aborts and ignores a late executable", async () => {
    vi.useFakeTimers();
    let resolveDiscovery!: (path: string) => void;
    mockWhich.mockReturnValue(new Promise<string>((resolve) => { resolveDiscovery = resolve; }));
    const owner = new AbortController();
    const warmup = warmCodexAppServer("slow-codex", process.platform, mockOpen, 100, undefined, owner.signal);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);

    owner.abort();
    await expect(warmup).resolves.toEqual({ initialized: false });
    expect(vi.getTimerCount()).toBe(0);

    resolveDiscovery("/test/codex");
    await vi.advanceTimersByTimeAsync(100);
    expect(mockOpen).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("returns uninitialized without spawning when executable discovery exhausts the budget", async () => {
    vi.useFakeTimers();
    let rejectDiscovery!: (reason?: unknown) => void;
    mockWhich.mockReturnValue(
      new Promise<string>((_resolve, reject) => {
        rejectDiscovery = reject;
      }),
    );

    const warmup = warmCodexAppServer("slow-codex", process.platform, mockOpen, 100);
    let settled = false;
    void warmup.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );

    await vi.advanceTimersByTimeAsync(100);

    expect(settled).toBe(true);
    await expect(warmup).resolves.toEqual({ initialized: false });
    expect(mockOpen).not.toHaveBeenCalled();

    rejectDiscovery(new Error("late discovery failure"));
    await Promise.resolve();
    expect(mockOpen).not.toHaveBeenCalled();
  });
});
