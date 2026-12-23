import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MessageListData } from "../useMessageListData";
import { useTranscriptRowGlides } from "../useTranscriptRowGlides";

type Row = { key: string; type: string };

const running = { isAgentRunning: true, loading: false, isLoadingMore: false, isLoadingNewer: false } as MessageListData;
const row = (key: string, type = "narrative-row"): Row => ({ key, type });

function render(initial: Row[]) {
  const view = renderHook(({ items }) => useTranscriptRowGlides(items, running), { initialProps: { items: initial } });
  const glides = () => [...view.result.current.pending.keys()];
  return { glides, show: (items: Row[]) => view.rerender({ items }) };
}

describe("useTranscriptRowGlides", () => {
  beforeEach(() => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: false, media: query, addEventListener() {}, removeEventListener() {},
    }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it("fades in a lone new row", () => {
    const { glides, show } = render([row("prompt", "message")]);
    show([row("prompt", "message"), row("step")]);
    expect(glides()).toEqual(["step"]);
  });

  it("shows rows that arrive together in place, so the work in view does not wash out at once", () => {
    const { glides, show } = render([row("prompt", "message")]);
    show([row("prompt", "message"), row("command"), row("child"), row("thought")]);
    expect(glides()).toEqual([]);
  });

  it("keeps the live row opaque when commentary re-keys it, while a lone new row still fades", () => {
    const { glides, show } = render([row("prompt", "message"), row("live:1", "live-work-fold")]);
    show([row("prompt", "message"), row("step"), row("live:2", "live-work-fold")]);
    expect(glides()).toEqual(["step"]);
  });

  it("does not fade the row a turn opens with, since the header and live row arrive together", () => {
    const { glides, show } = render([row("prompt", "message")]);
    show([row("prompt", "message"), row("header", "live-turn-header"), row("live", "live-work-fold")]);
    expect(glides()).toEqual([]);
  });
});
