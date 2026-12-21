// @vitest-environment jsdom
import { makeBoundaryRunner, runBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Effect, Layer, ManagedRuntime } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserSurfaceWaitOwners, BrowserSurfaceWaits, makeBrowserSurfaceHostLayer } from "@/transport/browserSurfaceHostLayer";
import type { PreviewSurfaceBridge } from "@/transport/desktop-bridge";
import { ElectronWebviewBrowserSurfaceAdapter } from "../ElectronWebviewBrowserSurfaceAdapter";
import type { BrowserSurfaceAdapterEvent, BrowserSurfaceIdentity } from "../BrowserSurfaceHost";

const identity: BrowserSurfaceIdentity = {
  workspaceId: "11111111-1111-4111-8111-111111111111", scope: { kind: "thread", id: "thread" }, tabId: "tab",
};
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  document.body.replaceChildren();
});

async function setup() {
  const runtime: ManagedRuntime.ManagedRuntime<BrowserSurfaceWaitOwners | TestClock.TestClock, never> = ManagedRuntime.make(
    makeBrowserSurfaceHostLayer({ run: (program) => runner.run(program), start: (program) => runner.start(program) })
      .pipe(Layer.provideMerge(TestClock.layer())),
  );
  const runner: BoundaryRunner<BrowserSurfaceWaitOwners | TestClock.TestClock> = makeBoundaryRunner(runtime);
  runtime.runSync(BrowserSurfaceWaitOwners);
  const clock = runtime.runSync(TestClock.testClockWith(Effect.succeed));
  cleanups.push(() => runtime.dispose());
  const bridge = {
    prepare: vi.fn<PreviewSurfaceBridge["prepare"]>().mockResolvedValue({ ok: true }),
    adopt: vi.fn<PreviewSurfaceBridge["adopt"]>().mockResolvedValue({ ok: false, error: "guest-not-found" }),
    navigate: vi.fn<PreviewSurfaceBridge["navigate"]>().mockResolvedValue({ ok: true }),
    release: vi.fn<PreviewSurfaceBridge["release"]>().mockResolvedValue({ ok: true }),
    hidden: vi.fn<PreviewSurfaceBridge["hidden"]>().mockResolvedValue({ ok: true }),
    onPopupRequested: vi.fn(() => () => undefined),
    onDiscardRequested: vi.fn(() => () => undefined),
  } satisfies PreviewSurfaceBridge;
  const adapter = new ElectronWebviewBrowserSurfaceAdapter(identity, 1, { bridge, root: document.body });
  cleanups.push(async () => { adapter.dispose(); });
  const events: BrowserSurfaceAdapterEvent[] = [];
  adapter.subscribe((event) => events.push(event));
  const advance = (milliseconds: number) => runBoundary(clock.adjust(milliseconds));
  await advance(0);
  return { adapter, bridge, events, advance, runtime };
}

describe("native surface scoped waits", () => {
  it("polls exactly forty times at fifty milliseconds and then stops", async () => {
    const { bridge, advance } = await setup();
    expect(bridge.adopt).toHaveBeenCalledTimes(1);
    for (let attempt = 2; attempt <= 40; attempt++) {
      await advance(49);
      expect(bridge.adopt).toHaveBeenCalledTimes(attempt - 1);
      await advance(1);
      expect(bridge.adopt).toHaveBeenCalledTimes(attempt);
    }
    await advance(1_000);
    expect(bridge.adopt).toHaveBeenCalledTimes(40);
  });

  it("stops discovery at its first successful adoption and cancels the attachment deadline", async () => {
    const { bridge, events, advance } = await setup();
    await advance(50);
    bridge.adopt.mockResolvedValue({ ok: true });
    await advance(50);
    expect(bridge.adopt).toHaveBeenCalledTimes(3);
    await advance(30_000);
    expect(bridge.adopt).toHaveBeenCalledTimes(3);
    expect(events.filter((event) => event.type === "load-failed")).toEqual([]);
  });

  it("reports today's unavailable error at thirty seconds and never earlier", async () => {
    const { events, advance } = await setup();
    await advance(29_999);
    expect(events.filter((event) => event.type === "load-failed")).toEqual([]);
    await advance(1);
    expect(events.filter((event) => event.type === "load-failed")).toEqual([{
      identity, generation: 1, type: "load-failed", mainFrame: true, error: "Preview is unavailable",
    }]);
  });

  it("interrupts discovery on disposal and leaves a new surface's deadline live", async () => {
    const { adapter, bridge, events, advance } = await setup();
    adapter.dispose();
    const replacement = new ElectronWebviewBrowserSurfaceAdapter(identity, 2, { bridge });
    cleanups.push(async () => { replacement.dispose(); });
    const replacementEvents: BrowserSurfaceAdapterEvent[] = [];
    replacement.subscribe((event) => replacementEvents.push(event));
    await advance(0);
    expect(bridge.adopt).toHaveBeenCalledTimes(2);
    await advance(50);
    expect(bridge.adopt).toHaveBeenCalledTimes(3);
    await advance(29_950);
    expect(events.filter((event) => event.type === "load-failed")).toEqual([]);
    expect(replacementEvents.filter((event) => event.type === "load-failed")).toEqual([{
      identity, generation: 2, type: "load-failed", mainFrame: true, error: "Preview is unavailable",
    }]);
  });

  it("settles a pending wait as cancelled when the renderer scope closes", async () => {
    const { runtime } = await setup();
    const waits = new BrowserSurfaceWaits();
    const pending = waits.sleep(30_000);
    await runtime.dispose();
    expect(await pending).toBe(false);
    expect(await waits.sleep(50)).toBe(false);
  });
});
