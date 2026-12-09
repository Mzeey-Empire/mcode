import { z } from "zod";
import { HandoffIdSchema, MessageSchema, NewWorktreeMoveSourceSchema } from "@mcode/contracts/models/message";
import { ThreadStartupSchema } from "@mcode/contracts/thread-startup";
import { AcknowledgeSeenResultSchema } from "@mcode/contracts/models/thread-attention";
import { PlanPhaseSchema, ThreadSchema } from "@mcode/contracts/models/thread";
import { ThreadModeSchema, ThreadStatusSchema } from "@mcode/contracts/models/enums";
import { TurnOutcomeSchema } from "@mcode/contracts/models/turn-outcome";
import { databaseWriteOperation } from "../../../runtime/persistence/sqlite/database-write-operation.js";

const settings = z.object({
  model: z.string().optional(), provider: z.string().optional(),
  reasoning_level: z.string().optional(), interaction_mode: z.string().optional(),
  orchestration_mode: z.string().optional(), permission_mode: z.string().optional(),
  thinking: z.boolean().nullable().optional(), fast_mode: z.boolean().nullable().optional(),
  devin_mode: z.string().nullable().optional(),
  default_open_in_app: z.string().nullable().optional(),
  auto_complete_on_merge: z.boolean().nullable().optional(),
});
const deadlineUpdate = z.object({ id: z.string(), userCompletedAt: z.string(), scheduledDeletionAt: z.string().nullable(), nextScheduledDeletionAt: z.string().nullable() });
const thread = ThreadSchema();
const idInput = z.tuple([z.string()]);
const pairInput = z.tuple([z.string(), z.string()]);
const booleanOutput = z.boolean();
const nullableThread = thread.nullable();
const booleanById = (name: string) => databaseWriteOperation(name, idInput, booleanOutput);
const booleanByPair = (name: string) => databaseWriteOperation(name, pairInput, booleanOutput);
const tripleInput = z.tuple([z.string(), z.string(), z.string()]);
const threadByPair = (name: string) => databaseWriteOperation(name, pairInput, nullableThread);
const threadMovePlacement = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("local"), branch: z.string() }),
  z.object({
    kind: z.literal("new-worktree"),
    moveId: z.string().uuid(),
    branch: z.string(),
    worktreePath: z.string(),
    source: NewWorktreeMoveSourceSchema(),
  }),
  z.object({
    kind: z.literal("existing-worktree"),
    branch: z.string(),
    worktreePath: z.string(),
    checkoutState: z.enum(["named", "branchless"]),
    baseBranch: z.string().nullable(),
  }),
]);

/** Validated destination checkout for a thread move transaction. */
export type ThreadMovePlacement = z.infer<typeof threadMovePlacement>;

/** Allowlisted complete thread lifecycle operations on the shared writer. */
export const threadWriteOperations = {
  advanceActivity: databaseWriteOperation("thread.advanceActivity", z.tuple([z.string(), z.string().datetime()]), z.boolean()),
  updatePlanPhase: databaseWriteOperation("thread.updatePlanPhase", z.tuple([z.string(), PlanPhaseSchema.nullable()]), z.boolean()),
  create: databaseWriteOperation("thread.create", z.tuple([
    z.string(), z.string(), ThreadModeSchema, z.string(), z.boolean().optional(), z.string().optional(),
    z.object({
      parentThreadId: z.string().optional(), forkedFromMessageId: z.string().optional(),
      delegation: z.object({ coordinatorThreadId: z.string(), creatorTurnId: z.string(), creatorToolCallId: z.string() }).optional(),
    }).optional(),
    z.enum(["named", "branchless"]).optional(), z.string().nullable().optional(),
  ]), thread),
  updateStatus: databaseWriteOperation("thread.updateStatus", z.tuple([z.string(), ThreadStatusSchema]), z.boolean()),
  recordTurnOutcome: databaseWriteOperation("thread.recordTurnOutcome", z.tuple([z.string(), TurnOutcomeSchema, z.string().datetime()]), z.boolean()),
  acknowledgeSeen: databaseWriteOperation("thread.acknowledgeSeen", z.tuple([z.string(), z.number().int().nonnegative()]), AcknowledgeSeenResultSchema()),
  complete: databaseWriteOperation("thread.complete", z.tuple([z.string(), z.string(), z.string().nullable()]), thread.nullable()),
  updateCompletedThreadDeadlines: databaseWriteOperation("thread.updateCompletedThreadDeadlines", z.tuple([z.array(deadlineUpdate).readonly()]), z.array(thread)),
  reopen: databaseWriteOperation("thread.reopen", z.tuple([z.string(), z.string().optional()]), thread.nullable()),
  claimRetentionCleanup: threadByPair("thread.claimRetentionCleanup"),
  releaseRetentionCleanup: databaseWriteOperation("thread.releaseRetentionCleanup", z.tuple([z.string()]), z.void()),
  blockRetentionCleanup: threadByPair("thread.blockRetentionCleanup"),
  retryRetentionCleanup: threadByPair("thread.retryRetentionCleanup"),
  updateWorktreePath: booleanByPair("thread.updateWorktreePath"),
  clearWorktreePath: booleanById("thread.clearWorktreePath"),
  updateCheckoutToNamedBranch: databaseWriteOperation("thread.updateCheckoutToNamedBranch", z.tuple([z.string(), z.string()]), z.object({ thread, pullRequestsChanged: z.boolean() }).nullable()),
  updateCheckoutFromHead: databaseWriteOperation("thread.updateCheckoutFromHead", z.tuple([z.string(), z.string(), z.enum(["named", "branchless"]), z.string().nullable(), z.string().nullable()]), z.object({ thread, changed: z.boolean(), pullRequestsChanged: z.boolean() }).nullable()),
  softDelete: booleanById("thread.softDelete"),
  hardDelete: databaseWriteOperation("thread.hardDelete", z.tuple([z.string(), z.object({ preserveActiveDescendants: z.boolean().optional() }).optional()]), z.boolean()),
  updateProvider: booleanByPair("thread.updateProvider"),
  updateModel: booleanByPair("thread.updateModel"),
  updateSdkSessionId: databaseWriteOperation("thread.updateSdkSessionId", tripleInput, booleanOutput),
  clearSdkSessionId: booleanByPair("thread.clearSdkSessionId"),
  updateContextUsage: databaseWriteOperation("thread.updateContextUsage", z.tuple([z.string(), z.number(), z.number().optional()]), z.boolean()),
  updateSettings: databaseWriteOperation("thread.updateSettings", z.tuple([z.string(), settings]), z.boolean()),
  commitProviderSwitch: databaseWriteOperation("thread.commitProviderSwitch", z.tuple([
    z.string(), settings.extend({ provider: z.string() }), z.string().nullable(), z.string(), HandoffIdSchema(), z.number().int().positive().optional(),
  ]), z.object({ providersUsed: z.array(z.string()), marker: MessageSchema() })),
  moveToProject: databaseWriteOperation("thread.moveToProject", z.tuple([
    z.string(), z.object({ id: z.string(), path: z.string(), is_git_repo: z.boolean() }), threadMovePlacement, z.string().datetime(),
  ]), z.discriminatedUnion("status", [
    z.object({ status: z.literal("moved"), thread, marker: MessageSchema(), startup: ThreadStartupSchema().optional() }),
    z.object({ status: z.literal("not-no-project") }),
    z.object({ status: z.literal("destination-missing") }),
    z.object({ status: z.literal("failed"), cause: z.literal("other"), error: z.string() }),
  ])),
  recordMoveWorktree: databaseWriteOperation("thread.recordMoveWorktree", z.tuple([z.object({
    id: z.string().uuid(), threadId: z.string(), workspaceId: z.string(),
    worktreePath: z.string(), branch: z.string(), detachedCommit: z.string().nullable(), createdAt: z.string().datetime(),
  })]), z.void()),
  markMoveWorktreePathClaimed: databaseWriteOperation("thread.markMoveWorktreePathClaimed", z.tuple([z.string().uuid(), z.string().datetime()]), z.void()),
  markMoveWorktreeCreated: databaseWriteOperation("thread.markMoveWorktreeCreated", z.tuple([z.string().uuid(), z.string().datetime()]), z.void()),
  deleteProvisioningMoveWorktree: databaseWriteOperation("thread.deleteProvisioningMoveWorktree", idInput, z.void()),
  updateTitle: booleanByPair("thread.updateTitle"),
  replaceTitleIfUnchanged: databaseWriteOperation("thread.replaceTitleIfUnchanged", tripleInput, booleanOutput),
  updateCompactSummary: databaseWriteOperation("thread.updateCompactSummary", z.tuple([z.string(), z.string()]), z.void()),
  updateLineage: databaseWriteOperation("thread.updateLineage", z.tuple([z.string(), z.string(), z.string()]), z.boolean()),
  detachActiveDelegatedChildren: databaseWriteOperation("thread.detachActiveDelegatedChildren", idInput, z.array(z.string())),
  updateExternalCreator: booleanByPair("thread.updateExternalCreator"),
  nullifyExternalLineage: databaseWriteOperation("thread.nullifyExternalLineage", z.tuple([z.string()]), z.number().int()),
};
