import "reflect-metadata";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { Database } from "bun:sqlite";
import { Effect } from "effect";
import { container } from "tsyringe";
import { expect, it } from "vitest";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
// Match bootstrap's module loading order before resolving feature services.
import { setupContainer } from "../../../../application/composition/container.js";
import { ApplicationDatabaseWriter } from "../../../../runtime/persistence/sqlite/application-database-writer.js";
import { ExecutionMailbox } from "../execution-mailbox.js";
import type { ExecutionWorkerPort, ExecutionWorkerReply, ExecutionWorkerRequest } from "../execution-mailbox-protocol.js";
import type { ExecutionMailboxCommand } from "../execution-mailbox-scheduler.js";
import type { ExecutionWorkCommand, ExecutionWorkerResult, ExecutionWriteReceipt } from "../execution-worker-handler.js";

type Command = ExecutionMailboxCommand<ExecutionWorkCommand>;
class FakeWorker implements ExecutionWorkerPort<Command, ExecutionWorkerResult> {
  onmessage: ((event: MessageEvent<ExecutionWorkerReply<ExecutionWorkerResult>>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  onclose: (() => void) | null = null;
  terminations = 0;
  postMessage(_request: ExecutionWorkerRequest<Command>): void {}
  terminate(): void { this.terminations += 1; }
}
const runner = { run: runBoundary, start: startBoundary };
const options = {
  workerCount: 2,
  limits: { maxPending: 8, maxPendingBytes: 800, reservedControl: 2, reservedControlBytes: 200,
    maxPerExecutionPending: 4, maxPerExecutionBytes: 400, reservedPerExecutionControl: 1, reservedPerExecutionControlBytes: 100 },
};
async function service() {
  return runBoundary(Effect.provide(ExecutionMailbox, ExecutionMailbox.layer));
}

it("removes every pool listener and terminates each worker exactly once at disposal", async () => {
  const mailbox = await service();
  const workers: FakeWorker[] = [];
  const coordinator = mailbox.initialize({ interruptWorkerLoss: async () => { throw new Error("unexpected loss"); }, released: () => {} }, {
    ...options, createWorker: () => { const worker = new FakeWorker(); workers.push(worker); return worker; },
  }, runner);
  try {
    expect(workers).toHaveLength(2);
    for (const worker of workers) {
      expect(typeof worker.onmessage).toBe("function");
      expect(typeof worker.onerror).toBe("function");
      expect(typeof worker.onclose).toBe("function");
    }
    await mailbox.close();
    await mailbox.close();
    for (const worker of workers) {
      expect([worker.onmessage, worker.onerror, worker.onclose, worker.terminations]).toEqual([null, null, null, 1]);
    }
    expect(coordinator.scheduler.claim({ threadId: "closed", turnId: "turn", executionId: "execution" }, 1)).toEqual({ kind: "shutdown" });
  } finally { await mailbox.close(); }
});

it("interrupts active recovery at disposal and fences later recovery attempts and late receipts", async () => {
  const mailbox = await service();
  const workers: FakeWorker[] = [];
  let recoveries = 0;
  let releases = 0;
  let finish: (receipt: ExecutionWriteReceipt) => void = () => {};
  let started: () => void = () => {};
  const recoveryStarted = new Promise<void>((resolve) => { started = resolve; });
  const held = new Promise<ExecutionWriteReceipt>((resolve) => { finish = resolve; });
  const coordinator = mailbox.initialize({ interruptWorkerLoss: () => { recoveries += 1; started(); return held; }, released: () => { releases += 1; } }, {
    ...options, createWorker: () => { const worker = new FakeWorker(); workers.push(worker); return worker; },
  }, runner);
  const worker = workers[0];
  if (!worker) throw new Error("Missing pool worker");
  const lateClose = worker.onclose;
  const execution = { threadId: "thread", turnId: "turn", executionId: "execution" };
  const claim = coordinator.scheduler.claim(execution, 1);
  if (claim.kind !== "claimed") throw new Error("Expected worker lease");
  expect(coordinator.scheduler.claim({ threadId: "queued", turnId: "queued-turn", executionId: "queued-execution" }, 1).kind).toBe("claimed");
  try {
    worker.onclose?.();
    await recoveryStarted;
    workers[1]?.onclose?.();
    await mailbox.close();
    expect(worker.terminations).toBe(1);
    expect((await coordinator.waitForRecovery(0)).kind).toBe("failed");
    expect((await coordinator.waitForRecovery(1)).kind).toBe("failed");
    finish({ kind: "conflict", operationId: `${claim.lease.leaseId}:worker-lost`, recoveryState: "already-terminal" });
    await held;
    await Promise.resolve();
    lateClose?.();
    expect((await coordinator.retryFailed(0)).kind).toBe("failed");
    expect(recoveries).toBe(1);
    expect(releases).toBe(0);
    expect(workers).toHaveLength(2);
    expect(worker.onclose).toBeNull();
  } finally {
    finish({ kind: "conflict", operationId: `${claim.lease.leaseId}:worker-lost`, recoveryState: "already-terminal" });
    await mailbox.close();
  }
});

it("registers the same mailbox instance that the Effect service resolves", async () => {
  const mailbox = await service();
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-mailbox-effect-"));
  const previousPath = process.env.MCODE_DB_PATH;
  container.reset();
  process.env.MCODE_DB_PATH = NodePath.join(directory, "app.sqlite");
  try {
    await setupContainer(directory, {
      authToken: "", singleInstance: false, instanceToken: null, worktreeIdentity: null, hostname: "127.0.0.1", port: 0,
    }, { executionMailbox: mailbox, effectRunner: runner });
    expect(container.resolve(ExecutionMailbox.key)).toBe(mailbox);
  } finally {
    await mailbox.close();
    if (container.isRegistered(ApplicationDatabaseWriter)) await container.resolve(ApplicationDatabaseWriter).close();
    if (container.isRegistered("Database")) container.resolve<Database>("Database").close(true);
    container.reset();
    if (previousPath === undefined) delete process.env.MCODE_DB_PATH;
    else process.env.MCODE_DB_PATH = previousPath;
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});
