// @vitest-environment jsdom
import { makeBoundaryRunner, runBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { act, render } from "@testing-library/react";
import { Effect, Layer, ManagedRuntime } from "effect";
import { TestClock } from "effect/testing";
import { StrictMode, useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserSurfaceWaitOwners, makeBrowserSurfaceHostLayer } from "@/transport/browserSurfaceHostLayer";
import type { PreviewSurfaceBridge } from "@/transport/desktop-bridge";
import { BrowserSurfacePresentationCoordinator } from "../../surfaces/BrowserSurfacePresentationCoordinator";
import { BrowserSurfaceHost, type BrowserSurfaceIdentity } from "../BrowserSurfaceHost";
import { ElectronWebviewBrowserSurfaceAdapter } from "../ElectronWebviewBrowserSurfaceAdapter";

const identity: BrowserSurfaceIdentity = {
  workspaceId: "11111111-1111-4111-8111-111111111111", scope: { kind: "thread", id: "thread" }, tabId: "tab",
};
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function setup() {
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
    adopt: vi.fn<PreviewSurfaceBridge["adopt"]>().mockResolvedValue({ ok: true }),
    navigate: vi.fn<PreviewSurfaceBridge["navigate"]>().mockResolvedValue({ ok: true }),
    release: vi.fn<PreviewSurfaceBridge["release"]>().mockResolvedValue({ ok: true }),
    hidden: vi.fn<PreviewSurfaceBridge["hidden"]>().mockResolvedValue({ ok: true }),
    onPopupRequested: vi.fn(() => () => undefined),
    onDiscardRequested: vi.fn(() => () => undefined),
  } satisfies PreviewSurfaceBridge;
  const adapters: ElectronWebviewBrowserSurfaceAdapter[] = [];
  const createHost = () => {
    const host = new BrowserSurfaceHost({
      adapterFactory: (surfaceIdentity, generation) => {
        const adapter = new ElectronWebviewBrowserSurfaceAdapter(surfaceIdentity, generation, { bridge });
        adapters.push(adapter);
        return adapter;
      },
    });
    cleanups.push(() => host.disposeHost());
    return host;
  };
  const advance = (milliseconds = 0) => runBoundary(clock.adjust(milliseconds));
  return { runtime, bridge, adapters, createHost, advance };
}

describe("Browser surface resource scopes", () => {
  it("releases before element removal and disconnects resize and visibility listeners", async () => {
    const { runtime, bridge, createHost, adapters, advance } = setup();
    let finishRelease: (() => void) | undefined;
    bridge.release.mockImplementation(() => new Promise((resolve) => {
      finishRelease = () => resolve({ ok: true });
    }));
    const removeVisibility = vi.spyOn(document, "removeEventListener");
    const disconnect = vi.fn();
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      disconnect = disconnect;
    });
    const host = createHost();
    const coordinator = new BrowserSurfacePresentationCoordinator(host);
    coordinator.registerAutomationAnchor(identity.workspaceId, identity.scope.id, document.body);
    host.ensure(identity);
    await advance();
    const element = adapters[0]!.element;
    const removeNativeListener = vi.spyOn(element, "removeEventListener");
    expect(element.isConnected).toBe(true);
    await runtime.dispose();
    expect(bridge.release.mock.calls).toEqual([[{ surface: { identity, generation: 1 }, reason: "dispose" }]]);
    expect(element.isConnected).toBe(true);
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(removeNativeListener.mock.calls.map(([type]) => type)).toEqual([
      "did-attach", "did-start-navigation", "did-start-loading", "did-stop-loading",
      "did-navigate", "did-navigate-in-page", "did-fail-load", "page-title-updated",
      "page-favicon-updated", "dom-ready", "ipc-message", "render-process-gone",
    ]);
    expect(removeVisibility.mock.calls.filter(([type]) => type === "visibilitychange")).toHaveLength(1);
    expect(host.getSnapshot(identity)).toBeNull();
    finishRelease!();
    await advance(30_000);
    expect(element.isConnected).toBe(false);
    expect(bridge.release).toHaveBeenCalledTimes(1);
  });

  it("reuses a live warm generation and ignores an older generation's delayed release", async () => {
    const { bridge, createHost, adapters, advance } = setup();
    let finishOldRelease: (() => void) | undefined;
    bridge.release.mockImplementationOnce(() => new Promise((resolve) => {
      finishOldRelease = () => resolve({ ok: true });
    }));
    const host = createHost();
    const first = host.ensure(identity);
    expect(host.ensure(identity)).toBe(first);
    expect(adapters).toHaveLength(1);
    await advance();
    const replacement = host.create(identity);
    await advance();
    expect(replacement.generation).toBe(2);
    expect(adapters).toHaveLength(2);
    finishOldRelease!();
    await advance(30_000);
    expect(adapters.map((adapter) => adapter.element.isConnected)).toEqual([false, true]);
    expect(host.getSnapshot(identity)).toBe(replacement);
    expect(bridge.release).toHaveBeenCalledTimes(1);
  });

  it("acquires a fresh scope on a StrictMode remount with one live surface", async () => {
    const { bridge, createHost, adapters, advance } = setup();
    const host = createHost();
    function Surface() {
      useEffect(() => {
        host.ensure(identity);
        return () => host.disposeHost();
      }, []);
      return null;
    }
    const view = render(<StrictMode><Surface /></StrictMode>);
    await act(() => advance());
    expect(adapters).toHaveLength(2);
    expect(adapters.map((adapter) => adapter.element.isConnected)).toEqual([false, true]);
    expect(bridge.release).toHaveBeenCalledTimes(1);
    view.unmount();
    await advance(30_000);
    expect(adapters.map((adapter) => adapter.element.isConnected)).toEqual([false, false]);
    expect(bridge.release).toHaveBeenCalledTimes(2);
  });

  it("releases every live native handle once on renderer shutdown", async () => {
    // The product's singleton host is imported before transport builds its layer.
    const adapters: ElectronWebviewBrowserSurfaceAdapter[] = [];
    const host = new BrowserSurfaceHost({
      adapterFactory: (surfaceIdentity, generation) => {
        const adapter = new ElectronWebviewBrowserSurfaceAdapter(surfaceIdentity, generation, { bridge });
        adapters.push(adapter);
        return adapter;
      },
    });
    const { runtime, bridge, advance } = setup();
    cleanups.push(() => host.disposeHost());
    const second = { ...identity, tabId: "other-tab" };
    host.ensure(identity);
    host.ensure(second);
    await advance();
    await runtime.dispose();
    host.disposeHost();
    await advance(30_000);
    expect(bridge.release.mock.calls.map(([request]) => request.surface)).toEqual([
      { identity: second, generation: 2 }, { identity, generation: 1 },
    ]);
    expect(adapters.map((adapter) => adapter.element.isConnected)).toEqual([false, false]);
    expect(host.inspect(identity)).toBeNull();
    expect(host.inspect(second)).toBeNull();
  });
});
