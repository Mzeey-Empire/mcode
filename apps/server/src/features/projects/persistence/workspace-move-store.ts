import type { Database } from "bun:sqlite";
import { and, desc, eq, isNull, ne, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { z } from "zod";
import { MessageSchema } from "@mcode/contracts/models/message";
import { ThreadSchema } from "@mcode/contracts/models/thread";
import { WorkspaceMovePhaseSchema, WorkspaceMoveResultSchema } from "@mcode/contracts/ws/workspace-move";
import { databaseWriteHandler, databaseWriteOperation } from "../../../runtime/persistence/sqlite/database-write-operation.js";
import { runChanges } from "../../../runtime/persistence/sqlite/drizzle-changes.js";
import { threads, workspaceMoves, workspaces } from "../../../runtime/persistence/sqlite/schema.js";
import { ThreadStore } from "../../thread-control/persistence/thread-store.js";

/** A durable move at the last committed checkpoint. */
export type WorkspaceMove = typeof workspaceMoves.$inferSelect;

const intent = z.object({
  id: z.string().uuid(),
  workspaceId: z.string(),
  name: z.string(),
  sourcePath: z.string(),
  destinationPath: z.string(),
  createdAt: z.string().datetime(),
});
const checkpoint = z.object({
  phase: WorkspaceMovePhaseSchema(),
  result: WorkspaceMoveResultSchema().nullable(),
  cleanup: z.enum(["done", "pending", "kept"]),
  error: z.string().nullable(),
});
const placement = z.object({
  isGitRepo: z.boolean(), branch: z.string(),
});
const convertedThread = z.object({ thread: ThreadSchema(), marker: MessageSchema() });

export const workspaceMoveWrites = {
  start: databaseWriteOperation("workspace.move.start", z.tuple([intent, z.array(z.string())]), z.void()),
  advance: databaseWriteOperation("workspace.move.advance", z.tuple([
    z.string(), z.number().int(), checkpoint, z.string().datetime(),
  ]), z.void()),
  convert: databaseWriteOperation("workspace.move.convert", z.tuple([
    z.string(), placement, z.string().datetime(),
  ]), z.array(convertedThread)),
};

export function unfinishedWorkspaceMove(workspaceId: typeof workspaces.id | string) {
  return and(eq(workspaceMoves.workspaceId, workspaceId), ne(workspaceMoves.phase, "done"));
}

export class WorkspaceMoveStore {
  private readonly orm;

  constructor(private readonly db: Database) {
    this.orm = drizzle(db);
  }

  find(id: string): WorkspaceMove | null {
    return this.orm.select().from(workspaceMoves).where(eq(workspaceMoves.id, id)).get() ?? null;
  }

  findUnfinished(workspaceId: string): WorkspaceMove | null {
    return this.orm.select().from(workspaceMoves).where(unfinishedWorkspaceMove(workspaceId)).get() ?? null;
  }

  /**
   * The last move to finish creating a project, or null when none did. Completion order survives
   * overlapping moves and later source cleanup.
   */
  findLatestCreated(): WorkspaceMove | null {
    return this.orm.select().from(workspaceMoves).where(sql`
      ${workspaceMoves.phase} = 'done' AND json_extract(${workspaceMoves.result}, '$.status') = 'created'
    `).orderBy(desc(workspaceMoves.completionSequence)).get() ?? null;
  }

  listRecoverable(): WorkspaceMove[] {
    return this.orm.select().from(workspaceMoves).where(sql`
      ${workspaceMoves.phase} <> 'done' OR ${workspaceMoves.cleanup} = 'pending'
    `).all();
  }

  /** Commit an intent only if every live thread was covered by a reservation. */
  start(input: z.infer<typeof intent>, reservedIds: string[]): void {
    this.db.transaction(() => {
      const workspace = this.orm.select().from(workspaces).where(eq(workspaces.id, input.workspaceId)).get();
      if (workspace?.kind !== "no_project" || workspace.deletedAt !== null) {
        throw new Error("The No project workspace changed while preparing the move");
      }
      const reserved = new Set(reservedIds);
      const sharers = this.orm.select({ id: threads.id }).from(threads).where(and(
        eq(threads.workspaceId, input.workspaceId), isNull(threads.deletedAt),
      )).all();
      if (sharers.some(({ id }) => !reserved.has(id))) {
        throw new Error("A thread was created while preparing the move");
      }
      this.orm.insert(workspaceMoves).values({
        ...input, phase: "intent", revision: 1, cleanup: "done", updatedAt: input.createdAt,
      }).run();
    }).immediate();
  }

  /** Advance a receipt against its durable revision, including cleanup and recovery updates. */
  advance(id: string, revision: number, next: z.infer<typeof checkpoint>, now: string): void {
    this.db.transaction(() => {
      const move = this.find(id);
      if (move?.revision !== revision) throw new Error("The workspace move changed before its checkpoint was recorded");
      const completionSequence = next.phase === "done" && move.phase !== "done" && move.completionSequence === null
        ? sql`(SELECT COALESCE(MAX(${workspaceMoves.completionSequence}), 0) + 1 FROM ${workspaceMoves})`
        : undefined;
      this.orm.update(workspaceMoves).set({ ...next, revision: revision + 1, updatedAt: now, completionSequence })
        .where(eq(workspaceMoves.id, id)).run();
    }).immediate();
  }

  /** Change the workspace, all retained sharers, and the phase as one write. */
  convert(id: string, git: z.infer<typeof placement>, now: string) {
    return this.db.transaction(() => {
      const move = this.find(id);
      if (move?.phase !== "renamed") throw new Error("The workspace move has not finished its rename");
      const duplicate = this.orm.select({ id: workspaces.id }).from(workspaces).where(and(
        eq(workspaces.kind, "project"), isNull(workspaces.deletedAt), sql`lower(${workspaces.name}) = ${move.name.toLowerCase()}`,
      )).get();
      if (duplicate) throw new Error("A project with this name already exists");
      const converted = runChanges(this.orm.update(workspaces).set({
        kind: "project", path: move.destinationPath, name: move.name, isGitRepo: Number(git.isGitRepo),
        movedOutAt: null, retainUntil: null, updatedAt: now,
      }).where(and(eq(workspaces.id, move.workspaceId), eq(workspaces.kind, "no_project"), isNull(workspaces.deletedAt))));
      if (converted.changes !== 1) throw new Error("The No project workspace is no longer available");
      const results = new ThreadStore(this.db).convertWorkspaceSharers(move.workspaceId, move.name, git.branch, now);
      this.orm.update(workspaceMoves).set({ phase: "converted", revision: move.revision + 1, updatedAt: now })
        .where(eq(workspaceMoves.id, id)).run();
      return results;
    }).immediate();
  }
}

export function workspaceMoveWriteHandlers(db: Database) {
  const store = new WorkspaceMoveStore(db);
  return new Map<string, (input: unknown) => unknown>([
    [workspaceMoveWrites.start.name, databaseWriteHandler(workspaceMoveWrites.start, (args) => store.start(...args))],
    [workspaceMoveWrites.advance.name, databaseWriteHandler(workspaceMoveWrites.advance, (args) => store.advance(...args))],
    [workspaceMoveWrites.convert.name, databaseWriteHandler(workspaceMoveWrites.convert, (args) => store.convert(...args))],
  ]);
}
