import * as NodeCrypto from "node:crypto";
import { Data, Effect, Exit, Fiber, Result, Scope } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import type { PullRequestWakeService } from "../../pull-requests/status/pull-request-wake-service.js";
import { logger } from "@mcode/shared";
import { diag, type EventPayload } from "@mcode/shared/diagnostics";
import type { Thread } from "@mcode/contracts/models/thread";
import type { DelegatedTaskService } from "./delegated-task-service.js";
import type { ThreadRepo } from "../persistence/thread-repo.js";
import type { CanonicalAgentBoundary } from "../../agents/canonical/canonical-agent-boundary.js";
import type { MessageRepo } from "../../agents/conversation/persistence/message-repo.js";
import type { TurnSteerRepo } from "../../agents/steering/persistence/turn-steer-repo.js";
import type { TurnSteerService } from "../../agents/steering/turn-steer-service.js";
import type { TurnSteerRuntime } from "../../agents/steering/turn-steer-runtime-port.js";
import type { SendMessageCommand } from "../../agents/turns/turn-admission-dispatch-coordinator.js";
import { threadContinuationSettings } from "../../agents/recovery/turn-recovery-service.js";
import type { PlannedRestart } from "../../agents/recovery/planned-restart/index.js";

type WakeTimer = ReturnType<typeof setTimeout> | number | (() => void);

/** Timer operations used to schedule and cancel Coordinator wakes. */
export interface CoordinatorWakeClock {
  setTimeout(callback: () => Promise<void>, delay: number): WakeTimer;
  clearTimeout(timer: WakeTimer): void;
}

/** Task state and delivery ports required by Coordinator wakes. */
export interface CoordinatorWakeDeps {
  effectRunner?: BoundaryRunner<never>;
  tasks: Pick<DelegatedTaskService, "noticeTasks" | "coordinatorsWithUncoveredNotices" | "hasUncoveredNotices" | "claimNotices" | "settleNotices" | "returnNotices">;
  pullRequests?: PullRequestWakeService;
  threads: Pick<ThreadRepo, "findById">;
  canonical: Pick<CanonicalAgentBoundary, "loadLatestTurn">;
  messages: Pick<MessageRepo, "findById">;
  steers: Pick<TurnSteerRepo, "find">;
  steer: Pick<TurnSteerService, "steer">;
  /** A pending restart continuation must start first: a wake turn would make it stale, and it would be dropped. */
  plannedRestart: Pick<PlannedRestart, "isPending">;
  runtime: Pick<TurnSteerRuntime, "runningTurn"> & {
    isActive(threadId: string): boolean;
    sendMessage(command: SendMessageCommand): Promise<void>;
  };
}

const systemClock: CoordinatorWakeClock = {
  setTimeout: (callback, delay) => startBoundary(Effect.callback<void>((resume) => {
    const timer = setTimeout(() => { void callback(); resume(Effect.void); }, delay).unref();
    return Effect.sync(() => clearTimeout(timer));
  })),
  clearTimeout: (timer) => { if (typeof timer === "function") timer(); else clearTimeout(timer); },
};

type HoldReason = Extract<EventPayload<"delegate.wake">, { outcome: "held" }>["reason"];

const SETTLE_DELAY_MS = 1_000;
const MAX_BACKOFF_MS = 300_000;

class CoordinatorWakeError extends Data.TaggedError("CoordinatorWakeError")<{
  readonly cause: unknown;
}> {}

/** Coalesces task changes and delivers one batch when its Coordinator can accept it. */
export class CoordinatorWakeService {
  private readonly scope = Scope.makeUnsafe("parallel");
  private readonly timers = new Map<string, Scope.Closeable>();
  private readonly running = new Map<string, Promise<void>>();
  private readonly dirty = new Set<string>();
  private readonly noSteer = new Map<string, string>();
  private readonly failures = new Map<string, number>();
  private disposed = false;
  private stopping: Promise<void> | undefined;
  private readonly effectRunner: BoundaryRunner<never>;

  constructor(private readonly deps: CoordinatorWakeDeps, private readonly clock: CoordinatorWakeClock = systemClock) {
    this.effectRunner = deps.effectRunner ?? { run: runBoundary, start: startBoundary };
  }

  private async runOwned(operation: () => Promise<void>): Promise<void> {
    const result = await this.effectRunner.run(Effect.tryPromise({
      try: operation,
      catch: (cause) => new CoordinatorWakeError({ cause }),
    }).pipe(
      Effect.result,
      // Claims and admission receipts must settle from persisted evidence before SQLite closes.
      Effect.forkIn(this.scope, { startImmediately: true, uninterruptible: true }),
      Effect.flatMap(Fiber.join),
    ));
    if (Result.isFailure(result)) throw result.failure.cause;
  }

  /** Keep the first settle timer, or rerun once if a reconcile is already in flight. */
  nudge(coordinatorId: string): void {
    if (this.disposed) return;
    if (this.running.has(coordinatorId)) {
      this.dirty.add(coordinatorId);
      return;
    }
    if (this.timers.has(coordinatorId)) return;
    const timerScope = Scope.forkUnsafe(this.scope);
    this.timers.set(coordinatorId, timerScope);
    const reconcile = async () => {
      if (this.disposed) return;
      this.timers.delete(coordinatorId);
      this.effectRunner.start(Scope.close(timerScope, Exit.void));
      const operation = this.runOwned(() => this.reconcile(coordinatorId)).catch((error: unknown) => {
        logger.error("Coordinator wake failed", { coordinatorId, error });
      });
      this.running.set(coordinatorId, operation);
      try { await operation; } finally {
        this.running.delete(coordinatorId);
        if (this.dirty.delete(coordinatorId)) this.nudge(coordinatorId);
      }
    };
    // Existing wake tests drive Node timers or an injected clock; the scope owns their cancellation.
    this.effectRunner.start(Effect.acquireRelease(
      Effect.sync(() => this.clock.setTimeout(reconcile, this.delayFor(coordinatorId))),
      (timer) => Effect.sync(() => this.clock.clearTimeout(timer)),
    ).pipe(Scope.provide(timerScope)));
  }

  /** Settle delay, doubled per consecutive failed delivery after the first, so a broken provider is not retried every second. */
  private delayFor(coordinatorId: string): number {
    const failures = this.failures.get(coordinatorId) ?? 0;
    return Math.min(SETTLE_DELAY_MS * 2 ** Math.max(0, Math.min(failures - 1, 20)), MAX_BACKOFF_MS);
  }

  private recordDelivery(coordinatorId: string, delivered: boolean): void {
    if (delivered) this.failures.delete(coordinatorId);
    else this.failures.set(coordinatorId, (this.failures.get(coordinatorId) ?? 0) + 1);
  }

  /** Reconcile crash receipts before scheduling any pending task results. */
  recoverAtStartup(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    return this.runOwned(() => this.recover());
  }

  private async recover(): Promise<void> {
    const tasks = this.deps.tasks.noticeTasks();
    const claims = new Map(tasks.flatMap((task) => task.noticeClaim
      ? [[task.noticeClaim.wakeId, task.coordinatorThreadId] as const] : []));
    for (const receipt of this.deps.pullRequests?.receipts() ?? []) {
      if (receipt.wakeId) claims.set(receipt.wakeId, receipt.threadId);
    }
    for (const [wakeId, coordinatorId] of claims) await this.finishFromEvidence(coordinatorId, wakeId);
    for (const coordinatorId of this.deps.tasks.coordinatorsWithUncoveredNotices()) this.nudge(coordinatorId);
    for (const receipt of this.deps.pullRequests?.receipts() ?? []) this.nudge(receipt.threadId);
  }

  /** Stop timers and drain outstanding ledger writes before the database closes. */
  dispose(): Promise<void> {
    this.disposed = true;
    this.timers.clear();
    this.dirty.clear();
    return this.stopping ??= this.effectRunner.run(Scope.close(this.scope, Exit.void)).then(() => {
      this.noSteer.clear();
      this.failures.clear();
    });
  }

  /** Every task change nudges the Coordinator, so a hold is only worth recording while a result is waiting on it. */
  private hold(coordinatorId: string, reason: HoldReason): void {
    if (!this.deps.tasks.hasUncoveredNotices(coordinatorId)) return;
    diag.emit("delegate.wake", { th: coordinatorId }, () => ({ outcome: "held", reason }));
  }

  private async reconcile(coordinatorId: string): Promise<void> {
    const thread = this.deps.threads.findById(coordinatorId);
    if (this.disposed || !thread || thread.deleted_at) return;
    const turn = this.deps.runtime.runningTurn(coordinatorId);
    if (turn) {
      // A turn without the lease cannot call task_status for detail, so the result waits for a turn that can.
      if (!turn.steer || !turn.holdsDelegationLease) return this.hold(coordinatorId, "turn-without-lease");
      if (this.noSteer.get(coordinatorId) === turn.turnExecutionId) return this.hold(coordinatorId, "steer-refused");
      await this.deliverSteer(coordinatorId, turn.turnExecutionId);
      return;
    }
    if (this.deps.runtime.isActive(coordinatorId) || this.deps.plannedRestart.isPending(coordinatorId)) {
      return this.hold(coordinatorId, "busy");
    }
    await this.deliverIdle(thread);
  }

  private async deliverIdle(thread: Thread): Promise<void> {
    const coordinatorId = thread.id;
    const ending = this.deps.canonical.loadLatestTurn(coordinatorId)?.ending;
    if (ending?.outcome === "cancelled" && ending.stop.by === "user") return this.hold(coordinatorId, "user-stopped");
    this.noSteer.delete(coordinatorId);
    const batch = await this.claimIdle(coordinatorId);
    if (!batch) return;
    const { wakeId } = batch;
    if (this.disposed) { await this.finishFromEvidence(coordinatorId, wakeId); return; }
    const delivered = await this.send({ ...threadContinuationSettings(thread),
      ...batch.command, messageId: wakeId,
      permissionMode: thread.permission_mode === "full" ? "full" : "supervised", delegationWake: true });
    diag.emit("delegate.wake", { th: coordinatorId }, () => ({ outcome: "sent", wake: wakeId, reached: delivered }));
    this.recordDelivery(coordinatorId, delivered);
    if (batch.hasMore || !delivered) this.nudge(coordinatorId);
  }

  private async claimIdle(coordinatorId: string) {
    const wakeId = NodeCrypto.randomUUID();
    const batch = await this.deps.tasks.claimNotices(coordinatorId, wakeId);
    const prs = this.deps.pullRequests ? await this.deps.pullRequests.claim(coordinatorId, wakeId) : { entries: [], content: "", hasMore: false };
    if (!batch && !prs.entries.length) return null;
    const tasks = batch ?? { content: "", systemNotice: { kind: "delegated-task", presentation: "timeline" } as const, hasMore: false };
    const command: Pick<SendMessageCommand, "content" | "systemNotice" | "pullRequestWake"> = {
      content: [tasks.content, prs.content].filter(Boolean).join("\n\n"),
      systemNotice: tasks.systemNotice,
      pullRequestWake: prs.entries.length ? prs.entries : undefined,
    };
    return { wakeId, command, hasMore: tasks.hasMore || prs.hasMore };
  }

  private async deliverSteer(coordinatorId: string, turnExecutionId: string): Promise<void> {
    const batch = await this.deps.tasks.claimNotices(coordinatorId, NodeCrypto.randomUUID());
    if (!batch) return;
    if (this.disposed) return this.deps.tasks.returnNotices(batch.wakeId);
    try {
      const result = await diag.run("delegate.steer", { th: coordinatorId }, () => this.deps.steer.steer({ threadId: coordinatorId,
        turnExecutionId, messageId: batch.wakeId, content: batch.content }, { sentBy: "server", systemNotice: batch.systemNotice }), () => ({ wake: batch.wakeId }));
      if (result.status === "delivered" || result.status === "delivery_unknown") {
        diag.emit("delegate.wake", { th: coordinatorId }, () => ({ outcome: "steered", wake: batch.wakeId, reached: true }));
        await this.deps.tasks.settleNotices(batch.wakeId);
        this.recordDelivery(coordinatorId, true);
        if (batch.hasMore) this.nudge(coordinatorId);
        return;
      }
    } catch (error) {
      logger.warn("Coordinator steer was not accepted", { coordinatorId, turnExecutionId, error });
    }
    this.noSteer.set(coordinatorId, turnExecutionId);
    const reached = await this.finishFromEvidence(coordinatorId, batch.wakeId);
    diag.emit("delegate.wake", { th: coordinatorId }, () => ({ outcome: "steered", wake: batch.wakeId, reached }));
  }

  private async send(command: SendMessageCommand): Promise<boolean> {
    const wakeId = command.messageId;
    if (!wakeId) throw new Error("Coordinator wake requires a message identity");
    return new Promise<boolean>((resolve, reject) => {
      let finished = false;
      const complete = async (admitted: boolean): Promise<void> => {
        if (finished) return;
        finished = true;
        try {
          if (admitted) {
            await this.deps.tasks.settleNotices(wakeId);
            await this.deps.pullRequests?.finish(wakeId, true);
          }
          resolve(admitted || await this.finishFromEvidence(command.threadId, wakeId));
        } catch (error) { reject(error); }
      };
      void this.deps.runtime.sendMessage({ ...command,
        onAdmissionComplete: (admitted) => { void complete(admitted); },
        onRuntimeReleased: () => { void complete(false); this.nudge(command.threadId); },
      }).then(() => complete(false), (error: unknown) => {
        logger.warn("Coordinator wake admission failed", { coordinatorId: command.threadId, error });
        return complete(false);
      });
    });
  }

  private async finishFromEvidence(coordinatorId: string, wakeId: string): Promise<boolean> {
    const message = this.deps.messages.findById(wakeId);
    const steer = this.deps.steers.find(wakeId);
    const reached = message?.thread_id === coordinatorId || (steer?.threadId === coordinatorId && steer.state !== "rejected");
    if (reached) await this.deps.tasks.settleNotices(wakeId);
    else await this.deps.tasks.returnNotices(wakeId);
    await this.deps.pullRequests?.finish(wakeId, reached);
    return reached;
  }
}
