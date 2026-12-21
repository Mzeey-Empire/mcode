import { z } from "zod";
import { ThreadSchema } from "@mcode/contracts/models/thread";
import { ThreadStartupSchema, ThreadStartupStartInputSchema, ThreadStartupPhaseSchema, ThreadStartupBlockSchema, ThreadStartupErrorSchema, THREAD_STARTUP_TRANSCRIPT_ENTRY_MAX_CHARS, ThreadStartupStepDetailSchema } from "@mcode/contracts/thread-startup";
import { databaseWriteOperation } from "../../runtime/persistence/sqlite/database-write-operation.js";
import { threadWriteOperations } from "../thread-control/persistence/thread-write-operations.js";

// The main-thread service needs descriptors without loading worker storage and its legacy DI graph (#2847).
const snapshot = ThreadStartupSchema();
const committed = z.object({ startup: snapshot, changed: z.boolean() }).strict();
const clock = z.string().datetime();
const id = z.tuple([z.string()]);
const creation = z.object({ args: threadWriteOperations.create.input, worktreePath: z.string().optional() }).strict();

/** A committed state transition eligible for main-thread publication. */
export type ThreadStartupCommittedTransition = z.infer<typeof committed>;

function transition<Input>(name: string, input: z.ZodType<Input>) {
  return databaseWriteOperation(name, input, committed);
}

/** Complete state-machine operations admitted by the shared database owner. */
export const threadStartupStateWriteOperations = {
  start: transition("threadStartup.start", z.tuple([z.tuple([ThreadStartupStartInputSchema(), z.string().max(4096).optional()]), clock])),
  advance: transition("threadStartup.advance", z.tuple([z.tuple([z.string(), ThreadStartupPhaseSchema, ThreadStartupStepDetailSchema().optional()]), clock])),
  bindThread: transition("threadStartup.bindThread", z.tuple([z.tuple([z.string(), z.string()]), clock])),
  clearThreadBinding: transition("threadStartup.clearThreadBinding", z.tuple([id, clock])),
  appendOutputs: transition("threadStartup.appendOutputs", z.tuple([z.tuple([z.string(), z.array(z.string().max(THREAD_STARTUP_TRANSCRIPT_ENTRY_MAX_CHARS)).max(32)]), clock])),
  appendOutput: transition("threadStartup.appendOutput", z.tuple([z.tuple([z.string(), z.string().max(THREAD_STARTUP_TRANSCRIPT_ENTRY_MAX_CHARS)]), clock])),
  complete: transition("threadStartup.complete", z.tuple([z.tuple([z.string(), z.literal("setup-only").optional()]), clock])),
  block: transition("threadStartup.block", z.tuple([z.tuple([z.string(), ThreadStartupBlockSchema(), ThreadStartupStepDetailSchema().optional()]), clock])),
  resume: transition("threadStartup.resume", z.tuple([id, clock])),
  skip: transition("threadStartup.skip", z.tuple([z.tuple([z.string(), ThreadStartupPhaseSchema, ThreadStartupStepDetailSchema().optional()]), clock])),
  fail: transition("threadStartup.fail", z.tuple([z.tuple([z.string(), ThreadStartupErrorSchema(), ThreadStartupStepDetailSchema().optional()]), clock])),
  retireForDeletedThread: transition("threadStartup.retireForDeletedThread", z.tuple([id, clock])),
  acknowledgeFailure: databaseWriteOperation("threadStartup.acknowledgeFailure",
    z.tuple([z.tuple([z.string(), z.number().int().positive()]), clock]), committed.extend({ startup: snapshot.nullable() })),
  retryAgent: transition("threadStartup.retryAgent", z.tuple([id, clock])),
  cancel: transition("threadStartup.cancel", z.tuple([id, clock])),
  markCancelled: transition("threadStartup.markCancelled", z.tuple([id, clock])),
  createAndBindThread: databaseWriteOperation("threadStartup.createAndBindThread", z.tuple([z.string(), creation, clock]), committed.extend({ thread: ThreadSchema() })),
  interruptBatch: databaseWriteOperation("threadStartup.interruptBatch", z.tuple([z.string().optional(), clock]), z.object({ records: z.array(snapshot).max(100), nextCursor: z.string().nullable() }).strict()),
};
