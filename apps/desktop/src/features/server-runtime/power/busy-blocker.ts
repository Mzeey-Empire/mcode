import { Effect } from "effect";

interface ServerBusySender {
  readonly id: number;
  once: (event: "destroyed", listener: () => void) => void;
  removeListener?: (event: "destroyed", listener: () => void) => void;
}

interface ServerPowerSaveBlocker {
  start: (reason: "prevent-app-suspension") => number;
  stop: (id: number) => void;
}

interface BusyBlockerDeps {
  blocker: ServerPowerSaveBlocker;
  log?: (...args: unknown[]) => void;
}

/** Keeps application suspension blocked while any server sender is busy. */
export class BusyBlocker {
  private readonly blocker: ServerPowerSaveBlocker;
  private readonly log: (...args: unknown[]) => void;
  private readonly busySenders = new Set<number>();
  private readonly cleanupRegistered = new Map<number, { sender: ServerBusySender; listener: () => void }>();
  private blockerId: number | null = null;
  private disposed = false;

  constructor(deps: BusyBlockerDeps) {
    this.blocker = deps.blocker;
    this.log = deps.log ?? ((...args) => console.log(...args));
  }

  /** Acquire desktop ownership before a sender can start a native blocker. */
  acquire() {
    return Effect.acquireRelease(Effect.succeed(this), (blocker) => Effect.sync(() => blocker.dispose()));
  }

  report(sender: ServerBusySender, busy: boolean): void {
    if (this.disposed) return;
    const id = sender.id;
    if (busy) {
      this.busySenders.add(id);
      if (!this.cleanupRegistered.has(id)) {
        const listener = () => {
          this.busySenders.delete(id);
          this.cleanupRegistered.delete(id);
          this.update();
        };
        this.cleanupRegistered.set(id, { sender, listener });
        sender.once("destroyed", listener);
      }
    } else {
      this.busySenders.delete(id);
    }
    this.update();
  }

  /** Release the blocker and sender listeners when desktop supervision ends. */
  dispose(): void {
    this.disposed = true;
    for (const { sender, listener } of this.cleanupRegistered.values()) {
      sender.removeListener?.("destroyed", listener);
    }
    this.cleanupRegistered.clear();
    this.busySenders.clear();
    this.update();
  }

  private update(): void {
    if (this.busySenders.size > 0) {
      if (this.blockerId === null) {
        this.blockerId = this.blocker.start("prevent-app-suspension");
        this.log("[main] Power save blocker started (server busy)");
      }
    } else if (this.blockerId !== null) {
      this.blocker.stop(this.blockerId);
      this.blockerId = null;
      this.log("[main] Power save blocker stopped (server idle)");
    }
  }
}
