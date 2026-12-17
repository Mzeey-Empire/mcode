import { describe, expect, it } from "vitest";
import { splitCommandForDisplay } from "../BackgroundCommandTile";

describe("splitCommandForDisplay", () => {
  it("keeps a command that fits whole, with no tail to hold back", () => {
    expect(splitCommandForDisplay("bun run build")).toEqual({ head: "bun run build", tail: "" });
    expect(splitCommandForDisplay("a".repeat(24))).toEqual({ head: "a".repeat(24), tail: "" });
  });

  it("holds back the last 12 characters of a longer command, so the two halves read as the whole", () => {
    const command = "sleep 50; echo REPLAY_BACKGROUND_FINISHED";
    const { head, tail } = splitCommandForDisplay(command);
    expect(tail).toBe("UND_FINISHED");
    expect(head + tail).toBe(command);
  });

  it("collapses whitespace as a one-line row shows it, and never splits a character", () => {
    expect(splitCommandForDisplay("a\n  b")).toEqual({ head: "a b", tail: "" });
    const emoji = "🚀".repeat(30);
    const { head, tail } = splitCommandForDisplay(emoji);
    expect(Array.from(tail)).toHaveLength(12);
    expect(head + tail).toBe(emoji);
  });
});
