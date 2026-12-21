import { Effect, ManagedRuntime } from "effect";
import { TestClock } from "effect/testing";
import * as NodeEvents from "node:events";
import { describe, expect, it } from "vitest";
import { makeBoundaryRunner, runBoundary } from "@mcode/shared/effect";
import { BrowserAutomationHeartbeatPulse } from "../heartbeat-pulse.js";

class HeartbeatSender extends NodeEvents.EventEmitter {
  readonly messages: string[] = [];
  isDestroyed(): boolean { return false; }
  send(channel: string): void { this.messages.push(channel); }
}

describe("Effect heartbeat lifetime", () => {
  it("pulses each new subscriber immediately, repeats at 10 seconds and stops after the last destruction", async () => {
    const runtime = ManagedRuntime.make(TestClock.layer());
    const runner = makeBoundaryRunner(runtime);
    try {
      await runner.run(Effect.void);
      const pulse = new BrowserAutomationHeartbeatPulse(runner);
      const first = new HeartbeatSender();
      const second = new HeartbeatSender();
      pulse.subscribe(first);
      expect(first.messages).toEqual(["preview:automation.heartbeat"]);
      await runner.run(TestClock.adjust(9_999));
      pulse.subscribe(second);
      expect(second.messages).toEqual(["preview:automation.heartbeat"]);
      expect(first.messages).toHaveLength(1);
      await runner.run(TestClock.adjust(1));
      expect(first.messages).toEqual(["preview:automation.heartbeat", "preview:automation.heartbeat"]);
      expect(second.messages).toEqual(first.messages);
      first.emit("destroyed");
      await runner.run(TestClock.adjust(10_000));
      expect(first.messages).toHaveLength(2);
      expect(second.messages).toHaveLength(3);
      second.emit("destroyed");
      await runner.run(TestClock.adjust(30_000));
      expect(second.messages).toHaveLength(3);
      expect(first.listenerCount("destroyed")).toBe(0);
      expect(second.listenerCount("destroyed")).toBe(0);
      const sleeps = await runner.run(TestClock.testClockWith((clock) => Effect.sync(() => clock.stateUnsafe().sleeps)));
      expect(sleeps).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it("runtime disposal stops the pulse and removes the surviving subscriber listener", async () => {
    const runtime = ManagedRuntime.make(TestClock.layer());
    const runner = makeBoundaryRunner(runtime);
    const clock = await runner.run(TestClock.testClockWith(Effect.succeed));
    const sender = new HeartbeatSender();
    new BrowserAutomationHeartbeatPulse(runner).subscribe(sender);
    await runner.run(TestClock.adjust(10_000));
    expect(sender.messages).toEqual(["preview:automation.heartbeat", "preview:automation.heartbeat"]);
    await runtime.dispose();
    await runBoundary(clock.adjust(30_000));
    expect(sender.messages).toHaveLength(2);
    expect(sender.listenerCount("destroyed")).toBe(0);
    expect(clock.stateUnsafe().sleeps).toEqual([]);
  });
});
