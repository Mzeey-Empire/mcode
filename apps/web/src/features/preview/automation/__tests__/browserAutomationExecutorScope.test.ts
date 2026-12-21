// @vitest-environment jsdom
import { BROWSER_AUTOMATION_CONTRACT_VERSION, type BrowserAutomationHostDispatch, type BrowserAutomationResponse } from "@mcode/contracts/models/browser-automation";
import { makeBoundaryRunner, runBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Clock, Effect, Layer, ManagedRuntime } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserAutomationHosts, makeBrowserAutomationHostLayer } from "@/transport/browserAutomationHostLayer";
import { captureVisibleWebScreenshot, type WebCaptureResult } from "../web-browser-automation/capture";
import { executeWebInteraction } from "../webBrowserInteractionExecutor";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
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
  const host = runtime.runSync(BrowserAutomationHosts).create({
    register: async () => ({ hostId: "host", generation: 1, desktopInstanceId: "desktop" }),
    heartbeat: async () => {},
    onLeaseChanged: () => {},
    retryDelayMs: 1_000,
  });
  await host.start();
  return { host, now, advance: (ms: number) => runBoundary(clock.adjust(ms)) };
}

function images() {
  const pending: HangingImage[] = [];
  class HangingImage {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    set src(_value: string) { pending.push(this); }
  }
  vi.stubGlobal("Image", HangingImage);
  return pending;
}

function iframeFixture() {
  const iframe = document.createElement("iframe");
  const frameDocument = document.implementation.createHTMLDocument("capture");
  frameDocument.body.innerHTML = "<p>Capture me</p>";
  Object.defineProperty(iframe, "contentDocument", { value: frameDocument });
  Object.defineProperty(iframe, "contentWindow", { value: { location: { origin: window.location.origin } } });
  return iframe;
}

function interaction(deadline: number): BrowserAutomationHostDispatch {
  return {
    scope: { workspaceId: "workspace", threadId: "thread", providerSessionId: "session", providerInstanceId: "instance" },
    connection: { desktopInstanceId: "desktop", windowId: 1, connectionGeneration: 1, targetGeneration: 1 },
    target: { desktopInstanceId: "desktop", windowId: 1, connectionGeneration: 1, threadId: "thread", tabId: "tab", targetGeneration: 1, active: true, focused: true, lastUsedAt: 1 },
    request: {
      contractVersion: BROWSER_AUTOMATION_CONTRACT_VERSION,
      workspaceId: "workspace", threadId: "thread", providerSessionId: "session", providerInstanceId: "instance",
      requestId: "click", sequence: 1, deadline, expectedControlEpoch: 0,
      operation: "click", args: { target: { cssSelector: "#save" }, button: "left", clickCount: 1, timeoutMs: 1_000 },
    },
  };
}

function frames() {
  const pending = new Map<number, FrameRequestCallback>();
  let nextId = 0;
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    pending.set(++nextId, callback);
    return nextId;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => { pending.delete(id); });
  document.body.innerHTML = '<button id="save">Save</button>';
  const button = document.querySelector("button")!;
  vi.spyOn(button, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 80, 20));
  const clicks: string[] = [];
  button.addEventListener("click", () => { clicks.push("save"); });
  return { pending, clicks };
}

describe("request-owned browser executor acquisitions", () => {
  it("releases a never-loading capture's image listeners without publishing after request closure", async () => {
    const { host, now, advance } = await setup();
    const pending = images();
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const responses: WebCaptureResult<unknown>[] = [];
    host.startRequest(host.currentLease!, "capture", controller, () => Effect.promise(() => captureVisibleWebScreenshot({
      iframe: iframeFixture(), maxWidth: 100, deadline: now + 1_000, signal: controller.signal,
    })).pipe(Effect.tap((result) => Effect.sync(() => { responses.push(result); }))), () => {});
    expect(pending).toHaveLength(1);
    expect(pending[0]?.onload).toBeTypeOf("function");
    host.cancelRequest("capture");
    await advance(10_000);
    expect(pending[0]?.onload).toBeNull();
    expect(pending[0]?.onerror).toBeNull();
    expect(remove.mock.calls.filter(([type]) => type === "abort")).toHaveLength(1);
    expect(responses).toEqual([]);
  });

  it("cancels a pending input frame without clicking or publishing", async () => {
    const { host, now, advance } = await setup();
    const { pending, clicks } = frames();
    const controller = new AbortController();
    const responses: BrowserAutomationResponse[] = [];
    const request = interaction(now + 1_000);
    host.startRequest(host.currentLease!, "click", controller, () => Effect.promise(() => executeWebInteraction(document, request, {
      signal: controller.signal, deadline: request.request.deadline, expectedControlEpoch: 0, targetGeneration: 1,
      getControlEpoch: () => 0, getTargetGeneration: () => 1,
    })).pipe(Effect.tap((result) => Effect.sync(() => { responses.push(result); }))), () => {});
    expect(pending.size).toBe(1);
    host.cancelRequest("click");
    await advance(10_000);
    expect(pending.size).toBe(0);
    expect(clicks).toEqual([]);
    expect(responses).toEqual([]);
  });

  it("replacing one target cancels its capture while another target completes", async () => {
    const { host, now, advance } = await setup();
    const pending = images();
    const responses: Array<{ key: string; result: WebCaptureResult<unknown> }> = [];
    let sequence = 0;
    const capture = (key: string) => {
      const controller = new AbortController();
      host.startRequest(host.currentLease!, `${key}:${++sequence}`, controller, () => Effect.promise(() => captureVisibleWebScreenshot({
        iframe: iframeFixture(), maxWidth: 100, deadline: now + 1_000, signal: controller.signal,
      })).pipe(Effect.tap((result) => Effect.sync(() => { responses.push({ key, result }); }))), () => {}, { key, releaseSession: () => {} });
    };
    capture("old-target");
    capture("other-target");
    host.closeTarget("old-target");
    capture("old-target");
    await advance(0);
    expect(pending).toHaveLength(3);
    expect(pending[0]?.onload).toBeNull();
    expect(pending[1]?.onload).toBeTypeOf("function");
    expect(pending[2]?.onload).toBeTypeOf("function");
    pending[1]?.onerror?.();
    pending[2]?.onerror?.();
    await advance(0);
    expect(responses).toEqual([
      { key: "other-target", result: { ok: false, code: "INTERNAL_ERROR" } },
      { key: "old-target", result: { ok: false, code: "INTERNAL_ERROR" } },
    ]);
    expect(pending.map((image) => image.onload)).toEqual([null, null, null]);
  });

  it("maps an input frame deadline to the existing response code", async () => {
    const { host, now, advance } = await setup();
    const { pending, clicks } = frames();
    const controller = new AbortController();
    const responses: BrowserAutomationResponse[] = [];
    const request = interaction(now + 1_000);
    host.startRequest(host.currentLease!, "click", controller, () => Effect.promise(() => executeWebInteraction(document, request, {
      signal: controller.signal, deadline: request.request.deadline, expectedControlEpoch: 0, targetGeneration: 1,
      getControlEpoch: () => 0, getTargetGeneration: () => 1,
    })).pipe(Effect.tap((result) => Effect.sync(() => { responses.push(result); }))), () => {});
    await advance(999);
    expect(responses).toEqual([]);
    expect(pending.size).toBe(1);
    await advance(1);
    expect(responses).toHaveLength(1);
    expect(responses[0]).toMatchObject({ ok: false, error: { code: "DEADLINE_EXCEEDED" } });
    expect(pending.size).toBe(0);
    expect(clicks).toEqual([]);
  });
});
