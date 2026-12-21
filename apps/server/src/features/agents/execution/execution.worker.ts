import { gc } from "bun";
import { Context, Deferred, Effect, Layer, ManagedRuntime, Result } from "effect";
import { makeBoundaryRunner } from "@mcode/shared/effect";
import {
  ExecutionWorkerHandler,
  type ExecutionSemanticWriter,
  type ExecutionWriteReceipt,
} from "./execution-worker-handler.js";
import type { ExecutionWorkerInbound, ExecutionWorkerOutbound } from "./execution-worker-port.js";
import { restoreExecutionWriterFailure, type ExecutionWriterFailure } from "./execution-writer-failure.js";

interface PendingWrite {
  readonly rpcId: number;
  readonly operationId: string;
  readonly receipt: Deferred.Deferred<ExecutionWriteReceipt, Error>;
}

class ExecutionWriterRpcFailure extends Error {
  readonly _tag = "ExecutionWriterRpcFailure";
  constructor(readonly failure: ExecutionWriterFailure = { name: "Error", message: "Execution writer RPC unavailable" }) {
    super(failure.message);
  }
}

let nextRpcId = 1;
let pendingWrite: PendingWrite | undefined;
let commandCompleted: Deferred.Deferred<void> | undefined;
let closed = false;
let closing: Promise<void> | undefined;
let handler: ExecutionWorkerHandler | undefined;

const writer: ExecutionSemanticWriter = {
  transact: async (operation) => {
    const result = await runner.run(Effect.result(Effect.scoped(Effect.gen(function* () {
      if (closed || pendingWrite) return yield* Effect.fail(new Error("Execution writer RPC unavailable"));
      const receipt = yield* Deferred.make<ExecutionWriteReceipt, Error>();
      const pending = yield* Effect.acquireRelease(Effect.sync(() => {
        const acquired = { rpcId: nextRpcId++, operationId: operation.operationId, receipt };
        pendingWrite = acquired;
        return acquired;
      }), (acquired) => Effect.gen(function* () {
        if (pendingWrite === acquired) pendingWrite = undefined;
        yield* Deferred.fail(acquired.receipt, new ExecutionWriterRpcFailure());
      }));
      yield* Effect.try({
        try: () => post({ kind: "writer-request", rpcId: pending.rpcId, operation }),
        catch: (cause) => cause instanceof Error ? cause : new ExecutionWriterRpcFailure(),
      });
      return yield* Deferred.await(receipt);
    }))));
    if (Result.isFailure(result)) throw result.failure;
    return result.success;
  },
  released: (execution, lease) => { if (!closed) post({ kind: "writer-released", execution, lease }); },
};

class WorkerResources extends Context.Service<WorkerResources, Result.Result<ExecutionWorkerHandler, unknown>>()(
  "@mcode/server/ExecutionWorkerResources",
) {}

const runtime = ManagedRuntime.make(Layer.effect(WorkerResources, Effect.result(Effect.gen(function* () {
  const acquired = yield* Effect.acquireRelease(Effect.try({
    try: () => new ExecutionWorkerHandler(writer), catch: (cause) => cause,
  }), () => Effect.gen(function* () {
    handler = undefined;
    const pending = pendingWrite;
    pendingWrite = undefined;
    if (pending) yield* Deferred.fail(pending.receipt, new ExecutionWriterRpcFailure());
  }));
  handler = acquired;
  yield* Effect.acquireRelease(Effect.sync(() => {
    globalThis.addEventListener("messageerror", failWorker);
    globalThis.onmessage = (event: MessageEvent<ExecutionWorkerInbound>): void => {
      runner.start(Effect.gen(function* () {
        const result = yield* Effect.result(receive(event.data));
        if (Result.isFailure(result)) failWorker();
      }));
    };
  }), () => Effect.sync(() => {
    globalThis.onmessage = null;
    globalThis.removeEventListener("messageerror", failWorker);
  }));
  // Readiness is part of startup so a failed parent notification releases acquired resources.
  yield* Effect.try({ try: () => post({ kind: "ready" }), catch: (cause) => cause });
  return acquired;
}))));
const runner = makeBoundaryRunner(runtime);
runner.start(Effect.gen(function* () {
  const resources = yield* WorkerResources;
  if (Result.isFailure(resources)) failWorker();
}));

function receive(message: ExecutionWorkerInbound): Effect.Effect<void, unknown> {
  return Effect.gen(function* () {
    switch (message.kind) {
      case "command":
        yield* handleCommand(message.request);
        return;
      case "writer-receipt":
        yield* finishWrite(message.rpcId, message.receipt);
        return;
      case "writer-failure": {
        const pending = pendingWrite;
        if (!pending || pending.rpcId !== message.rpcId) {
          failWorker();
          return;
        }
        pendingWrite = undefined;
        yield* Deferred.fail(pending.receipt, message.failure.observationRejected
          ? restoreExecutionWriterFailure(message.failure) : new ExecutionWriterRpcFailure(message.failure));
        return;
      }
      case "close":
        void closeWorker();
        return;
      default: {
        const exhaustive: never = message;
        throw new Error(`Unknown execution worker input: ${String(exhaustive)}`);
      }
    }
  });
}

function finishWrite(rpcId: number, receipt: ExecutionWriteReceipt): Effect.Effect<void> {
  return Effect.gen(function* () {
    const pending = pendingWrite;
    if (!pending || pending.rpcId !== rpcId || pending.operationId !== receipt.operationId) {
      failWorker();
      return;
    }
    pendingWrite = undefined;
    yield* Deferred.succeed(pending.receipt, receipt);
  });
}

function handleCommand(request: Extract<ExecutionWorkerInbound, { kind: "command" }>["request"]): Effect.Effect<void> {
  return Effect.gen(function* () {
    const current = handler;
    if (closed || commandCompleted || !current) {
      failWorker();
      return;
    }
    const completed = yield* Deferred.make<void>();
    commandCompleted = completed;
    yield* Effect.gen(function* () {
      const result = yield* Effect.result(Effect.tryPromise({
        try: () => current.handle(request), catch: (cause) => cause,
      }));
      if (Result.isSuccess(result)) {
        if (!closed) {
          post({ kind: "command-reply", reply: result.success });
          if (result.success.result.kind === "released" && current.isIdle) gc(true);
        }
      } else if (result.failure instanceof ExecutionWriterRpcFailure) {
        post({ kind: "command-reply", reply: { requestId: request.requestId,
          execution: request.execution, lease: request.lease, ordinal: request.ordinal,
          result: { kind: "rejected", reason: result.failure.failure.admissionReason ?? "writer-failure",
            failure: result.failure.failure } } });
      } else {
        failWorker();
      }
    }).pipe(Effect.ensuring(Effect.gen(function* () {
      commandCompleted = undefined;
      yield* Deferred.succeed(completed, undefined);
    })));
  });
}

function failWorker(): void {
  if (closed) return;
  try { post({ kind: "fatal" }); }
  finally { void closeWorker(); }
}

function closeWorker(): Promise<void> {
  if (closing) return closing;
  closed = true;
  // Settle the RPC through its existing failure boundary before disposal interrupts runtime fibers.
  closing = runner.run(Effect.gen(function* () {
    const pending = pendingWrite;
    const completed = commandCompleted;
    if (pending) {
      yield* Deferred.fail(pending.receipt, new ExecutionWriterRpcFailure());
      if (completed) yield* Deferred.await(completed);
    }
  })).then(() => runtime.dispose()).then(() => {
    try { post({ kind: "closed" }); }
    finally { globalThis.close(); }
  });
  return closing;
}

function post(message: ExecutionWorkerOutbound): void {
  globalThis.postMessage(message);
}
