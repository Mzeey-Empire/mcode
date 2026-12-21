import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import { getMcodeDir, logger, resolveThreadPlanFile } from "@mcode/shared";
import type { PlanVersion } from "@mcode/contracts/models/plan";
import { Cause, Deferred, Effect, Exit } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { AgentFeatureResources } from "../composition/agent-feature-effects.js";

class PlanFileFailure {
  readonly _tag = "PlanFileFailure";
  constructor(readonly cause: unknown) {}
}

function fileIO<A>(operation: () => Promise<A>): Effect.Effect<A, PlanFileFailure> {
  return Effect.tryPromise({ try: operation, catch: cause => new PlanFileFailure(cause) });
}

/** Serializes atomic file projections and reads the latest row when each write starts. */
export class PlanFileWriter {
  private readonly pending = new Map<string, Deferred.Deferred<void>>();
  private resources = AgentFeatureResources.make();
  private runner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary };

  constructor(private readonly readPlans: (threadId: string) => readonly PlanVersion[],
    private readonly mcodeDir: () => string = getMcodeDir) {}

  /** Bind projections to the feature layer's persistence lifetime before accepting writes. */
  bindResources(resources: typeof AgentFeatureResources.Service, runner: BoundaryRunner<never>): void {
    this.resources = resources;
    this.runner = runner;
  }

  /** Mirror the latest non-superseded committed version, preserving its exact text. */
  write(threadId: string): Promise<void> {
    return this.enqueue(threadId, () => this.project(threadId));
  }

  /** Resolve the same private path used by projections and provider wire text. */
  path(threadId: string): string {
    return resolveThreadPlanFile(this.mcodeDir(), threadId);
  }

  /** Serialize the immutable Implement snapshot after any earlier projection. */
  writeSnapshot(threadId: string, contentMd: string): Promise<void> {
    return this.enqueue(threadId, () => this.writeContent(threadId, contentMd));
  }

  private enqueue(threadId: string, write: () => Effect.Effect<void, PlanFileFailure>): Promise<void> {
    if (this.resources.closed) return this.runner.run(Effect.interrupt);
    const preceding = this.pending.get(threadId);
    const settled = Deferred.makeUnsafe<void>();
    this.pending.set(threadId, settled);
    const task = Effect.gen({ self: this }, function* () {
      if (preceding) yield* Deferred.await(preceding);
      if (this.resources.closed) return yield* Effect.interrupt;
      // Once filesystem I/O starts, finish the atomic rename before disposal returns.
      yield* Effect.suspend(write).pipe(Effect.uninterruptible);
    }).pipe(Effect.ensuring(Effect.sync(() => {
      Deferred.doneUnsafe(settled, Effect.void);
      if (this.pending.get(threadId) === settled) this.pending.delete(threadId);
    })), Effect.mapError(failure => failure.cause));
    return this.resources.runAcknowledged(this.runner, Effect.exit(task)).then(exit => {
      if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
      return exit.value;
    });
  }

  /** A derived file failure must not invalidate an already committed version. */
  async writeAfterCommit(threadId: string): Promise<void> {
    try {
      await this.write(threadId);
    } catch (error) {
      logger.error("Failed to project committed plan file", {
        threadId, error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private project(threadId: string): Effect.Effect<void, PlanFileFailure> {
    return Effect.suspend(() => {
      const latest = this.readPlans(threadId).filter((plan) => plan.status !== "superseded")
        .sort((a, b) => b.version - a.version)[0];
      return latest ? this.writeContent(threadId, latest.contentMd) : Effect.void;
    });
  }

  private writeContent(threadId: string, contentMd: string): Effect.Effect<void, PlanFileFailure> {
    return Effect.scoped(Effect.gen({ self: this }, function* () {
      const destination = this.path(threadId);
      yield* fileIO(() => NodeFSPromises.mkdir(NodePath.dirname(destination), { recursive: true }));
      const temporary = yield* Effect.acquireRelease(
        Effect.sync(() => `${destination}.${NodeCrypto.randomUUID()}.tmp`),
        path => Effect.promise(() => NodeFSPromises.rm(path, { force: true })),
      );
      yield* fileIO(() => NodeFSPromises.writeFile(temporary, contentMd, { encoding: "utf8", flag: "wx" }));
      yield* fileIO(() => NodeFSPromises.rename(temporary, destination));
    }));
  }
}
