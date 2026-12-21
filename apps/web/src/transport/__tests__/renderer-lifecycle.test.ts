// @vitest-environment jsdom
import { runBoundary } from "@mcode/shared/effect";
import { Effect, Layer, ManagedRuntime } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useThreadStore } from "@/stores/threadStore";
import { useTerminalStore } from "@/features/terminal";
import { initDesktopPowerReporting } from "@/lib/desktop-power";
import { disposeTransport, hasTransport, initTransport } from "../index";

// Inject only the clock at the runtime boundary; all layers and stores remain real.
vi.mock("effect", async (importOriginal) => {
  const actual = await importOriginal<typeof import("effect")>();
  return { ...actual, ManagedRuntime: { ...actual.ManagedRuntime, make: vi.fn(actual.ManagedRuntime.make) } };
});

const events: string[] = [];
const threadListeners = new Set<unknown>();
const terminalListeners = new Set<unknown>();
const powerTerminalListeners = new Set<unknown>();
const setServerBusy = vi.fn<(busy: boolean) => Promise<void>>();
const getServerUrl = vi.fn<() => Promise<{ url: string; ipcPath: string }>>();
let captureClock: () => void;
let advance: (milliseconds: number) => Promise<void>;
let sleeps: () => readonly unknown[];

class RendererSocket {
  static readonly OPEN = 1;
  static instances: RendererSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor() {
    RendererSocket.instances.push(this);
    queueMicrotask(() => {
      this.readyState = RendererSocket.OPEN;
      this.onopen?.();
    });
  }

  send(data: string): void {
    const request: { id: number; method: string } = JSON.parse(data);
    if (request.method !== "terminal.capabilities") return;
    queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({
      id: request.id,
      result: {
        contractVersion: 0, backend: "legacy", publicFrameVersion: 0,
        recovery: { replay: true, checkpoint: true, gap: true },
      },
    }) }));
  }

  close(): void {
    events.push("socket closed");
    this.readyState = 3;
    this.onclose?.({ code: 1000 });
  }
}

async function start(): Promise<void> {
  await initTransport();
  captureClock();
  const existingListeners = new Set(terminalListeners);
  initDesktopPowerReporting();
  for (const listener of terminalListeners) {
    if (!existingListeners.has(listener)) powerTerminalListeners.add(listener);
  }
}

beforeEach(async () => {
  const actual = await vi.importActual<typeof import("effect")>("effect");
  vi.mocked(ManagedRuntime.make).mockImplementation((layer, options) => {
    const runtime = actual.ManagedRuntime.make(layer.pipe(Layer.provideMerge(TestClock.layer())), options);
    captureClock = () => {
      const clock = runtime.runSync(TestClock.testClockWith(Effect.succeed));
      advance = (milliseconds) => runBoundary(clock.adjust(milliseconds));
      sleeps = () => clock.stateUnsafe().sleeps;
    };
    return runtime;
  });
  RendererSocket.instances = [];
  events.length = 0;
  threadListeners.clear();
  terminalListeners.clear();
  powerTerminalListeners.clear();
  useThreadStore.setState({ runningThreadIds: new Set() });
  useTerminalStore.setState({ terminals: {} });
  setServerBusy.mockReset().mockResolvedValue(undefined);
  getServerUrl.mockReset().mockResolvedValue({ url: "ws://fixture.invalid", ipcPath: "" });
  vi.stubGlobal("WebSocket", RendererSocket);
  vi.stubGlobal("desktopBridge", { getServerUrl, setServerBusy });

  const subscribeThreads = useThreadStore.subscribe;
  vi.spyOn(useThreadStore, "subscribe").mockImplementation((listener) => {
    threadListeners.add(listener);
    const unsubscribe = subscribeThreads(listener);
    return () => { threadListeners.delete(listener); events.push("threads released"); unsubscribe(); };
  });
  const subscribeTerminals = useTerminalStore.subscribe;
  vi.spyOn(useTerminalStore, "subscribe").mockImplementation((listener) => {
    terminalListeners.add(listener);
    const unsubscribe = subscribeTerminals(listener);
    return () => {
      terminalListeners.delete(listener);
      events.push(powerTerminalListeners.delete(listener) ? "power terminals released" : "transport terminals released");
      unsubscribe();
    };
  });
});

afterEach(async () => {
  await disposeTransport();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("renderer power lifetime", () => {
  it("reports a busy change at 1000ms, never at 999ms", async () => {
    await start();
    expect(setServerBusy.mock.calls).toEqual([[false]]);
    useThreadStore.setState({ runningThreadIds: new Set(["thread-1"]) });
    await advance(999);
    expect(setServerBusy.mock.calls).toEqual([[false]]);
    await advance(1);
    expect(setServerBusy.mock.calls).toEqual([[false], [true]]);
  });

  it("restarts the trailing window on terminal churn and suppresses unchanged flags", async () => {
    await start();
    useThreadStore.setState({ runningThreadIds: new Set(["thread-1"]) });
    await advance(600);
    useTerminalStore.getState().addTerminal("thread-1", "pty-1");
    await advance(999);
    expect(setServerBusy.mock.calls).toEqual([[false]]);
    await advance(1);
    expect(setServerBusy.mock.calls).toEqual([[false], [true]]);
    useThreadStore.setState({ runningThreadIds: new Set() });
    await advance(1000);
    expect(setServerBusy.mock.calls).toEqual([[false], [true]]);
    useTerminalStore.setState({ terminals: {} });
    await advance(1000);
    expect(setServerBusy.mock.calls).toEqual([[false], [true], [false]]);
  });

  it("removes subscriptions synchronously and closes power before the socket", async () => {
    await start();
    useThreadStore.setState({ runningThreadIds: new Set(["thread-1"]) });
    const closing = disposeTransport();
    expect([threadListeners.size, powerTerminalListeners.size]).toEqual([0, 0]);
    expect(hasTransport()).toBe(false);
    initDesktopPowerReporting();
    useTerminalStore.getState().addTerminal("thread-1", "pty-1");
    await closing;
    expect([threadListeners.size, terminalListeners.size]).toEqual([0, 0]);
    await advance(2000);
    expect(setServerBusy.mock.calls).toEqual([[false]]);
    expect(sleeps()).toEqual([]);
    expect(events.slice(0, 2)).toEqual(["threads released", "power terminals released"]);
    expect(events.slice(2).sort()).toEqual(["socket closed", "transport terminals released"]);
  });

  it("shares one runtime across repeated initialization and releases both lifetimes", async () => {
    await Promise.all([initTransport(), initTransport()]);
    captureClock();
    initDesktopPowerReporting();
    initDesktopPowerReporting();
    expect(ManagedRuntime.make).toHaveBeenCalledTimes(1);
    expect([threadListeners.size, terminalListeners.size]).toEqual([1, 1]);
    const firstClose = disposeTransport();
    expect(disposeTransport()).toBe(firstClose);
    const restarting = initTransport();
    expect(ManagedRuntime.make).toHaveBeenCalledTimes(1);
    await firstClose;
    expect(sleeps()).toEqual([]);
    await restarting;
    captureClock();
    initDesktopPowerReporting();
    initDesktopPowerReporting();
    expect(ManagedRuntime.make).toHaveBeenCalledTimes(2);
    expect([threadListeners.size, terminalListeners.size]).toEqual([1, 1]);
    await disposeTransport();
    await disposeTransport();
    expect([threadListeners.size, terminalListeners.size]).toEqual([0, 0]);
    expect(sleeps()).toEqual([]);
    expect(RendererSocket.instances.map((socket) => socket.readyState)).toEqual([3, 3]);
    expect(setServerBusy.mock.calls).toEqual([[false], [false]]);
  });

  it("keeps persisted pagehide alive and disposes on non-persisted pagehide", async () => {
    await start();
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    expect(hasTransport()).toBe(true);
    expect([threadListeners.size, terminalListeners.size]).toEqual([1, 1]);
    useThreadStore.setState({ runningThreadIds: new Set(["thread-1"]) });
    await advance(1000);
    expect(setServerBusy.mock.calls).toEqual([[false], [true]]);
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: false }));
    expect(hasTransport()).toBe(false);
    expect([threadListeners.size, powerTerminalListeners.size]).toEqual([0, 0]);
    await disposeTransport();
    expect([threadListeners.size, terminalListeners.size]).toEqual([0, 0]);
    await advance(2000);
    expect(setServerBusy.mock.calls).toEqual([[false], [true]]);
    expect(sleeps()).toEqual([]);
  });

  it("keeps IPC failures best-effort and reports later state changes", async () => {
    setServerBusy.mockRejectedValueOnce(new Error("IPC disconnected"));
    await start();
    useThreadStore.setState({ runningThreadIds: new Set(["thread-1"]) });
    await advance(1000);
    expect(setServerBusy.mock.calls).toEqual([[false], [true]]);
  });

  it("does not resurrect a runtime when discovery finishes after pagehide", async () => {
    let finishDiscovery: (value: { url: string; ipcPath: string }) => void = () => { throw new Error("Discovery not started"); };
    getServerUrl.mockReturnValueOnce(new Promise((resolve) => { finishDiscovery = resolve; }));
    const initializing = initTransport().catch((error: unknown) => error);
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: false }));
    await disposeTransport();
    finishDiscovery({ url: "ws://fixture.invalid", ipcPath: "" });
    expect(await initializing).toBeInstanceOf(Error);
    expect(ManagedRuntime.make).toHaveBeenCalledTimes(0);
    expect(RendererSocket.instances).toEqual([]);
    expect(setServerBusy.mock.calls).toEqual([]);
    expect([threadListeners.size, terminalListeners.size]).toEqual([0, 0]);
  });
});
