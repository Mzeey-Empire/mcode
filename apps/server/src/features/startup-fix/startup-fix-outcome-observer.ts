import type { CanonicalAgentEvent, CanonicalAgentEventEnvelope } from "@mcode/contracts/compat/agent-model";
import { logger } from "@mcode/shared";
import { subscribeCommittedCanonicalEvents } from "../agents/canonical/committed-canonical-events.js";
import type { CommittedCanonicalEventsSubscription } from "../thread-startup/startup-agent-phase-observer.js";
import type { ThreadStartupService } from "../thread-startup/thread-startup-service.js";
import type { StartupFixStore } from "./startup-fix-store.js";

function outcome(event: CanonicalAgentEvent) {
  switch (event.type) {
    case "turn.completed": return "completed";
    case "turn.errored":
    case "turn.interrupted": return "failed";
    case "turn.cancelled": return "stopped";
    default: return undefined;
  }
}

/** Settles the first committed terminal Turn, including outcomes before thread binding returns. */
export class StartupFixOutcomeObserver {
  private unsubscribe: (() => void) | undefined;
  private readonly pending = new Map<string, Promise<void>>();

  constructor(
    private readonly store: StartupFixStore,
    private readonly startups: Pick<ThreadStartupService, "findByThreadId">,
    private readonly subscribe: CommittedCanonicalEventsSubscription = subscribeCommittedCanonicalEvents,
  ) {}

  /** Begin observing committed outcomes once. */
  start(): void {
    this.unsubscribe ??= this.subscribe((events) => this.observe(events));
  }

  /** Unsubscribe and drain already accepted outcomes. */
  async stop(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    await Promise.all(this.pending.values());
  }

  private observe(events: readonly CanonicalAgentEventEnvelope[]): void {
    for (const event of events) {
      const state = outcome(event.payload);
      if (!state) continue;
      const startup = this.startups.findByThreadId(event.routing.threadId);
      const fix = startup && this.store.get(startup.startupId);
      if (!fix || fix.state !== "running") continue;
      this.enqueue(fix.fixId, state);
    }
  }

  private enqueue(fixId: string, state: "completed" | "failed" | "stopped"): void {
    const next = (this.pending.get(fixId) ?? Promise.resolve())
      .then(async () => { await this.store.settle(fixId, state, state === "stopped" ? "user" : null); })
      .catch((error: unknown) => { logger.error("Startup fix settlement failed", { fixId, error }); });
    this.pending.set(fixId, next);
    void next.finally(() => {
      if (this.pending.get(fixId) === next) this.pending.delete(fixId);
    });
  }
}
