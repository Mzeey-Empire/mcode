import { describe, expect, it } from "vitest";
import { narrationLineText } from "../NarrationLine";

describe("NarrationLine", () => {
  it("flattens markdown into plain text", () => {
    expect(narrationLineText("## Plan\n- **Read** the `file`\n- Then edit")).toBe("Plan Read the file Then edit");
  });
});
