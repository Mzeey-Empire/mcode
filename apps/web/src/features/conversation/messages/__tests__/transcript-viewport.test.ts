// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TranscriptViewport, type TranscriptHost, type TranscriptPosition } from "../transcript-viewport";
import { VirtualViewport } from "@/components/ui/virtual-viewport";

class LayoutObserver implements ResizeObserver {
  static instances: LayoutObserver[] = [];
  readonly observed = new Set<Element>();
  constructor(private readonly callback: ResizeObserverCallback) { LayoutObserver.instances.push(this); }
  observe(element: Element): void { this.observed.add(element); }
  unobserve(element: Element): void { this.observed.delete(element); }
  disconnect(): void { this.observed.clear(); }
  static resize(element: Element, height: number): void {
    const size = [{ blockSize: height, inlineSize: 600 }];
    const entry: ResizeObserverEntry = {
      target: element, borderBoxSize: size, contentBoxSize: size, devicePixelContentBoxSize: size,
      contentRect: new DOMRect(0, 0, 600, height),
    };
    for (const observer of this.instances) {
      if (observer.observed.has(element)) observer.callback([entry], observer);
    }
  }
}

/** Measurement application is deferred one frame to avoid ResizeObserver loops. */
const nextFrame = () => vi.advanceTimersByTimeAsync(16);

describe("transcript viewport", () => {
  let view: VirtualViewport;
  let hosts: readonly TranscriptHost[];
  let position: TranscriptPosition;
  let publications: number;
  const rows = Array.from({ length: 20 }, (_, index) => ({ id: String(index), height: 100 }));

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    LayoutObserver.instances = [];
    vi.stubGlobal("ResizeObserver", LayoutObserver);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(200);
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(600);
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
      const padding = (Number.parseFloat(this.style.paddingTop) || 0) + (Number.parseFloat(this.style.paddingBottom) || 0);
      return padding + (Number.parseFloat(this.firstElementChild instanceof HTMLElement ? this.firstElementChild.style.height : "0") || 200);
    });
    const container = document.createElement("div");
    document.body.append(container);
    hosts = [];
    publications = 0;
    position = { kind: "end" };
    view = new TranscriptViewport(container, (next) => { hosts = next; publications += 1; }, (next) => { position = next; });
    view.setRows(rows);
  });

  afterEach(() => {
    view.destroy();
    vi.useRealTimers();
    document.body.replaceChildren();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("avoids unchanged scroll writes while opening, appending and resizing at the end", async () => {
    view.destroy();
    const setter = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")?.set;
    if (!setter) throw new Error("Missing native scroll setter");
    const writes: { from: number; to: number; unchanged: boolean }[] = [];
    vi.spyOn(Element.prototype, "scrollTop", "set").mockImplementation(function (this: Element, top: number) {
      writes.push({ from: this.scrollTop, to: top, unchanged: this.scrollTop === top });
      setter.call(this, top);
    });
    const container = document.createElement("div");
    document.body.append(container);
    view = new TranscriptViewport(container, (next) => { hosts = next; }, (next) => { position = next; });
    view.setRows(rows);
    view.moveTo({ kind: "end" });
    const coldWrites = [...writes];
    writes.length = 0;

    await nextFrame();
    view.setRows([...rows, { id: "20", height: 100 }]);
    const appendWrites = [...writes];
    writes.length = 0;

    await nextFrame();
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(300);
    LayoutObserver.resize(view.viewport, 300);
    await nextFrame();
    expect(view.viewport.scrollTop).toBe(1800);
    expect(coldWrites).toEqual([{ from: 0, to: 1800, unchanged: false }]);
    expect(appendWrites).toEqual([{ from: 1800, to: 1900, unchanged: false }]);
    expect(writes).toEqual([{ from: 1900, to: 1800, unchanged: false }]);
  });

  describe("installing rows at a position", () => {
    let writes: number[];

    beforeEach(() => {
      view.destroy();
      const setter = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")?.set;
      if (!setter) throw new Error("Missing native scroll setter");
      writes = [];
      vi.spyOn(Element.prototype, "scrollTop", "set").mockImplementation(function (this: Element, top: number) {
        writes.push(top);
        setter.call(this, top);
      });
      const container = document.createElement("div");
      document.body.append(container);
      view = new TranscriptViewport(container, (next) => { hosts = next; }, (next) => { position = next; });
    });

    it("lands a reading row in the install's own scroll, without visiting the end first", () => {
      view.setRows(rows, { position: { kind: "reading", key: "9", offset: 25 } });
      expect(writes).toEqual([925]);
      expect(position).toEqual({ kind: "reading", key: "9", offset: 25 });
      expect(hosts.some((host) => host.id === "9")).toBe(true);
    });

    it("lands an absolute offset, then reads the row it landed in", () => {
      view.setRows(rows, { position: { kind: "offset", top: 450 } });
      expect(writes).toEqual([450]);
      expect(view.viewport.scrollTop).toBe(450);
      expect(position).toEqual({ kind: "reading", key: "4", offset: 50 });
    });

    it("follows the end when the install asks for it", () => {
      view.setRows(rows, { position: { kind: "end" } });
      expect(writes).toEqual([1800]);
      expect(position).toEqual({ kind: "end" });
    });
  });

  it("sizes a row from its new estimate when the estimate changes before it is measured", () => {
    expect(view.viewport.scrollTop).toBe(1800);
    view.setRows(rows.map((row) => row.id === "19" ? { ...row, height: 300 } : row));
    expect(view.viewport.scrollTop).toBe(2000);
    expect(position).toEqual({ kind: "end" });
  });

  it("supports a non-chat list without initial or automatic end following", () => {
    view.destroy();
    const container = document.createElement("div");
    document.body.append(container);
    view = new VirtualViewport(container, (next) => { hosts = next; }, (next) => { position = next; }, { ariaLabel: "Files" });
    view.setRows(rows);
    expect(view.viewport.scrollTop).toBe(0);
    expect(hosts.some((host) => host.id === "0")).toBe(true);
    view.viewport.scrollTop = 1800;
    view.viewport.dispatchEvent(new Event("scroll"));
    view.setRows([...rows, { id: "20", height: 100 }]);
    expect(view.viewport.scrollTop).toBe(1800);
    expect(position).toEqual({ kind: "reading", key: "18", offset: 0 });
  });

  it("follows repeated streaming measurements, including shrinking content", async () => {
    expect(view.viewport.scrollTop).toBe(1800);
    const tail = hosts.find((host) => host.id === "19")!;
    LayoutObserver.resize(tail.element, 180);
    await nextFrame();
    expect(view.viewport.scrollTop).toBe(1880);
    LayoutObserver.resize(tail.element, 240);
    await nextFrame();
    expect(view.viewport.scrollTop).toBe(1940);
    LayoutObserver.resize(tail.element, 120);
    await nextFrame();
    expect(view.viewport.scrollTop).toBe(1820);
    expect(position).toEqual({ kind: "end" });
  });

  it("keeps following the end when a taller window pulls the scroll in before the resize is observed", async () => {
    expect(view.viewport.scrollTop).toBe(1800);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(300);
    view.viewport.scrollTop = 1700;
    view.viewport.dispatchEvent(new Event("scroll"));
    LayoutObserver.resize(view.viewport, 300);
    await nextFrame();
    expect(position).toEqual({ kind: "end" });

    const tail = hosts.find((host) => host.id === "19")!;
    LayoutObserver.resize(tail.element, 180);
    await nextFrame();
    expect(view.viewport.scrollTop).toBe(1780);
  });

  it("applies every measurement delivered within the same frame", async () => {
    const tail = hosts.find((host) => host.id === "19")!;
    const penultimate = hosts.find((host) => host.id === "18")!;
    LayoutObserver.resize(tail.element, 180);
    LayoutObserver.resize(penultimate.element, 140);
    await nextFrame();
    expect(view.viewport.scrollTop).toBe(1920);
    expect(position).toEqual({ kind: "end" });
  });

  it("lays a row that leaves and returns out at its measured height before it is measured again", async () => {
    LayoutObserver.resize(hosts.find((host) => host.id === "18")!.element, 300);
    await nextFrame();
    expect(view.viewport.scrollTop).toBe(2000);

    // The record trims to its tail on selection, then the viewport fill pages the rest back in.
    view.setRows(rows.slice(19));
    view.setRows(rows);
    expect(view.viewport.scrollTop).toBe(2000);
    expect(position).toEqual({ kind: "end" });
  });

  it("places rows that were just filled at their real heights before the next frame", () => {
    // The resize observer reports a new row a frame late; a transcript opening at its end would show
    // that frame at the row's estimate, often the top of the thread.
    const tail = hosts.find((host) => host.id === "19")!;
    vi.spyOn(tail.element, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 600, 300));
    view.measureNewHosts();
    expect(view.viewport.scrollTop).toBe(2000);
    expect(position).toEqual({ kind: "end" });
  });

  it("does not publish unchanged visible hosts during repeated positioning", () => {
    const baseline = publications;
    const visible = hosts;
    for (let index = 0; index < 10; index += 1) view.moveTo({ kind: "end" });
    expect(publications - baseline).toBe(0);
    expect(hosts).toBe(visible);
  });

  it("publishes changed ranges and replacement hosts after release", () => {
    const original = hosts.find((host) => host.id === "19")!;
    const baseline = publications;
    view.moveTo({ kind: "reading", key: "0", offset: 0 });
    expect(publications).toBeGreaterThan(baseline);
    expect(hosts.some((host) => host.id === "19")).toBe(false);
    view.releaseHosts(hosts);
    view.moveTo({ kind: "end" });
    const replacement = hosts.find((host) => host.id === "19")!;
    expect(replacement.element).not.toBe(original.element);
    expect(replacement.element.isConnected).toBe(true);
  });

  it("holds a reading row when an earlier row grows and history is prepended", async () => {
    view.moveTo({ kind: "reading", key: "9", offset: 25 });
    const anchor = hosts.find((host) => host.id === "9")!;
    const earlier = hosts.find((host) => host.id === "1")!;
    LayoutObserver.resize(earlier.element, 160);
    await nextFrame();
    expect(view.viewport.scrollTop).toBe(985);
    view.setRows([{ id: "older-1", height: 100 }, { id: "older-2", height: 100 }, ...rows]);
    expect(view.viewport.scrollTop).toBe(1185);
    expect(hosts.find((host) => host.id === "9")?.element).toBe(anchor.element);
    expect(position).toEqual({ kind: "reading", key: "9", offset: 25 });
  });

  it("pins the reading row to its scrolled screen position while prepended rows settle", () => {
    const tops = new Map(rows.map((row, index) => [row.id, index * 100]));
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const key = this.getAttribute("data-transcript-key");
      const contentTop = key === null ? 0 : tops.get(key) ?? 0;
      return new DOMRect(0, contentTop - view.viewport.scrollTop, 600, 100);
    });
    view.moveTo({ kind: "reading", key: "9", offset: 25 });
    expect(view.viewport.scrollTop).toBe(925);
    const anchor = hosts.find((host) => host.id === "9")!;
    // Prepended rows mount at provisional heights but really measure 300 each.
    for (const [id, top] of tops) tops.set(id, top + 400);
    view.setRows([{ id: "older-1", height: 100 }, { id: "older-2", height: 100 }, ...rows]);
    expect(anchor.element.getBoundingClientRect().top).toBe(-25);
    expect(view.viewport.scrollTop).toBe(1325);
    // A later measurement pass pushes the row again; the pin still wins.
    for (const [id, top] of tops) tops.set(id, top + 100);
    view.setRows([{ id: "older-1", height: 100 }, { id: "older-2", height: 100 }, ...rows]);
    expect(anchor.element.getBoundingClientRect().top).toBe(-25);
    expect(view.viewport.scrollTop).toBe(1425);
  });

  describe("layout changes", () => {
    const heights = new Map<string, number>();
    const translateY = (element: Element | null) =>
      Number(/translateY\((-?[\d.]+)px\)/.exec(element instanceof HTMLElement ? element.style.transform : "")?.[1] ?? 0);

    /** Places hosts where vlist's wrapper transforms put them, and text blocks at their offsets inside a host. */
    beforeEach(() => {
      heights.clear();
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
        if (this === view.viewport) return new DOMRect(0, 0, 600, 200);
        const key = this.getAttribute("data-transcript-key");
        if (key !== null) {
          const top = (Number.parseFloat(view.viewport.style.paddingTop) || 0) + translateY(this.parentElement) - view.viewport.scrollTop;
          return new DOMRect(0, top, 600, heights.get(key) ?? 100);
        }
        const host = this.closest("[data-transcript-key]");
        if (this.dataset.line === undefined || !(host instanceof HTMLElement)) return new DOMRect(0, 0, 0, 0);
        return new DOMRect(0, host.getBoundingClientRect().top + Number(this.dataset.line), 600, Number(this.dataset.lineHeight));
      });
    });

    function layOutBlocks(host: HTMLElement, blockHeight: number): HTMLElement[] {
      const blocks = [...host.children].filter((child): child is HTMLElement => child instanceof HTMLElement);
      blocks.forEach((block, index) => {
        block.dataset.line = String(index * blockHeight);
        block.dataset.lineHeight = String(blockHeight);
      });
      heights.set(host.getAttribute("data-transcript-key")!, blocks.length * blockHeight);
      LayoutObserver.resize(host, blocks.length * blockHeight);
      return blocks;
    }

    it("keeps the words being read in place when the reading row rewraps at a new width", async () => {
      view.moveTo({ kind: "reading", key: "9", offset: 0 });
      const host = hosts.find((candidate) => candidate.id === "9")!.element;
      host.append(...Array.from({ length: 10 }, () => document.createElement("p")));
      const blocks = layOutBlocks(host, 100);
      await nextFrame();
      view.moveTo({ kind: "reading", key: "9", offset: 450 });
      expect(blocks[4].getBoundingClientRect().top).toBe(-50);

      // A narrower window wraps every block onto more lines.
      layOutBlocks(host, 150);
      await nextFrame();

      expect(blocks[4].getBoundingClientRect().top).toBe(-50);
      expect(position).toEqual({ kind: "reading", key: "9", offset: 650 });
    });

    it("keeps a restored reading row in place once the rows above it measure", async () => {
      view.moveTo({ kind: "reading", key: "9", offset: 25 });
      const anchor = hosts.find((host) => host.id === "9")!.element;
      expect(anchor.getBoundingClientRect().top).toBe(-25);

      const earlier = hosts.find((host) => host.id === "1")!.element;
      heights.set("1", 160);
      LayoutObserver.resize(earlier, 160);
      await nextFrame();

      expect(anchor.getBoundingClientRect().top).toBe(-25);
      expect(view.viewport.scrollTop).toBe(985);
    });
  });

  it("preserves the reading row when history fills a previously short viewport", () => {
    const recent = [{ id: "recent", height: 120 }];
    view.setRows(recent);
    view.moveTo({ kind: "reading", key: "recent", offset: 0 });
    view.setRows([{ id: "older", height: 300 }, ...recent]);
    expect(view.rowTop("recent")).toBe(0);
    expect(position).toEqual({ kind: "reading", key: "recent", offset: 0 });
    view.moveTo({ kind: "end" });
    expect(view.viewport.scrollTop).toBe(220);
    expect(view.viewport.scrollHeight).toBe(420);
  });

  it("keeps every visible host attached when expanded rows move across the rendered range", () => {
    view.moveTo({ kind: "reading", key: "9", offset: 25 });
    const children = Array.from({ length: 40 }, (_, index) => ({ id: `tool-${index}`, height: 30 }));
    for (const next of [
      [...rows.slice(0, 3), ...children, ...rows.slice(3)],
      rows,
      [{ id: "older", height: 100 }, ...rows],
    ]) {
      view.setRows(next);
      view.releaseHosts(hosts);
      for (const host of hosts) {
        expect(host.element.parentElement?.getAttribute("data-id"), host.id).toBe(host.id);
      }
    }
  });

  it("keeps following the end after scroll input on a page too short to scroll", async () => {
    view.setRows([{ id: "answer", height: 120 }]);
    view.viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
    view.viewport.dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp" }));
    view.viewport.dispatchEvent(new Event("touchstart"));
    expect(position).toEqual({ kind: "end" });

    const answer = hosts.find((host) => host.id === "answer")!;
    LayoutObserver.resize(answer.element, 400);
    await nextFrame();
    expect(view.viewport.scrollTop).toBe(200);
    expect(position).toEqual({ kind: "end" });
  });

  it("does not resume tail following after an upward gesture and an append", () => {
    view.viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
    view.viewport.scrollTop = 1700;
    view.viewport.dispatchEvent(new Event("scroll"));
    view.setRows([...rows, { id: "20", height: 100 }]);
    expect(view.viewport.scrollTop).toBe(1700);
    expect(position).toEqual({ kind: "reading", key: "17", offset: 0 });
    view.moveTo({ kind: "end" });
    expect(view.viewport.scrollTop).toBe(1900);
  });

  it("rests the first and last rows clear of floating chrome", () => {
    view.setInsets({ top: 64, bottom: 100 });
    expect(view.viewport.scrollTop).toBe(1964);
    expect(view.rowBottom("19")).toBe(36);
    view.moveTo({ kind: "target", key: "0", align: "start" });
    expect(view.viewport.scrollTop).toBe(0);
    expect(view.rowTop("0")).toBe(0);
    view.moveTo({ kind: "target", key: "1", align: "center" });
    expect(view.viewport.scrollTop).toBe(132);
  });

  it("keeps an unmounted navigation target centered as its height resolves", async () => {
    view.moveTo({ kind: "target", key: "1", align: "center" });
    expect(view.viewport.scrollTop).toBe(50);
    const target = hosts.find((host) => host.id === "1")!;
    LayoutObserver.resize(target.element, 300);
    await nextFrame();
    expect(view.viewport.scrollTop).toBe(150);
    expect(view.rowBottom("1")).toBe(250);
  });

  it("keeps tail following when a row control receives pointer or keyboard input", async () => {
    const tail = hosts.find((host) => host.id === "19")!;
    const button = document.createElement("button");
    tail.element.append(button);
    button.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    button.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
    LayoutObserver.resize(tail.element, 180);
    await nextFrame();
    expect(view.viewport.scrollTop).toBe(1880);
    expect(position).toEqual({ kind: "end" });
  });

  it("anchors a disclosure before its content expands and collapses", async () => {
    const tail = hosts.find((host) => host.id === "19")!;
    const button = document.createElement("button");
    button.setAttribute("aria-expanded", "false");
    tail.element.append(button);
    const before = view.rowTop("19");
    button.click();
    LayoutObserver.resize(tail.element, 180);
    await nextFrame();
    expect(view.rowTop("19")).toBe(before);
    expect(position).toEqual({ kind: "reading", key: "19", offset: -100 });
    button.setAttribute("aria-expanded", "true");
    button.click();
    LayoutObserver.resize(tail.element, 100);
    await nextFrame();
    expect(view.rowTop("19")).toBe(before);
  });

  it("reports no content below when a collapsed disclosure leaves the last row in view", async () => {
    const row = hosts.find((host) => host.id === "18")!;
    const button = document.createElement("button");
    button.setAttribute("aria-expanded", "true");
    row.element.append(button);
    button.click();
    LayoutObserver.resize(row.element, 40);
    await nextFrame();
    expect(position.kind).toBe("reading");
    expect(view.rowTop("18")).toBe(0);
    expect(view.rowBottom("19")).toBe(140);
    expect(view.contentBelow()).toBe(0);

    view.setRows([...rows, { id: "20", height: 100 }]);
    expect(view.rowBottom("20")).toBe(240);
    expect(view.contentBelow()).toBe(40);
  });

  it("cancels smooth navigation when the user scrolls", async () => {
    vi.useFakeTimers();
    view.moveTo({ kind: "reading", key: "1", offset: 0 });
    view.moveTo({ kind: "end" }, true);
    await vi.advanceTimersByTimeAsync(80);
    expect(view.viewport.scrollTop).toBeGreaterThan(100);
    expect(view.viewport.scrollTop).toBeLessThan(1800);
    view.viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
    const interruptedTop = view.viewport.scrollTop;
    await vi.advanceTimersByTimeAsync(400);
    expect(view.viewport.scrollTop).toBe(interruptedTop);
    expect(position.kind).toBe("reading");
  });

  it("resolves smooth navigation to the measured target", async () => {
    vi.useFakeTimers();
    view.moveTo({ kind: "reading", key: "1", offset: 0 });
    view.moveTo({ kind: "end" }, true);
    await vi.advanceTimersByTimeAsync(300);
    expect(view.viewport.scrollTop).toBe(1800);
    expect(position).toEqual({ kind: "end" });
  });

  it("jumps immediately when reduced motion is requested", () => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    vi.spyOn(window, "matchMedia").mockReturnValue({ ...media, matches: true });
    view.moveTo({ kind: "reading", key: "1", offset: 0 });
    view.moveTo({ kind: "end" }, true);
    expect(view.viewport.scrollTop).toBe(1800);
    expect(position).toEqual({ kind: "end" });
  });
});
