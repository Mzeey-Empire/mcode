import { makeBoundaryRunner, runBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Effect, Layer, ManagedRuntime } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, describe, expect, it } from "vitest";
import { BrowserAutomationHosts, makeBrowserAutomationHostLayer } from "../browserAutomationHostLayer";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(cleanups.splice(0).map((cleanup) => cleanup())); });

function setup() {
  let generation = 0;
  const runtime: ManagedRuntime.ManagedRuntime<BrowserAutomationHosts | TestClock.TestClock, never> = ManagedRuntime.make(
    makeBrowserAutomationHostLayer({ run: (program) => runner.run(program), start: (program) => runner.start(program) })
      .pipe(Layer.provideMerge(TestClock.layer())),
  );
  const runner: BoundaryRunner<BrowserAutomationHosts | TestClock.TestClock> = makeBoundaryRunner(runtime);
  const clock = runtime.runSync(TestClock.testClockWith(Effect.succeed));
  const host = runtime.runSync(BrowserAutomationHosts).create({
    register: async () => ({ hostId: "host", generation: ++generation, desktopInstanceId: "desktop" }),
    heartbeat: async () => { throw new Error("Lease rejected"); },
    onLeaseChanged: () => {},
    retryDelayMs: 1_000,
  });
  cleanups.push(() => runtime.dispose());
  return { host, advance: (ms: number) => runBoundary(clock.adjust(ms)) };
}

describe("lease-owned browser dispatch", () => {
  it("reserves correlation before a pending dispatch yields and releases it after failure", async () => {
    const { host, advance } = setup();
    await host.start();
    const lease = host.currentLease!;
    let reject = (_cause: Error) => {};
    const pending = new Promise<void>((_resolve, fail) => { reject = fail; });
    const events: string[] = [];
    expect(host.startRequest(lease, '["request",1]', new AbortController(), () => {
      events.push("dispatch");
      return pending;
    }, () => { events.push("cleanup"); })).toBe(true);
    expect(host.startRequest(lease, '["request",1]', new AbortController(), async () => {
      events.push("duplicate");
    }, () => { events.push("duplicate cleanup"); })).toBe(false);
    reject(new Error("Target unavailable"));
    await advance(0);
    expect(events).toEqual(["dispatch", "cleanup"]);
    expect(host.startRequest(lease, '["request",1]', new AbortController(), async () => {
      events.push("retry");
    }, () => { events.push("retry cleanup"); })).toBe(true);
    await advance(0);
    expect(events).toEqual(["dispatch", "cleanup", "retry", "retry cleanup"]);
  });

  it("cancels only the matching request id and sequence", async () => {
    const { host, advance } = setup();
    await host.start();
    const controller = new AbortController();
    let released = 0;
    host.startRequest(host.currentLease!, '["request",1]', controller, () => new Promise(() => {}), () => { released += 1; });
    host.cancelRequest('["request",2]');
    await advance(1_000);
    expect(controller.signal.aborted).toBe(false);
    expect(released).toBe(0);
    host.cancelRequest('["request",1]');
    await advance(0);
    expect(controller.signal.aborted).toBe(true);
    expect(released).toBe(1);
  });

  it("interrupts dispatch on lease replacement and rejects the old lease", async () => {
    const { host, advance } = setup();
    await host.start();
    const lease = host.currentLease!;
    const controller = new AbortController();
    let complete = () => {};
    const pending = new Promise<void>((resolve) => { complete = resolve; });
    const events: string[] = [];
    host.startRequest(lease, '["request",1]', controller, () => pending.then(() => {
      if (!controller.signal.aborted) events.push("response");
    }), () => { events.push("cleanup"); });
    await host.pulse();
    await advance(0);
    expect(host.currentLease?.generation).toBe(2);
    expect(controller.signal.aborted).toBe(true);
    expect(events).toEqual(["cleanup"]);
    expect(host.startRequest(lease, '["request",2]', new AbortController(), async () => {
      events.push("stale dispatch");
    }, () => { events.push("stale cleanup"); })).toBe(false);
    complete();
    await advance(60_000);
    expect(events).toEqual(["cleanup"]);
  });
});
