import type { Database } from "bun:sqlite";
import type { ThreadStartup } from "@mcode/contracts/thread-startup";
import { databaseWriteHandler } from "../../runtime/persistence/sqlite/database-write-operation.js";
import { ThreadStore } from "../thread-control/persistence/thread-store.js";
import { ThreadStartupStore } from "./persistence/thread-startup-store.js";
import { threadStartupWriteOperations } from "./persistence/thread-startup-write-operations.js";
import { ThreadStartupStateStore } from "./thread-startup-state-store.js";
import { threadStartupStateWriteOperations } from "./thread-startup-state-write-descriptors.js";

/** Bind raw snapshot and complete state transitions to the worker's writable connection. */
export function threadStartupWriteHandlers(db: Database): ReadonlyMap<string, (input: unknown) => unknown> {
  const store = new ThreadStartupStore(db);
  const state = (timestamp: string) => new ThreadStartupStateStore(store, () => new Date(timestamp), new ThreadStore(db));
  const operations = threadStartupStateWriteOperations;
  const mutate = <Startup extends ThreadStartup | null>(startupId: string, action: () => Startup) => {
    const previous = store.findById(startupId);
    const startup = action();
    return { startup, changed: previous?.revision !== startup?.revision };
  };
  return new Map([
    [threadStartupWriteOperations.insert.name, databaseWriteHandler(threadStartupWriteOperations.insert, (input) => store.insert(...input))],
    [threadStartupWriteOperations.update.name, databaseWriteHandler(threadStartupWriteOperations.update, (input) => store.update(...input))],
    [operations.start.name, databaseWriteHandler(operations.start, (input) => mutate(input[0][0].startupId, () => state(input[1]).start(...input[0])))],
    [operations.advance.name, databaseWriteHandler(operations.advance, (input) => mutate(input[0][0], () => state(input[1]).advance(...input[0])))],
    [operations.bindThread.name, databaseWriteHandler(operations.bindThread, (input) => mutate(input[0][0], () => state(input[1]).bindThread(...input[0])))],
    [operations.clearThreadBinding.name, databaseWriteHandler(operations.clearThreadBinding, (input) => mutate(input[0][0], () => state(input[1]).clearThreadBinding(...input[0])))],
    [operations.appendOutputs.name, databaseWriteHandler(operations.appendOutputs, (input) => mutate(input[0][0], () => state(input[1]).appendOutputs(...input[0])))],
    [operations.appendOutput.name, databaseWriteHandler(operations.appendOutput, (input) => mutate(input[0][0], () => state(input[1]).appendOutput(...input[0])))],
    [operations.complete.name, databaseWriteHandler(operations.complete, (input) => mutate(input[0][0], () => state(input[1]).complete(...input[0])))],
    [operations.block.name, databaseWriteHandler(operations.block, (input) => mutate(input[0][0], () => state(input[1]).block(...input[0])))],
    [operations.resume.name, databaseWriteHandler(operations.resume, (input) => mutate(input[0][0], () => state(input[1]).resume(...input[0])))],
    [operations.skip.name, databaseWriteHandler(operations.skip, (input) => mutate(input[0][0], () => state(input[1]).skip(...input[0])))],
    [operations.fail.name, databaseWriteHandler(operations.fail, (input) => mutate(input[0][0], () => state(input[1]).fail(...input[0])))],
    [operations.retireForDeletedThread.name, databaseWriteHandler(operations.retireForDeletedThread, (input) => mutate(input[0][0], () => state(input[1]).retireForDeletedThread(...input[0])))],
    [operations.acknowledgeFailure.name, databaseWriteHandler(operations.acknowledgeFailure, (input) => mutate(input[0][0], () => state(input[1]).acknowledgeFailure(...input[0])))],
    [operations.retryAgent.name, databaseWriteHandler(operations.retryAgent, (input) => mutate(input[0][0], () => state(input[1]).retryAgent(...input[0])))],
    [operations.cancel.name, databaseWriteHandler(operations.cancel, (input) => mutate(input[0][0], () => state(input[1]).cancel(...input[0])))],
    [operations.markCancelled.name, databaseWriteHandler(operations.markCancelled, (input) => mutate(input[0][0], () => state(input[1]).markCancelled(...input[0])))],
    [operations.createAndBindThread.name, databaseWriteHandler(operations.createAndBindThread, (input) => {
      const previous = store.findById(input[0]);
      const result = state(input[2]).createAndBindThread(input[0], input[1]);
      return { ...result, changed: previous?.revision !== result.startup.revision };
    })],
    [operations.interruptBatch.name, databaseWriteHandler(operations.interruptBatch, (input) => state(input[1]).interruptBatch(input[0]))],
  ]);
}
