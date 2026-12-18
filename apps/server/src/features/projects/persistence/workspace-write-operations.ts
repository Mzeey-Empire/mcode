import { z } from "zod";
import { WorkspaceSchema } from "@mcode/contracts/models/workspace";
import { databaseWriteOperation } from "../../../runtime/persistence/sqlite/database-write-operation.js";

/** Workspace mutations admitted to the sole application database writer. */
export const workspaceWriteOperations = {
  create: databaseWriteOperation("workspace.create", z.union([z.tuple([z.string(), z.string(), z.boolean()]), z.tuple([z.string(), z.string(), z.boolean(), z.string().min(1)])]), WorkspaceSchema()),
  createNoProject: databaseWriteOperation("workspace.createNoProject", z.tuple([z.string().uuid(), z.string()]),
    z.object({ workspace: WorkspaceSchema(), inserted: z.boolean() })),
  retainMovedOutNoProject: databaseWriteOperation("workspace.retainMovedOutNoProject", z.tuple([z.string().datetime()]), z.void()),
  deleteRemovableNoProject: databaseWriteOperation("workspace.deleteRemovableNoProject", z.tuple([z.string(), z.string(), z.string(), z.string().datetime()]), z.boolean()),
  prependToSortOrder: databaseWriteOperation("workspace.prependToSortOrder", z.tuple([z.string()]), z.void()),
  reorderToIndex: databaseWriteOperation("workspace.reorderToIndex", z.tuple([z.string(), z.number().int()]), z.void()),
  rename: databaseWriteOperation("workspace.rename", z.tuple([z.string(), z.string()]), WorkspaceSchema().nullable()),
  setIconPath: databaseWriteOperation("workspace.setIconPath", z.tuple([z.string(), z.string().nullable()]), WorkspaceSchema().nullable()),
  setPinned: databaseWriteOperation("workspace.setPinned", z.tuple([z.string(), z.boolean()]), z.void()),
  touchLastOpened: databaseWriteOperation("workspace.touchLastOpened", z.tuple([z.string()]), z.void()),
  removeRecent: databaseWriteOperation("workspace.removeRecent", z.tuple([z.string()]), z.void()),
  softDelete: databaseWriteOperation("workspace.softDelete", z.tuple([z.string()]), z.boolean()),
  hardDelete: databaseWriteOperation("workspace.hardDelete", z.tuple([z.string()]), z.boolean()),
  touch: databaseWriteOperation("workspace.touch", z.tuple([z.string()]), z.void()),
  setIsGitRepo: databaseWriteOperation("workspace.setIsGitRepo", z.tuple([z.string(), z.boolean()]), z.void()),
};
