// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { PROMPT_BAND_CUT_PROPERTY, promptBandCover } from "../prompt-band-edge";

describe("promptBandCover", () => {
  function band(height: number, cut?: string): HTMLElement {
    const element = document.createElement("div");
    element.getBoundingClientRect = () => ({ height } as DOMRect);
    if (cut !== undefined) element.style.setProperty(PROMPT_BAND_CUT_PROPERTY, cut);
    return element;
  }

  it("is the band plus the solid strip under it that hides a cut row", () => {
    expect(promptBandCover(band(37, "54px"))).toBe(91);
  });

  it("is the band alone before the first snap", () => {
    expect(promptBandCover(band(37))).toBe(37);
  });
});
