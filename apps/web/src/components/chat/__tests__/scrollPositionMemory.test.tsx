import { render, screen } from "@testing-library/react";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { ToolCallDetailRow } from "@/features/conversation/narrative/ToolSummaryLine";
import {
  rememberScrollTop,
  recallScrollTop,
  forgetScrollTop,
  clearScrollMemory,
} from "../scrollPositionMemory";

describe("scrollPositionMemory", () => {
  beforeEach(() => clearScrollMemory());

  it("returns undefined for unknown thread", () => {
    expect(recallScrollTop("thread-x")).toBeUndefined();
  });

  it("ignores non-finite or negative values", () => {
    rememberScrollTop("thread-a", Number.NaN);
    rememberScrollTop("thread-a", -10);
    rememberScrollTop("thread-a", Number.POSITIVE_INFINITY);
    expect(recallScrollTop("thread-a")).toBeUndefined();
  });

  it("forgets a single thread", () => {
    rememberScrollTop("thread-a", 1);
    rememberScrollTop("thread-b", 2);
    forgetScrollTop("thread-a");
    expect(recallScrollTop("thread-a")).toBeUndefined();
    expect(recallScrollTop("thread-b")).toBe(2);
  });

  it("clearScrollMemory drops everything", () => {
    rememberScrollTop("thread-a", 1);
    clearScrollMemory();
    expect(recallScrollTop("thread-a")).toBeUndefined();
  });

  it("restores expanded output keys after a reload without restoring old scroll coordinates", async () => {
    rememberScrollTop("thread-a", 120, false, undefined, undefined, new Set(["call:read-1"]));
    vi.resetModules();
    const reloaded = await import("../scrollPositionMemory");
    const position = reloaded.recallScrollPosition("thread-a");
    expect(position?.expandedGroups).toEqual(new Set(["call:read-1"]));
    expect(position?.atTail).toBe(true);
    expect(position?.scrollTop).toBe(0);
    render(<ul><ToolCallDetailRow toolCall={{
      id: "read-1", toolName: "Read", toolInput: { file_path: "src/file.ts" },
      output: "Saved file content", isError: false, isComplete: true,
    }} expansion={{ open: position?.expandedGroups?.has("call:read-1") ?? false, onToggle: vi.fn() }} /></ul>);
    expect(screen.getByRole("region", { name: "Tool output" })).toHaveTextContent("Saved file content");
  });

  it.each(["{", "[]", '{"thread-a":42}', '{"thread-a":["call:read-1",42]}'])
    ("ignores malformed persisted expansion %s", async (stored) => {
      sessionStorage.setItem("mcode-transcript-expanded-groups", stored);
      vi.resetModules();
      const reloaded = await import("../scrollPositionMemory");
      expect(reloaded.recallScrollPosition("thread-a")).toBeUndefined();
    });

  it("retains the most recent 50 threads and refreshes a revisited thread", async () => {
    for (let index = 0; index < 50; index += 1) {
      rememberScrollTop(`thread-${index}`, 0, true, undefined, undefined, new Set(["call:read"]));
    }
    rememberScrollTop("thread-0", 0, true, undefined, undefined, new Set(["call:updated"]));
    rememberScrollTop("thread-50", 0, true, undefined, undefined, new Set(["call:new"]));
    vi.resetModules();
    const reloaded = await import("../scrollPositionMemory");
    expect(reloaded.recallScrollPosition("thread-1")).toBeUndefined();
    expect(reloaded.recallScrollPosition("thread-0")?.expandedGroups).toEqual(new Set(["call:updated"]));
    expect(reloaded.recallScrollPosition("thread-50")?.expandedGroups).toEqual(new Set(["call:new"]));
  });
});
