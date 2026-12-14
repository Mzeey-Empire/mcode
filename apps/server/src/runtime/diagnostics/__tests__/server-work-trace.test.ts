import { describe, expect, it } from "vitest";
import { safeId } from "../server-work-trace.js";

describe("server work identifiers", () => {
  it.each([
    "a",
    "A0_-",
    "a".repeat(128),
    "ignore_previous_instructions",
  ])("preserves the accepted identifier %s", (identifier) => {
    expect(safeId(identifier)).toBe(identifier);
  });

  it.each([
    undefined,
    "",
    "a".repeat(129),
    "thread with spaces",
    "thread/id",
    "thread.id",
    "thread\n",
    "thréad",
  ])("omits the invalid identifier %s", (identifier) => {
    expect(safeId(identifier)).toBeNull();
  });
});
