import { describe, expect, it } from "vitest";
import { hasCommentSuggestion, splitCommentSuggestions } from "../pull-request-suggestions";

describe("splitCommentSuggestions", () => {
  it("returns plain prose as one text segment", () => {
    expect(splitCommentSuggestions("Looks fine")).toEqual([{ kind: "text", text: "Looks fine" }]);
    expect(hasCommentSuggestion("Looks fine")).toBe(false);
  });

  it("splits prose around a suggestion into the replacement lines", () => {
    const body = "Prefer a const here.\n\n```suggestion\nconst a = 1;\nconst b = 2;\n```\nThanks";
    const segments = splitCommentSuggestions(body);
    expect(segments.map((segment) => segment.kind)).toEqual(["text", "suggestion", "text"]);
    expect(segments[1]).toEqual({ kind: "suggestion", lines: ["const a = 1;", "const b = 2;"] });
    expect(hasCommentSuggestion(body)).toBe(true);
  });

  it("reads a suggestion with no lines as a deletion", () => {
    expect(splitCommentSuggestions("```suggestion\n\n```")).toEqual([{ kind: "suggestion", lines: [] }]);
  });

  it("keeps an ordinary code fence as prose", () => {
    const body = "```ts\nconst a = 1;\n```";
    expect(splitCommentSuggestions(body)).toEqual([{ kind: "text", text: body }]);
  });

  it("reads two suggestions in one comment in order", () => {
    const body = "```suggestion\none\n```\nthen\n```suggestion\ntwo\n```";
    const kinds = splitCommentSuggestions(body).map((segment) =>
      segment.kind === "suggestion" ? segment.lines.join("|") : "text",
    );
    expect(kinds).toEqual(["one", "text", "two"]);
  });
});
