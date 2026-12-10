import type { Database } from "bun:sqlite";
import type { ApplicationDatabaseWriter } from "../../../runtime/persistence/sqlite/application-database-writer.js";

import { MessageRepo } from "../conversation/persistence/message-repo.js";
import { ThoughtSegmentRepo } from "../conversation/narrative/persistence/thought-segment-repo.js";
import { HookExecutionRepo } from "../events/persistence/hook-execution-repo.js";
import { TaskRepo } from "../orchestration/persistence/task-repo.js";
import { PlanQuestionAnswersRepo } from "../planning/persistence/plan-question-answers-repo.js";
import { PlanRepo } from "../planning/persistence/plan-repo.js";
import { ToolCallRecordRepo } from "../tools/persistence/tool-call-record-repo.js";
import { TurnSnapshotRepo } from "../turns/persistence/turn-snapshot-repo.js";
import { TurnSteerRepo } from "../steering/persistence/turn-steer-repo.js";
import { TurnDiffRepo } from "../turns/persistence/turn-diff-repo.js";
import { TurnRevertStore } from "../turns/persistence/turn-revert-store.js";
import { TurnResumeScheduleStore } from "../recovery/turn-resume-schedule-store.js";

/** Build agent persistence from the ready database and its shared writer. */
export function createAgentRepositories({ db, writer }: { db: Database; writer: ApplicationDatabaseWriter }) {
  return {
    messages: new MessageRepo(db, writer),
    toolCalls: new ToolCallRecordRepo(db, writer),
    snapshots: new TurnSnapshotRepo(db, writer),
    thoughts: new ThoughtSegmentRepo(db, writer),
    hooks: new HookExecutionRepo(db, writer),
    tasks: new TaskRepo(db, writer),
  };
}

/** Build planning persistence after cleanup and model-cache dependencies. */
export function createAgentPlanningRepositories({ db, writer }: { db: Database; writer: ApplicationDatabaseWriter }) {
  return {
    answers: new PlanQuestionAnswersRepo(db, writer),
    plans: new PlanRepo(db, writer),
  };
}

/** Build turn persistence once, after the database is ready. */
export function createAgentTurnStores({ db, writer }: { db: Database; writer: ApplicationDatabaseWriter }) {
  return {
    steers: new TurnSteerRepo(db, writer),
    diffs: new TurnDiffRepo(db, writer),
    reverts: new TurnRevertStore(db),
    resumes: new TurnResumeScheduleStore(db, writer),
  };
}
