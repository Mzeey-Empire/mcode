import "reflect-metadata";
import * as NodeCrypto from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Effect, Exit, Fiber, Layer } from "effect";
import { runWithLayer } from "../../../../../../../../packages/shared/src/effect/testing.js";
import { expireTurnRevert } from "../../../../agents/turns/persistence/turn-revert-write-operations.js";
import { RealGitExecutor } from "../../../git/execution/real-git-executor.js";
import { SnapshotService } from "../../snapshots/snapshot-service.js";
import { SnapshotRefPins, formatPinRef } from "../../snapshots/snapshot-ref-pins.js";
import { hostRuntime } from "@mcode/shared/node/host-runtime";
import { TurnRevertValidationError } from "../turn-revert-model.js";
import { revertFixture, committed } from "./turn-revert-fixture.js";

const timeout = 180_000;
let fixture: Awaited<ReturnType<typeof revertFixture>> | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  if (fixture) await fixture.close();
  fixture = undefined;
});

async function interruptDuring<A, E>(operation: Effect.Effect<A, E>, admitted: Promise<void>, release: () => void) {
  const result = await runWithLayer(Effect.gen(function* () {
    const writing = yield* Effect.forkChild(operation);
    yield* Effect.promise(() => admitted);
    let interruptionFinished = false;
    const interrupting = yield* Effect.forkChild(Fiber.interrupt(writing).pipe(
      Effect.tap(() => Effect.sync(() => { interruptionFinished = true; })),
    ));
    yield* Effect.yieldNow;
    const finishedBeforeRecord = interruptionFinished;
    release();
    yield* Fiber.join(interrupting);
    return { finishedBeforeRecord, exit: yield* Fiber.await(writing) };
  }), Layer.empty);
  expect(result.finishedBeforeRecord).toBe(false);
  expect(Exit.hasInterrupts(result.exit)).toBe(true);
}

describe("diff and revert Effect boundaries", () => {
  it.each(["apply", "undo"] as const)("records %s before honoring interruption after the first file write", async (kind) => {
    const f = fixture = await revertFixture();
    f.write("a", "before a\n");
    f.write("b", "before b\n");
    const turn = await f.turn("one", () => { f.write("a", "after a\n"); f.write("b", "after b\n"); });
    const input = await f.request(turn.messageId);
    const forward = kind === "undo" ? committed(await f.service().apply(input)) : null;
    const admitted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const service = f.service(async (point, writes) => {
      if (point === "afterWrite" && writes === 1) {
        admitted.resolve();
        await release.promise;
      }
    });
    const requestId = forward ? NodeCrypto.randomUUID() : input.requestId;
    const operation = forward
      ? service.undoEffect({ threadId: "thread", revertId: forward.revert.id, requestId })
      : service.applyEffect(input);

    await interruptDuring(operation, admitted.promise, () => release.resolve());

    expect(f.read("a")).toEqual(Buffer.from(kind === "apply" ? "before a\n" : "after a\n"));
    expect(f.read("b")).toEqual(Buffer.from(kind === "apply" ? "before b\n" : "after b\n"));
    const recorded = f.store.byRequest(requestId);
    expect(recorded?.state).toBe("committed");
    expect(f.published.map((result) => result.status)).toEqual(forward ? ["reverted", "reverted"] : ["reverted"]);
    expect(await service.preview({ threadId: "thread", messageId: turn.messageId, scope: { kind: "turn" } }))
      .toMatchObject({ status: kind === "apply" ? "nothing_to_revert" : "ready" });
  }, timeout);

  it("records recovery expiration before honoring interruption after deleting the snapshot recovery ref", async () => {
    const f = fixture = await revertFixture();
    f.write("a", "before\n");
    const turn = await f.turn("one", () => f.write("a", "after\n"));
    const request = await f.request(turn.messageId);
    const result = committed(await f.service().apply(request));
    const row = f.store.byRequest(request.requestId);
    if (!row?.recoveryRef) throw new Error("Missing recovery pin");
    const ref = row.recoveryRef;
    f.db.prepare("UPDATE turn_reverts SET created_at = ? WHERE id = ?").run("2000-01-01T00:00:00.000Z", result.revert.id);
    const admitted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const execute = f.writer.execute.bind(f.writer);
    vi.spyOn(f.writer, "execute").mockImplementation(async (...args) => {
      if (args[0] === expireTurnRevert) {
        expect(f.git("for-each-ref", "--format=%(refname)", ref)).toBe("");
        expect(f.store.get(row.id)?.recoveryRef).toBe(ref);
        admitted.resolve();
        await release.promise;
      }
      return execute(...args);
    });

    await interruptDuring(f.pins.sweepEffect(), admitted.promise, () => release.resolve());

    expect(f.git("for-each-ref", "--format=%(refname)", ref)).toBe("");
    expect(f.store.get(row.id)?.recoveryRef).toBeNull();
    expect(f.read("a")).toEqual(Buffer.from("before\n"));
  }, timeout);

  it("finishes pinning a captured baseline before honoring interruption", async () => {
    const f = fixture = await revertFixture();
    f.write("a", "baseline\n");
    const tree = await f.snapshots.captureRef(f.cwd);
    const pin = { kind: "baseline", threadId: "thread", executionId: "execution" } as const;
    const ref = formatPinRef(f.storeId, pin);
    const git = new RealGitExecutor();
    const exec = git.exec.bind(git);
    const admitted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.spyOn(git, "exec").mockImplementation(async (args, options) => {
      if (args.includes("update-ref") && args.includes(ref)) {
        admitted.resolve();
        await release.promise;
      }
      return exec(args, options);
    });
    const pins = new SnapshotRefPins(git, f.storeId, f.db, f.writer, f.lock, f.snapshots, hostRuntime);

    await interruptDuring(pins.captureBaselineEffect(f.cwd, "thread", "execution"), admitted.promise, () => release.resolve());

    expect(f.git("rev-parse", `${ref}^{tree}`)).toBe(tree);
    expect(f.read("a")).toEqual(Buffer.from("baseline\n"));
  }, timeout);

  it.each(["compareTrees", "getDiff", "getDiffStats", "validateRef"] as const)("rethrows the original Git error from %s", async (method) => {
    const original = Object.assign(new TypeError("repository access denied"), { code: "EACCES" });
    const git = new RealGitExecutor();
    vi.spyOn(git, "exec").mockRejectedValue(original);
    const snapshots = new SnapshotService(git);
    const operation = method === "validateRef"
      ? snapshots.validateRef("/repo", "before")
      : snapshots[method]("/repo", "before", "after");
    await expect(operation).rejects.toBe(original);
  });

  it("rethrows the original preview I/O error and preserves the Undo validation class and message", async () => {
    const f = fixture = await revertFixture();
    f.write("a", "before\n");
    const turn = await f.turn("one", () => f.write("a", "after\n"));
    const original = Object.assign(new TypeError("worktree access denied"), { code: "EACCES" });
    vi.spyOn(f.deps, "busy").mockRejectedValue(original);
    const service = f.service();

    await expect(service.preview({ threadId: "thread", messageId: turn.messageId, scope: { kind: "turn" } })).rejects.toBe(original);
    const undo = service.undo({ threadId: "thread", revertId: "missing", requestId: "request" });
    await expect(undo).rejects.toBeInstanceOf(TurnRevertValidationError);
    await expect(undo).rejects.toMatchObject({ message: "Revert not found in thread" });
  }, timeout);
});
