import { describe, expect, it } from "vitest";
import { PROMPT_ROW_TAIL_PX, pieceEndBelow, promptBandPinned, type EdgeBox, type Span } from "../prompt-band-edge";

function box(top: number, bottom: number, { children = [], lines = [] }: { children?: EdgeBox[]; lines?: Span[] } = {}): EdgeBox {
  return { top, bottom, children: () => children, lines: () => lines };
}

/** A paragraph of 22px lines laid out from `top`, as a row wrapped in padding would hold it. */
function paragraph(top: number, lineCount: number): EdgeBox {
  const lines = Array.from({ length: lineCount }, (_, index) => ({ top: top + index * 22 + 3, bottom: top + index * 22 + 19 }));
  return box(top, top + lineCount * 22, { lines });
}

describe("pieceEndBelow", () => {
  it("leaves an edge that falls between rows where it is", () => {
    const page = box(0, 300, { children: [box(0, 40), box(60, 100)] });
    expect(pieceEndBelow(page, 50)).toBe(50);
  });

  it("extends the edge to the bottom of a short row it cuts, so the row is hidden whole", () => {
    // The "Still running" heading: a short row the band's edge lands in the middle of.
    const page = box(0, 300, { children: [box(0, 40), box(44, 68), box(80, 120)] });
    expect(pieceEndBelow(page, 56)).toBe(68);
  });

  it("extends the edge to the bottom of the cut line of a long paragraph, not the paragraph", () => {
    const answer = paragraph(0, 8);
    const page = box(0, 300, { children: [answer] });
    // Line 4 spans 91..107; an edge at 100 cuts it.
    expect(pieceEndBelow(page, 100)).toBe(107);
  });

  it("finds the cut line inside nested blocks", () => {
    const list = box(0, 200, { children: [paragraph(0, 4), paragraph(88, 4)] });
    const page = box(0, 300, { children: [box(0, 200, { children: [list] })] });
    // Second paragraph line 2 spans 135..151.
    expect(pieceEndBelow(page, 140)).toBe(151);
  });

  it("covers every piece an edge crosses side by side", () => {
    const columns = box(0, 200, { children: [box(26, 70), box(30, 64)] });
    expect(pieceEndBelow(columns, 50)).toBe(70);
  });

  it("hides a bubble's bottom padding, so no empty strip is left under the band", () => {
    // A 3-line bubble with 10px of padding under its text: lines end at 79, the bubble at 89.
    const bubble = box(0, 89, { lines: [{ top: 13, bottom: 33 }, { top: 33, bottom: 53 }, { top: 53, bottom: 73 }, { top: 59, bottom: 79 }] });
    const page = box(0, 300, { children: [bubble] });
    expect(pieceEndBelow(page, 84)).toBe(89);
  });

  it("leaves an edge alone when it is in empty space far below a box's content", () => {
    const section = box(0, 200, { lines: [{ top: 0, bottom: 20 }] });
    expect(pieceEndBelow(box(0, 300, { children: [section] }), 100)).toBe(100);
  });

  it("does not move an edge that lies exactly on a boundary", () => {
    const page = box(0, 300, { children: [box(0, 40), box(40, 80)] });
    expect(pieceEndBelow(page, 40)).toBe(40);
  });
});

describe("promptBandPinned", () => {
  // The compact band's edge sits 28px down; a user row ends PROMPT_ROW_TAIL_PX below its text.
  const boundary = 28;
  const rowWithTextEndingAt = (textBottom: number) => textBottom + PROMPT_ROW_TAIL_PX;

  it("pins the band once the prompt's text has left, before only the bubble's padding and footer are under the header", () => {
    expect(promptBandPinned(rowWithTextEndingAt(boundary - 8), boundary, false)).toBe(true);
    expect(promptBandPinned(rowWithTextEndingAt(0), boundary, false)).toBe(true);
  });

  it("keeps the band off while the prompt's text is still being read", () => {
    expect(promptBandPinned(rowWithTextEndingAt(boundary + 30), boundary, false)).toBe(false);
  });

  it("holds a pinned band a little longer than it takes to pin, so a row at the line does not flicker", () => {
    const atLine = rowWithTextEndingAt(boundary);
    expect(promptBandPinned(atLine, boundary, false)).toBe(false);
    expect(promptBandPinned(atLine, boundary, true)).toBe(true);
    expect(promptBandPinned(rowWithTextEndingAt(boundary + 5), boundary, true)).toBe(false);
  });
});
