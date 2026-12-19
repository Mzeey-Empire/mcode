import { describe, expect, it } from "vitest";
import { assemblingParts, blockEnds, committedStreamingText, splitStreamingBlocks } from "../streaming-blocks";

it("holds a paragraph back until its block ends, even when it already holds whole sentences", () => {
  expect(committedStreamingText("One finished. Two finished! Third par")).toEqual({
    committed: "",
    tail: "One finished. Two finished! Third par",
  });
  expect(committedStreamingText("One finished. Two finished!\n\nThird par")).toEqual({
    committed: "One finished. Two finished!\n\n",
    tail: "Third par",
  });
});

describe("splitStreamingBlocks", () => {
  it("returns one text part for text without constructs", () => {
    expect(splitStreamingBlocks("hello\nworld")).toEqual([
      { kind: "text", text: "hello\nworld" },
    ]);
  });

  it("returns no parts for empty text", () => {
    expect(splitStreamingBlocks("")).toEqual([]);
  });

  it("extracts a closed mermaid fence between text runs", () => {
    const text = "before\n```mermaid\ngraph TD; A-->B;\n```\nafter";
    expect(splitStreamingBlocks(text)).toEqual([
      { kind: "text", text: "before\n" },
      { kind: "fence", lang: "mermaid", code: "graph TD; A-->B;", closed: true },
      { kind: "text", text: "after" },
    ]);
  });

  it("marks a fence still being streamed as open", () => {
    const text = "intro\n```mermaid\ngraph TD; A--";
    expect(splitStreamingBlocks(text)).toEqual([
      { kind: "text", text: "intro\n" },
      { kind: "fence", lang: "mermaid", code: "graph TD; A--", closed: false },
    ]);
  });

  it("emits an empty open fence part for a bare opener line", () => {
    expect(splitStreamingBlocks("```mermaid")).toEqual([
      { kind: "fence", lang: "mermaid", code: "", closed: false },
    ]);
  });

  it("extracts non-mermaid fences with their language", () => {
    const text = "```ts\nconst x = 1;\n```\ntail";
    expect(splitStreamingBlocks(text)).toEqual([
      { kind: "fence", lang: "ts", code: "const x = 1;", closed: true },
      { kind: "text", text: "tail" },
    ]);
  });

  it("keeps multiple fences in order", () => {
    const text =
      "```mermaid\ngraph TD; A-->B;\n```\nmiddle\n```mermaid\ngraph LR; X-->Y;\n```\n";
    expect(splitStreamingBlocks(text)).toEqual([
      { kind: "fence", lang: "mermaid", code: "graph TD; A-->B;", closed: true },
      { kind: "text", text: "middle\n" },
      { kind: "fence", lang: "mermaid", code: "graph LR; X-->Y;", closed: true },
    ]);
  });

  it("keeps a mermaid-looking line inside another fence as source", () => {
    const text = "```text\n```mermaid\ngraph TD;\n```\n";
    expect(splitStreamingBlocks(text)).toEqual([
      { kind: "fence", lang: "text", code: "```mermaid\ngraph TD;", closed: true },
    ]);
  });

  it("supports tilde fences and indented openers", () => {
    expect(splitStreamingBlocks("~~~mermaid\ngraph TD;\n~~~")).toEqual([
      { kind: "fence", lang: "mermaid", code: "graph TD;", closed: true },
    ]);
    expect(splitStreamingBlocks("  ```mermaid\ngraph TD;\n  ```")).toEqual([
      { kind: "fence", lang: "mermaid", code: "graph TD;", closed: true },
    ]);
  });

  it("lets a longer closer close a shorter opener", () => {
    expect(splitStreamingBlocks("```mermaid\ngraph TD;\n````")).toEqual([
      { kind: "fence", lang: "mermaid", code: "graph TD;", closed: true },
    ]);
  });

  it("takes the first info-string token as the language", () => {
    expect(splitStreamingBlocks("```ts title=x\nconst a = 1;\n```")).toEqual([
      { kind: "fence", lang: "ts", code: "const a = 1;", closed: true },
    ]);
  });

  it("does not treat a backtick in the info string as a fence", () => {
    const text = "```mermaid`x\ngraph TD;\n```";
    // "```mermaid`x" is not a valid opener, so "```" later opens a plain fence.
    expect(splitStreamingBlocks(text)).toEqual([
      { kind: "text", text: "```mermaid`x\ngraph TD;\n" },
      { kind: "fence", lang: "", code: "", closed: false },
    ]);
  });

  it("handles CRLF line endings", () => {
    const text = "before\r\n```mermaid\r\ngraph TD;\r\n```\r\nafter";
    expect(splitStreamingBlocks(text)).toEqual([
      { kind: "text", text: "before\r\n" },
      { kind: "fence", lang: "mermaid", code: "graph TD;", closed: true },
      { kind: "text", text: "after" },
    ]);
  });

  it("extracts a closed table once a non-table line follows", () => {
    const text = "| A | B |\n| - | - |\n| 1 | 2 |\n\ndone";
    expect(splitStreamingBlocks(text)).toEqual([
      { kind: "table", header: ["A", "B"], rows: [["1", "2"]], closed: true },
      { kind: "text", text: "\ndone" },
    ]);
  });

  it("marks a table still receiving rows as open", () => {
    const text = "lead\n| A | B |\n| - | - |\n| 1 |";
    expect(splitStreamingBlocks(text)).toEqual([
      { kind: "text", text: "lead\n" },
      { kind: "table", header: ["A", "B"], rows: [["1"]], closed: false },
    ]);
  });

  it("keeps a header row without a separator as text", () => {
    const text = "| maybe a table | not yet |";
    expect(splitStreamingBlocks(text)).toEqual([{ kind: "text", text }]);
  });

  it("does not treat a horizontal rule as a table separator", () => {
    const text = "| A |\n---\nmore";
    expect(splitStreamingBlocks(text)).toEqual([{ kind: "text", text }]);
  });

  it("keeps a table-looking line inside a fence as source", () => {
    const text = "```\n| A |\n| - |\n```\n";
    expect(splitStreamingBlocks(text)).toEqual([
      { kind: "fence", lang: "", code: "| A |\n| - |", closed: true },
    ]);
  });

  it("rejects a fence opener indented more than three spaces", () => {
    const text = "    ```mermaid\n    graph TD;\n    ```";
    expect(splitStreamingBlocks(text)).toEqual([{ kind: "text", text }]);
  });

  it("ends a table when a fence opener follows it", () => {
    const text = "| A |\n| - |\n| 1 |\n```ts\nconst x = 1;\n```\n";
    expect(splitStreamingBlocks(text)).toEqual([
      { kind: "table", header: ["A"], rows: [["1"]], closed: true },
      { kind: "fence", lang: "ts", code: "const x = 1;", closed: true },
    ]);
  });

  it("rejects a pipe row indented like a code block", () => {
    const text = "    | A |\n    | - |\n    | 1 |";
    expect(splitStreamingBlocks(text)).toEqual([{ kind: "text", text }]);
  });

  it("normalizes CRLF inside fenced code", () => {
    const text = "```ts\r\nconst a = 1;\r\nconst b = 2;\r\n```";
    expect(splitStreamingBlocks(text)).toEqual([
      { kind: "fence", lang: "ts", code: "const a = 1;\nconst b = 2;", closed: true },
    ]);
  });

  it("does not treat two pipe rows without dashes as a table", () => {
    const text = "| a |\n| b |";
    expect(splitStreamingBlocks(text)).toEqual([{ kind: "text", text }]);
  });
});

describe("committedStreamingText", () => {
  it("commits through the last blank line and holds the unfinished paragraph", () => {
    expect(committedStreamingText("One.\n\nTwo.\n\nThr")).toEqual({ committed: "One.\n\nTwo.\n\n", tail: "Thr" });
  });

  it("commits nothing before the first block boundary", () => {
    expect(committedStreamingText("Still typing\nthe first paragraph")).toEqual({
      committed: "",
      tail: "Still typing\nthe first paragraph",
    });
  });

  it("does not commit unfinished text at a whitespace-only line that has no newline yet", () => {
    expect(committedStreamingText("One\n  ")).toEqual({ committed: "", tail: "One\n  " });
  });

  it("does not treat a blank line inside an open fence as a boundary", () => {
    const text = "Intro.\n\n```ts\nconst a = 1;\n\nconst b";
    expect(committedStreamingText(text)).toEqual({ committed: "Intro.\n\n", tail: "```ts\nconst a = 1;\n\nconst b" });
  });

  it("commits through a fence's closing line", () => {
    const text = "```ts\nconst a = 1;\n```\nAfter";
    expect(committedStreamingText(text)).toEqual({ committed: "```ts\nconst a = 1;\n```\n", tail: "After" });
  });

  it("commits each finished list item once the next item starts", () => {
    expect(committedStreamingText("Steps:\n1. One\n2. Two\n3. Thr")).toEqual({
      committed: "Steps:\n1. One\n2. Two\n",
      tail: "3. Thr",
    });
    expect(committedStreamingText("- a\n- b\n- c")).toEqual({ committed: "- a\n- b\n", tail: "- c" });
  });

  it("holds a list item's continuation line with its item", () => {
    expect(committedStreamingText("1. One\n   more\n2. Tw")).toEqual({ committed: "1. One\n   more\n", tail: "2. Tw" });
    expect(committedStreamingText("1. One\n   mo")).toEqual({ committed: "", tail: "1. One\n   mo" });
  });

  it("does not treat a list marker inside an open fence as a boundary", () => {
    expect(committedStreamingText("```md\n- a\n- b")).toEqual({ committed: "", tail: "```md\n- a\n- b" });
  });

  it("ends a setext heading with its underline, and holds the underline back until its line is terminated", () => {
    expect(committedStreamingText("Title\n---\nMore")).toEqual({ committed: "Title\n---\n", tail: "More" });
    expect(committedStreamingText("Title\n===\nMore")).toEqual({ committed: "Title\n===\n", tail: "More" });
    expect(committedStreamingText("Title\n--")).toEqual({ committed: "", tail: "Title\n--" });
  });

  it("finds blank-line boundaries in CRLF text", () => {
    expect(committedStreamingText("One.\r\n\r\nTwo")).toEqual({ committed: "One.\r\n\r\n", tail: "Two" });
  });

  it("splits every prefix of a stream without losing or adding characters", () => {
    const text = "Lead.\r\n\r\n```js\nx();\n\n```\n| A |\n| - |\n\n  \n1. a\r\n2. b\n- c\nEnd";
    for (let end = 0; end <= text.length; end++) {
      const { committed, tail } = committedStreamingText(text.slice(0, end));
      expect(committed + tail).toBe(text.slice(0, end));
    }
  });
});

describe("blockEnds", () => {
  const endsOf = (text: string) => blockEnds(text).map((end, index, ends) => text.slice(ends[index - 1] ?? 0, end));

  it("ends a block at each blank line and at the end of the text", () => {
    expect(endsOf("One.\n\nTwo.\n\nThree.")).toEqual(["One.\n\n", "Two.\n\n", "Three."]);
  });

  it("ends a list item where the next one starts", () => {
    expect(endsOf("Steps:\n- a\n- b\n- c")).toEqual(["Steps:\n", "- a\n", "- b\n", "- c"]);
  });

  it("keeps a fence with blank lines inside it in one block", () => {
    expect(endsOf("Intro.\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\nAfter.")).toEqual([
      "Intro.\n\n",
      "```ts\nconst a = 1;\n\nconst b = 2;\n```\n",
      "After.",
    ]);
  });

  it("joins a run of blank lines to the block after it", () => {
    expect(endsOf("One.\n\n\n\nTwo.\n\n\n")).toEqual(["One.\n\n", "\n\nTwo.\n\n"]);
  });

  it("has no block for empty or whitespace-only text", () => {
    expect(blockEnds("")).toEqual([]);
    expect(blockEnds("\n \n")).toEqual([]);
  });

  it("ends a heading with its own line, so the paragraph under it is the next block", () => {
    expect(endsOf("## Title\nText.\n\nNext.")).toEqual(["## Title\n", "Text.\n\n", "Next."]);
  });

  it("holds a heading back until its line is terminated", () => {
    expect(committedStreamingText("Intro.\n\n## Titl")).toEqual({ committed: "Intro.\n\n", tail: "## Titl" });
  });

  it("ends a paragraph where a fence, a table or a quote starts under it", () => {
    expect(endsOf("Fix:\n```ts\nx\n```\nDone.")).toEqual(["Fix:\n", "```ts\nx\n```\n", "Done."]);
    expect(endsOf("Results:\n| A |\n| - |\n| 1 |\n\nDone.")).toEqual(["Results:\n", "| A |\n| - |\n| 1 |\n\n", "Done."]);
    expect(endsOf("Said:\n> quoted\n> more\n\nDone.")).toEqual(["Said:\n", "> quoted\n> more\n\n", "Done."]);
  });

  it("does not take a header row for a table before its separator row has fully arrived", () => {
    expect(committedStreamingText("Results:\n| A | B |\n| - | -")).toEqual({ committed: "", tail: "Results:\n| A | B |\n| - | -" });
    expect(committedStreamingText("Results:\n| A | B |\n| - | - |\n")).toEqual({ committed: "Results:\n", tail: "| A | B |\n| - | - |\n" });
  });

  it("keeps an indented code block whole across blank lines, and ends it at the first line that is not indented", () => {
    const text = "Intro.\n\n    one\n\n    two\n\nAfter.";
    expect(endsOf(text)).toEqual(["Intro.\n\n", "    one\n\n    two\n\n", "After."]);
    expect(committedStreamingText("Intro.\n\n    one\n\n    tw")).toEqual({ committed: "Intro.\n\n", tail: "    one\n\n    tw" });
    expect(committedStreamingText("Intro.\n\n    one\n\n")).toEqual({ committed: "Intro.\n\n", tail: "    one\n\n" });
  });

  it("reads an indented line as code only where it starts a block", () => {
    // Under a paragraph it continues it, and under a list item it continues the item.
    expect(endsOf("Text\n    more\n\nNext")).toEqual(["Text\n    more\n\n", "Next"]);
    expect(endsOf("- a\n\n    more of a\n- b")).toEqual(["- a\n\n", "    more of a\n", "- b"]);
  });

  it("ends a thematic break with its own line", () => {
    expect(endsOf("Above.\n\n---\nBelow.")).toEqual(["Above.\n\n", "---\n", "Below."]);
  });

  it("ends a paragraph at a thematic break written right under it, and makes a heading of one that a dash line underlines", () => {
    expect(endsOf("Above\n***\nBelow\n\n")).toEqual(["Above\n", "***\n", "Below\n\n"]);
    expect(endsOf("Above\n- - -\nBelow\n\n")).toEqual(["Above\n", "- - -\n", "Below\n\n"]);
    expect(endsOf("Title\n---\nBody\n\n")).toEqual(["Title\n---\n", "Body\n\n"]);
    expect(endsOf("One\ntwo\n===\nBody")).toEqual(["One\ntwo\n===\n", "Body"]);
  });

  it("keeps a header row and a delimiter row of another width in the paragraph they are written in", () => {
    expect(endsOf("Intro\n| A | B |\n| - |\n\nAfter.")).toEqual(["Intro\n| A | B |\n| - |\n\n", "After."]);
    expect(committedStreamingText("Intro\n| A | B |\n| - |\n")).toEqual({ committed: "", tail: "Intro\n| A | B |\n| - |\n" });
    expect(endsOf("Intro\n| A | B |\n| - | - |\n| 1 | 2 |\n\nAfter.")).toEqual(["Intro\n", "| A | B |\n| - | - |\n| 1 | 2 |\n\n", "After."]);
    expect(assemblingParts("Intro\n| A | B |\n| - |\n| 1 |")).toEqual([]);
  });
});

describe("a committed block is never taken back as the text grows", () => {
  // Each text is streamed a character at a time. Whatever one prefix committed, every longer prefix commits too: a block that was shown cannot be retracted.
  const STREAMS: Record<string, string> = {
    "a heading marker that becomes a tag": "Alpha\n#tag and more\n\nOmega.",
    "a seven-hash line": "Alpha\n####### not a heading\n\nOmega.",
    "a backtick fence opener whose info string gains a backtick": "Alpha\n```js `x` y\nBeta\n\nOmega.",
    "a dash line that becomes an underline": "Alpha\n---\nBeta\n\nOmega.",
    "a dash line that becomes text": "Alpha\n-- more\n\nOmega.",
    "a star run that becomes bold text": "Alpha\n***bold*** and more\n\nOmega.",
    "an underscore run that becomes emphasized text": "Alpha\n___text___ and more\n\nOmega.",
    "indented code in a list item with blank lines inside it": "- item\n\n      first\n\n      second\n\n- next\n\nOmega.",
    "a delimiter row that is too narrow for its header": "Alpha\n| A | B |\n| - |\n\nOmega.",
    "a delimiter row that grows to its header's width": "Alpha\n| A | B |\n| - | - |\n| 1 | 2 |\n\nOmega.",
  };
  it.each(Object.entries(STREAMS))("through %s", (_name, text) => {
    let previous = "";
    for (let end = 0; end <= text.length; end++) {
      const { committed } = committedStreamingText(text.slice(0, end));
      expect(committed.startsWith(previous), `${JSON.stringify(text.slice(0, end))} dropped ${JSON.stringify(previous)}`).toBe(true);
      previous = committed;
    }
  });
});

describe("what a line must hold before it ends the block above", () => {
  const endsOf = (text: string) => blockEnds(text).map((end, index, ends) => text.slice(ends[index - 1] ?? 0, end));

  it("holds a paragraph back while a fence opener's line can still gain a backtick", () => {
    expect(committedStreamingText("Alpha\n```js")).toEqual({ committed: "", tail: "Alpha\n```js" });
    expect(committedStreamingText("Alpha\n```js `x")).toEqual({ committed: "", tail: "Alpha\n```js `x" });
    // Its end settles it: now it is a fence, or it is not and the paragraph runs on.
    expect(committedStreamingText("Alpha\n```js\n")).toEqual({ committed: "Alpha\n", tail: "```js\n" });
    expect(committedStreamingText("Alpha\n```js `x`\n")).toEqual({ committed: "", tail: "Alpha\n```js `x`\n" });
    expect(committedStreamingText("Alpha\n~~~js")).toEqual({ committed: "", tail: "Alpha\n~~~js" });
  });

  it("shows no placeholder for a fence opener until its line is terminated", () => {
    expect(assemblingParts("Alpha\n```js")).toEqual([]);
    expect(assemblingParts("Alpha\n\n```js")).toEqual([]);
    expect(assemblingParts("Alpha\n\n```js\n")).toEqual([{ kind: "fence", lang: "js", code: "", closed: false }]);
    expect(assemblingParts("1. Run it:\n    ```sh")).toEqual([]);
  });

  it("holds a paragraph back while a star or underscore run could still grow into emphasis", () => {
    expect(committedStreamingText("Alpha\n***")).toEqual({ committed: "", tail: "Alpha\n***" });
    expect(committedStreamingText("Alpha\n___")).toEqual({ committed: "", tail: "Alpha\n___" });
    expect(committedStreamingText("Alpha\n***bold***")).toEqual({ committed: "", tail: "Alpha\n***bold***" });
    // Its end settles it: now it is a break and the paragraph above ended.
    expect(committedStreamingText("Alpha\n***\n").committed).toBe("Alpha\n***\n");
  });

  it("keeps indented code inside a list item whole across blank lines, and ends it at the next item", () => {
    const text = "- item\n\n      first\n\n      second\n\n- next";
    expect(endsOf(text)).toEqual(["- item\n\n", "      first\n\n      second\n\n", "- next"]);
    // The code is held while it may still go on, so the half of it written so far is never committed.
    expect(committedStreamingText("- item\n\n      first\n\n").committed).toBe("- item\n\n");
    expect(committedStreamingText("- item\n\n      first\n\n      second\n\n").committed).toBe("- item\n\n");
  });

  it("reads an indented line under a list item as code only past the item's content column", () => {
    // Four columns from the margin is only two from the content of "- ", so it continues the item.
    expect(endsOf("- item\n\n    more\n\n- next")).toEqual(["- item\n\n", "    more\n\n", "- next"]);
    // Right under the item's text, with no blank line, it belongs to that paragraph, however far it is indented.
    expect(endsOf("- item\n        more\n\n- next")).toEqual(["- item\n        more\n\n", "- next"]);
  });

  it("holds a paragraph back while a heading marker could still turn into a tag", () => {
    expect(committedStreamingText("Alpha\n#")).toEqual({ committed: "", tail: "Alpha\n#" });
    expect(committedStreamingText("Alpha\n######")).toEqual({ committed: "", tail: "Alpha\n######" });
    expect(committedStreamingText("Alpha\n#tag")).toEqual({ committed: "", tail: "Alpha\n#tag" });
    // A space settles it, and so does the end of the line.
    expect(committedStreamingText("Alpha\n# ")).toEqual({ committed: "Alpha\n", tail: "# " });
    expect(committedStreamingText("Alpha\n#\n")).toEqual({ committed: "Alpha\n#\n", tail: "" });
  });

  it("ends a paragraph at an ordered item only when the list starts at 1", () => {
    expect(committedStreamingText("Intro:\n2. foo\n3. bar")).toEqual({ committed: "", tail: "Intro:\n2. foo\n3. bar" });
    expect(endsOf("Intro:\n2. foo\n\nNext")).toEqual(["Intro:\n2. foo\n\n", "Next"]);
    expect(endsOf("Intro:\n1. foo\n2. bar")).toEqual(["Intro:\n", "1. foo\n", "2. bar"]);
    expect(endsOf("Intro:\n- foo\n- bar")).toEqual(["Intro:\n", "- foo\n", "- bar"]);
    // After a blank line the list is not interrupting anything, so any number starts it.
    expect(endsOf("Intro:\n\n2. foo\n3. bar")).toEqual(["Intro:\n\n", "2. foo\n", "3. bar"]);
  });

  it("reads an item marker indented like code, under a paragraph, as part of the paragraph", () => {
    expect(endsOf("Intro\n    - more\n\nNext")).toEqual(["Intro\n    - more\n\n", "Next"]);
  });

  it("keeps a fence indented under a list item whole across blank lines, however far it is indented from the margin", () => {
    const open = "1. Run it:\n\n    ```sh\n    a\n\n    b";
    expect(committedStreamingText(open)).toEqual({ committed: "1. Run it:\n\n", tail: "    ```sh\n    a\n\n    b" });
    expect(committedStreamingText("- Run it:\n\n    ```sh\n    a\n\n    b").committed).toBe("- Run it:\n\n");
    expect(endsOf(`${open}\n    \`\`\`\n\n2. Next.`)).toEqual(["1. Run it:\n\n", "    ```sh\n    a\n\n    b\n    ```\n", "\n2. Next."]);
  });

  it("still reads a fence indented four spaces outside a list as code, not a fence", () => {
    expect(committedStreamingText("Intro.\n\n    ```sh\n    a\n\n    b")).toEqual({ committed: "Intro.\n\n", tail: "    ```sh\n    a\n\n    b" });
    expect(assemblingParts("Intro.\n\n    ```sh\n    a")).toEqual([]);
  });

  it("reports the fence a list item holds as assembling, with the code that has arrived", () => {
    expect(assemblingParts("1. Run it:\n\n    ```sh\n    a\n\n    b")).toEqual([
      { kind: "fence", lang: "sh", code: "    a\n\n    b", closed: false },
    ]);
    expect(assemblingParts("1. Run it:\n\n    ```sh\n    a\n    ```\n")).toEqual([]);
  });

  it("reports an open table in the tail as assembling", () => {
    expect(assemblingParts("Lead.\n\n| A |\n| - |\n| 1 |")).toEqual([{ kind: "table", header: ["A"], rows: [["1"]], closed: false }]);
  });
});
