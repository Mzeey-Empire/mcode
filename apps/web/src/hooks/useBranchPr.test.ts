// @vitest-environment jsdom
import { mockTransport } from "@/__tests__/mocks/transport";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useBranchPr } from "./useBranchPr";

vi.mock("@/transport", () => ({ getTransport: () => mockTransport }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(mockTransport.getBranchPr).mockReset().mockResolvedValue(null);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("useBranchPr polling lifetime", () => {
  it("pauses when hidden, resumes with one interval, and stops on unmount", async () => {
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const { unmount } = renderHook(() => useBranchPr("feature", "/repo"));
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(vi.mocked(mockTransport.getBranchPr).mock.calls).toEqual([
      ["feature", "/repo"],
      ["feature", "/repo"],
    ]);

    hidden.mockReturnValue(true);
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(mockTransport.getBranchPr).toHaveBeenCalledTimes(2);

    hidden.mockReturnValue(false);
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(mockTransport.getBranchPr).toHaveBeenCalledTimes(4);

    unmount();
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(mockTransport.getBranchPr).toHaveBeenCalledTimes(4);
  });
});
