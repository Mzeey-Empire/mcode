import type { ScheduledTurnResume, TurnResumeScheduleParams } from "@mcode/contracts/models/turn-recovery";
import { logger } from "@mcode/shared";
import { Effect } from "effect";
import { startBoundary } from "@mcode/shared/effect";
import type { TurnRecoveryService } from "./turn-recovery-service.js";
import { TurnRecoveryError } from "./turn-recovery-error.js";
import type { TurnResumeScheduleRow, TurnResumeScheduleStore } from "./turn-resume-schedule-store.js";

const MAX_DELAY_MS = 2_147_483_647;
const MAX_SCHEDULE_MS = 31 * 24 * 60 * 60 * 1_000;
const BOOT_GRACE_MS = 15 * 60 * 1_000;
type ResumeTimer = ReturnType<typeof setTimeout> | number | (() => void);

/** Clock and timers are supplied together so deadlines can be tested without wall-clock waits. */
export interface TurnResumeSchedulerClock {
  now(): number;
  setTimeout(callback: () => Promise<void>, delay: number): ResumeTimer;
  clearTimeout(timer: ResumeTimer): void;
}

/** The agent layer owns each firing independently of the timer that admitted it. */
export interface TurnResumeSchedulerTasks {
  run(callback: (signal: AbortSignal) => Promise<void>): Promise<void>;
}

/** `firing` is set once the resume is being admitted; the entry stays so a cancellation meanwhile can still remove it. */
type ArmedResume = { row: TurnResumeScheduleRow; timer?: ResumeTimer; firing?: boolean };

const systemClock: TurnResumeSchedulerClock = {
  now: () => Date.now(),
  setTimeout: (callback, delay) => startBoundary(Effect.callback<void>((resume) => {
    const timer = setTimeout(() => { void callback(); resume(Effect.void); }, delay).unref();
    return Effect.sync(() => clearTimeout(timer));
  })),
  clearTimeout: (timer) => { if (typeof timer === "function") timer(); else clearTimeout(timer); },
};

/** Restores and executes explicit resume intents for usage-limited turns, using the same admission path as Resume. */
export class TurnResumeScheduler {
  private readonly armed = new Map<string, ArmedResume>();
  private readonly firing = new Set<Promise<void>>();
  private stopping = false;

  constructor(
    private readonly store: TurnResumeScheduleStore,
    private readonly recovery: Pick<TurnRecoveryService, "requireResumableUsageLimitTurn" | "resumeTurn">,
    private readonly dispatch: Parameters<TurnRecoveryService["resumeTurn"]>[1],
    private publish: (event: { threadId: string; resume: ScheduledTurnResume | null }) => void,
    private readonly clock: TurnResumeSchedulerClock = systemClock,
    private readonly tasks?: TurnResumeSchedulerTasks,
  ) {}

  /** Bind the application's combined WebSocket and desktop push publisher before startup. */
  onChange(publish: (event: { threadId: string; resume: ScheduledTurnResume | null }) => void): void {
    this.publish = publish;
  }

  /** Persist a validated deadline and replace the thread's previous timer. */
  async schedule(input: TurnResumeScheduleParams): Promise<ScheduledTurnResume> {
    const turn = this.recovery.requireResumableUsageLimitTurn(input);
    const now = this.clock.now();
    const delay = Date.parse(input.at) - now;
    if (!Number.isFinite(delay) || delay <= 0) {
      throw new TurnRecoveryError("TURN_RECOVERY_SCHEDULE_INVALID_TIME", "Resume must be scheduled in the future");
    }
    if (delay > MAX_SCHEDULE_MS) {
      throw new TurnRecoveryError("TURN_RECOVERY_SCHEDULE_TOO_FAR", "Resume cannot be scheduled more than 31 days ahead");
    }
    this.disarm(input.threadId);
    const entry: ArmedResume = { row: { threadId: input.threadId, turnId: input.turnId,
      executionId: turn.executionId, runAt: input.at, createdAt: new Date(now).toISOString() } };
    this.armed.set(input.threadId, entry);
    await this.store.upsert(entry.row);
    const resume = { turnId: input.turnId, at: input.at };
    if (this.armed.get(input.threadId) === entry) {
      try {
        this.recovery.requireResumableUsageLimitTurn(input);
      } catch (error) {
        await this.unschedule(input.threadId);
        throw error;
      }
      this.arm(entry);
      this.publish({ threadId: input.threadId, resume });
    }
    return resume;
  }

  /** Cancel immediately in memory, then publish only after the durable deletion. */
  async unschedule(threadId: string): Promise<void> {
    if (!this.armed.has(threadId) && !this.store.get(threadId)) return;
    this.disarm(threadId);
    await this.store.delete(threadId);
    this.publish({ threadId, resume: null });
  }

  /**
   * Clear the schedule because a send on the thread replaces it. Once shutdown has begun admission refuses the send,
   * so the schedule stays for the next start. A resume already firing has removed its own row; it is left to that
   * resume, which a send cannot cancel the way the user can.
   */
  async unscheduleForSend(threadId: string): Promise<void> {
    if (this.stopping || this.armed.get(threadId)?.firing) return;
    await this.unschedule(threadId);
  }

  /**
   * Stop every timer when shutdown begins, because admission closes then and would refuse a resume that came due.
   * Saved schedules stay, so the next start fires them.
   */
  beginShutdown(): void {
    this.stopping = true;
    for (const entry of this.armed.values()) this.clearTimer(entry);
  }

  /** Recover deadlines after turn and startup reconciliation have finished. */
  async start(): Promise<void> {
    for (const row of this.store.listAll()) {
      this.disarm(row.threadId);
      if (this.clock.now() - Date.parse(row.runAt) > BOOT_GRACE_MS) {
        await this.store.delete(row.threadId);
        continue;
      }
      const entry: ArmedResume = { row };
      this.armed.set(row.threadId, entry);
      if (Date.parse(row.runAt) <= this.clock.now()) await this.fire(entry);
      else this.arm(entry);
    }
  }

  /** Stop timers and drain already firing admissions before the database closes. */
  async shutdown(): Promise<void> {
    this.beginShutdown();
    await Promise.all(this.firing);
  }

  private disarm(threadId: string): void {
    const entry = this.armed.get(threadId);
    if (entry) this.clearTimer(entry);
    this.armed.delete(threadId);
  }

  private clearTimer(entry: ArmedResume): void {
    if (entry.timer !== undefined) this.clock.clearTimeout(entry.timer);
    entry.timer = undefined;
  }

  private arm(entry: ArmedResume): void {
    if (this.stopping) return;
    const remaining = Date.parse(entry.row.runAt) - this.clock.now();
    entry.timer = this.clock.setTimeout(async () => {
      if (this.armed.get(entry.row.threadId) !== entry) return;
      if (Date.parse(entry.row.runAt) > this.clock.now()) this.arm(entry);
      else await this.fire(entry);
    }, Math.max(0, Math.min(remaining, MAX_DELAY_MS)));
  }

  private async fire(entry: ArmedResume): Promise<void> {
    const run = (signal?: AbortSignal) => this.fireResume(entry, signal).catch((error: unknown) => {
      logger.error("Scheduled turn resume failed", { threadId: entry.row.threadId,
        error: error instanceof Error ? error.message : String(error) });
    });
    const operation = this.tasks ? this.tasks.run(run) : run();
    this.firing.add(operation);
    try { await operation; } finally { this.firing.delete(operation); }
  }

  private async fireResume(entry: ArmedResume, signal?: AbortSignal): Promise<void> {
    const { threadId, turnId, executionId } = entry.row;
    if (this.armed.get(threadId) !== entry) return;
    const stored = this.store.get(threadId);
    await this.store.delete(threadId);
    // A send, cancellation, or replacement during the writer await wins over this callback.
    if (this.armed.get(threadId) !== entry) return;
    if (signal?.aborted) {
      await this.restore(entry, stored);
      if (this.armed.get(threadId) === entry) this.armed.delete(threadId);
      return;
    }
    entry.firing = true;
    this.publish({ threadId, resume: null });
    try {
      if (!stored || stored.executionId !== executionId) return;
      const turn = this.recovery.requireResumableUsageLimitTurn({ threadId, turnId });
      if (turn.executionId !== executionId) return;
      await this.resume(entry, stored);
    } finally {
      if (this.armed.get(threadId) === entry) this.armed.delete(threadId);
    }
  }

  /**
   * A resume refused once shutdown has begun was refused by its closed admission, so its schedule is saved again for
   * the next start, unless the user cancelled or replaced it meanwhile.
   */
  private async resume(entry: ArmedResume, stored: TurnResumeScheduleRow): Promise<void> {
    const { threadId, turnId } = stored;
    try {
      await this.recovery.resumeTurn({ threadId, turnId }, this.dispatch);
    } catch (error) {
      if (!this.stopping || this.armed.get(threadId) !== entry) throw error;
      await this.restore(entry, stored);
      logger.info("Scheduled turn resume left for the next start", { threadId,
        error: error instanceof Error ? error.message : String(error) });
    }
  }

  private async restore(entry: ArmedResume, stored: TurnResumeScheduleRow | null): Promise<void> {
    if (!stored || this.armed.get(stored.threadId) !== entry) return;
    await this.store.upsert(stored);
    this.publish({ threadId: stored.threadId, resume: { turnId: stored.turnId, at: stored.runAt } });
  }
}
