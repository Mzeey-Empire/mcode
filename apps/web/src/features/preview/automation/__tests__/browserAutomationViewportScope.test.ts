// @vitest-environment jsdom
import { BROWSER_AUTOMATION_CONTRACT_VERSION, type BrowserAutomationHostDispatch, type BrowserAutomationResponse } from "@mcode/contracts/models/browser-automation";
import { makeBoundaryRunner, runBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Clock, Effect, Layer, ManagedRuntime } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserAutomationHosts, makeBrowserAutomationHostLayer } from "@/transport/browserAutomationHostLayer";
import { executeBrowserDispatch } from "../browserAutomationHostExecution";
import { BrowserAutomationRecorder } from "../browserAutomationRecorder";
import { browserAutomationTargetKey, useBrowserAutomationStore } from "../browserAutomationStore";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  vi.restoreAllMocks();
  useBrowserAutomationStore.setState({ liveTargets: new Map(), viewportCoordinators: new Map(), viewportStateByTarget: new Map(), viewportByTarget: new Map() });
});

async function setup() {
  const runtime: ManagedRuntime.ManagedRuntime<BrowserAutomationHosts | TestClock.TestClock, never> = ManagedRuntime.make(
    makeBrowserAutomationHostLayer({ run: (program) => runner.run(program), start: (program) => runner.start(program) })
      .pipe(Layer.provideMerge(TestClock.layer())),
  );
  const runner: BoundaryRunner<BrowserAutomationHosts | TestClock.TestClock> = makeBoundaryRunner(runtime);
  cleanups.push(() => runtime.dispose());
  const now = runtime.runSync(Clock.currentTimeMillis);
  vi.spyOn(Date, "now").mockReturnValue(now);
  const clock = runtime.runSync(TestClock.testClockWith(Effect.succeed));
  const advance = (milliseconds: number) => runBoundary(clock.adjust(milliseconds));
  const host = runtime.runSync(BrowserAutomationHosts).create({
    register: async () => ({ hostId: "host", generation: 1, desktopInstanceId: "desktop" }),
    heartbeat: async () => {}, onLeaseChanged: () => {}, retryDelayMs: 1_000,
  });
  await host.start();
  const pending = new Map<number, FrameRequestCallback>();
  let nextFrame = 0;
  vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((callback) => {
    pending.set(++nextFrame, callback);
    return nextFrame;
  });
  vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation((id) => { pending.delete(id); });
  const paint = () => {
    const callbacks = [...pending.entries()];
    for (const [id, callback] of callbacks) {
      pending.delete(id);
      callback(now);
    }
  };
  const responses: Array<{ tabId: string; response: BrowserAutomationResponse }> = [];
  let sequence = 0;
  const start = (tabId: string, timeout = 1_000) => {
    const key = browserAutomationTargetKey("workspace", "thread", tabId);
    useBrowserAutomationStore.getState().registerTarget("workspace", "thread", tabId);
    const generation = useBrowserAutomationStore.getState().liveTargets.get(key)!.revision;
    const requestId = `resize:${++sequence}`;
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, "addEventListener");
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const dispatch: BrowserAutomationHostDispatch = {
      scope: { workspaceId: "workspace", threadId: "thread", providerSessionId: "session", providerInstanceId: "instance" },
      connection: { desktopInstanceId: "desktop", windowId: 1, connectionGeneration: 1, targetGeneration: generation },
      target: { desktopInstanceId: "desktop", windowId: 1, connectionGeneration: 1, threadId: "thread", tabId, targetGeneration: generation, active: true, focused: true, lastUsedAt: 1 },
      request: {
        contractVersion: BROWSER_AUTOMATION_CONTRACT_VERSION,
        workspaceId: "workspace", threadId: "thread", providerSessionId: "session", providerInstanceId: "instance",
        requestId, sequence, deadline: now + timeout, expectedControlEpoch: 0,
        operation: "resize", args: { width: 1_024, height: 768 },
      },
    };
    const lease = host.currentLease!;
    host.startRequest(lease, requestId, controller, () => Effect.promise(async () => {
      const response = await executeBrowserDispatch(undefined, new BrowserAutomationRecorder(), dispatch, controller.signal);
      if (host.hasRequest(lease, requestId) && !controller.signal.aborted) responses.push({ tabId, response });
    }), () => {}, { key, releaseSession: () => {} });
    return { requestId, key, add, remove };
  };
  return { host, advance, pending, paint, responses, start };
}

describe("request-owned viewport acknowledgements", () => {
  it("drops an interrupted acknowledgement and releases its listeners and pending frame", async () => {
    const { host, advance, pending, paint, responses, start } = await setup();
    const request = start("tab");
    expect(pending.size).toBe(1);
    const lateFrame = [...pending.values()][0]!;
    host.cancelRequest(request.requestId);
    await advance(0);
    expect(pending.size).toBe(0);
    lateFrame(0);
    paint();
    await advance(10_000);
    expect(responses).toEqual([]);
    expect(pending.size).toBe(0);
    const listeners = request.add.mock.calls.filter(([type]) => type === "abort").map(([, listener]) => listener);
    expect(listeners).toHaveLength(2);
    expect(request.remove.mock.calls.filter(([type]) => type === "abort").map(([, listener]) => listener)).toEqual(expect.arrayContaining(listeners));
  });

  it("replacing one target cancels its change while the other target and replacement finish", async () => {
    const { host, advance, pending, paint, responses, start } = await setup();
    const old = start("replaced");
    start("other");
    expect(pending.size).toBe(2);
    host.closeTarget(old.key);
    await advance(0);
    expect(pending.size).toBe(1);
    start("replaced");
    paint();
    paint();
    await advance(0);
    expect(responses.map(({ tabId, response }) => ({ tabId, ok: response.ok }))).toEqual([
      { tabId: "other", ok: true }, { tabId: "replaced", ok: true },
    ]);
    expect(responses.map(({ response }) => response.requestId)).toEqual(["resize:2", "resize:3"]);
    expect(pending.size).toBe(0);
  });

  it("maps the viewport acknowledgement deadline to DEADLINE_EXCEEDED", async () => {
    const { advance, pending, responses, start } = await setup();
    start("tab", 100);
    await advance(99);
    expect(responses).toEqual([]);
    expect(pending.size).toBe(1);
    await advance(1);
    expect(responses).toHaveLength(1);
    expect(responses[0]?.response).toMatchObject({ requestId: "resize:1", ok: false, error: { code: "DEADLINE_EXCEEDED" } });
    expect(pending.size).toBe(0);
  });

  it("releases layout listeners and frames after a confirmed viewport change", async () => {
    const { advance, pending, paint, responses, start } = await setup();
    const request = start("tab");
    paint();
    paint();
    await advance(0);
    expect(responses[0]?.response).toMatchObject({ ok: true, result: { operation: "resize", width: 1_024, height: 768 } });
    expect(pending.size).toBe(0);
    const listeners = request.add.mock.calls.filter(([type]) => type === "abort").map(([, listener]) => listener);
    expect(listeners).toHaveLength(2);
    expect(request.remove.mock.calls.filter(([type]) => type === "abort").map(([, listener]) => listener)).toEqual(expect.arrayContaining(listeners));
    await advance(10_000);
    expect(responses).toHaveLength(1);
    expect(pending.size).toBe(0);
  });
});
