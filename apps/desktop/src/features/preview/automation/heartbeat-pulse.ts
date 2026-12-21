import { Effect } from "effect";
import { startBoundary, type BoundaryRunner } from "@mcode/shared/effect";

/** IPC channel used to subscribe a renderer to Browser host heartbeat pulses. */
export const BROWSER_AUTOMATION_HEARTBEAT_SUBSCRIBE_CHANNEL =
  "preview:automation.heartbeat.subscribe";

/** IPC channel used to deliver Browser host heartbeat pulses. */
export const BROWSER_AUTOMATION_HEARTBEAT_CHANNEL = "preview:automation.heartbeat";

/** Interval for the Electron main Browser host heartbeat clock. */
export const BROWSER_AUTOMATION_HEARTBEAT_INTERVAL_MS = 10_000;

interface BrowserAutomationHeartbeatSender {
  isDestroyed(): boolean;
  send(channel: string): void;
  once(event: "destroyed", callback: () => void): void;
  removeListener?(event: "destroyed", callback: () => void): void;
}

/** Pulses subscribed renderers from Electron main, outside Chromium timer throttling. */
export class BrowserAutomationHeartbeatPulse {
  private readonly subscribers = new Map<BrowserAutomationHeartbeatSender, () => void>();
  private stop: (() => void) | null = null;

  constructor(private readonly runner: Pick<BoundaryRunner<never>, "start"> = { start: startBoundary }) {}

  /** Adds one renderer and sends its first pulse immediately. */
  subscribe(sender: BrowserAutomationHeartbeatSender): void {
    if (sender.isDestroyed() || this.subscribers.has(sender)) return;
    const onDestroyed = () => this.remove(sender);
    this.subscribers.set(sender, onDestroyed);
    sender.once("destroyed", onDestroyed);
    sender.send(BROWSER_AUTOMATION_HEARTBEAT_CHANNEL);
    if (this.stop === null) {
      this.stop = this.runner.start(Effect.scoped(Effect.gen({ self: this }, function* () {
        yield* Effect.acquireRelease(Effect.void, () => Effect.sync(() => this.clearSubscribers()));
        while (true) {
          yield* Effect.sleep(BROWSER_AUTOMATION_HEARTBEAT_INTERVAL_MS);
          this.pulse();
        }
      })));
    }
  }

  private pulse(): void {
    for (const sender of this.subscribers.keys()) {
      if (sender.isDestroyed()) {
        this.remove(sender);
      } else {
        sender.send(BROWSER_AUTOMATION_HEARTBEAT_CHANNEL);
      }
    }
  }

  private remove(sender: BrowserAutomationHeartbeatSender): void {
    const onDestroyed = this.subscribers.get(sender);
    if (onDestroyed) sender.removeListener?.("destroyed", onDestroyed);
    this.subscribers.delete(sender);
    if (this.subscribers.size === 0) {
      this.dispose();
    }
  }

  /** Stops the clock and removes renderer destruction listeners. */
  dispose(): void {
    const stop = this.stop;
    this.stop = null;
    stop?.();
    this.clearSubscribers();
  }

  private clearSubscribers(): void {
    for (const [sender, onDestroyed] of this.subscribers) sender.removeListener?.("destroyed", onDestroyed);
    this.subscribers.clear();
    this.stop = null;
  }
}
