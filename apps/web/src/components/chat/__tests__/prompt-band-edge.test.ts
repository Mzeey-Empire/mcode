import { describe, expect, it } from "vitest";
import { pieceEndBelow, type EdgeBox, type Span } from "../prompt-band-edge";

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

  it("does not move an edge that lies exactly on a boundary", () => {
    const page = box(0, 300, { children: [box(0, 40), box(40, 80)] });
    expect(pieceEndBelow(page, 40)).toBe(40);
  });
});
