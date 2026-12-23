import { describe, expect, it } from "vitest";
import { createEmptyThreadRecord } from "@/stores/thread-record";
import { narrationRevealKey, openResponseKeys } from "../response-keys";

describe("openResponseKeys", () => {
  it("names nothing for a thread with no record", () => {
    expect(openResponseKeys(undefined)).toEqual([]);
  });

  it("names the keys every text row of the thread reveals under, and none that are empty", () => {
    const record = {
      ...createEmptyThreadRecord(),
      currentTurnResponseKey: "live-key",
      assistantResponseKeys: { "message-2": "key-2" },
      messages: [{ id: "message-1" }, { id: "message-2" }],
      thoughtSegments: [{ id: "segment-a", startedAt: 1 }, { startedAt: 2 }],
    } as unknown as Parameters<typeof openResponseKeys>[0];
    const keys = openResponseKeys(record);
    expect(keys).toEqual(expect.arrayContaining(["live-key", "key-2", "message-2", "message-1", "narration:segment-a", "narration:2"]));
    expect(keys).not.toContain("");
  });

  it("names a narration the way the narration row keys its reveal", () => {
    expect(narrationRevealKey({ id: "seg", startedAt: 9 })).toBe("narration:seg");
    expect(narrationRevealKey({ startedAt: 9 })).toBe("narration:9");
  });
});
