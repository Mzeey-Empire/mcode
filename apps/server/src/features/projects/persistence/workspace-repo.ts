import type { Effect } from "effect";
import type { PersistenceFailure } from "../../../runtime/persistence/sqlite/database-writer.js";
import { repositoryWriteEffect } from "../../../runtime/persistence/sqlite/repository-write-effect.js";
import { inject, injectable } from "tsyringe";
import type { Database } from "bun:sqlite";
import { ApplicationDatabaseWriter } from "../../../runtime/persistence/sqlite/application-database-writer.js";
import { WorkspaceStore } from "./workspace-store.js";
import { workspaceWriteOperations } from "./workspace-write-operations.js";

/** Read-only queries and committed mutations for WorkspaceRepo. */
@injectable()
export class WorkspaceRepo {
  private readonly reader: WorkspaceStore;

  constructor(@inject("Database") db: Database, @inject(ApplicationDatabaseWriter) private readonly writer: ApplicationDatabaseWriter) {
    this.reader = new WorkspaceStore(db);
  }

  create(name: Parameters<WorkspaceStore["create"]>[0], path: Parameters<WorkspaceStore["create"]>[1], isGitRepo: Parameters<WorkspaceStore["create"]>[2] = true): Promise<ReturnType<WorkspaceStore["create"]>> {
    return this.writer.execute(workspaceWriteOperations.create, [name, path, isGitRepo]);
  }

  /** Commits create through the writer with typed persistence failures. */
  createEffect(name: Parameters<WorkspaceStore["create"]>[0], path: Parameters<WorkspaceStore["create"]>[1], isGitRepo: Parameters<WorkspaceStore["create"]>[2] = true): Effect.Effect<ReturnType<WorkspaceStore["create"]>, PersistenceFailure> {
    return repositoryWriteEffect(workspaceWriteOperations.create.name, () => this.create(name, path, isGitRepo));
  }

  /** Commit a caller-identified no-project workspace. */
  createNoProject(id: string, path: string): Promise<ReturnType<WorkspaceStore["createNoProject"]>> {
    return this.writer.execute(workspaceWriteOperations.createNoProject, [id, path]);
  }

  /** Commits createNoProject through the writer with typed persistence failures. */
  createNoProjectEffect(id: string, path: string): Effect.Effect<ReturnType<WorkspaceStore["createNoProject"]>, PersistenceFailure> {
    return repositoryWriteEffect(workspaceWriteOperations.createNoProject.name, () => this.createNoProject(id, path));
  }

  /** List registered paths, including those still held by soft-deleted rows. */
  listPathsIncludeDeleted(): string[] {
    return this.reader.listPathsIncludeDeleted();
  }

  /** Find every pre-thread failure that should retire when a No project thread is deleted. */
  findThreadlessNoProjectFailureIds(workspaceId: string): string[] {
    return this.reader.findThreadlessNoProjectFailureIds(workspaceId);
  }

  findRemovableNoProject(createdBefore: string, retryUpdatedSince: string, now: string): ReturnType<WorkspaceStore["findRemovableNoProject"]> {
    return this.reader.findRemovableNoProject(createdBefore, retryUpdatedSince, now);
  }

  /** Read the current location and retention of a folder referenced by a relocated thread. */
  findRelocationSource(id: string): ReturnType<WorkspaceStore["findRelocationSource"]> {
    return this.reader.findRelocationSource(id);
  }

  /** Start retention for moved-out No project workspaces whose last thread was purged. */
  retainMovedOutNoProject(now: string): Promise<void> {
    return this.writer.execute(workspaceWriteOperations.retainMovedOutNoProject, [now]);
  }

  /** Commits retainMovedOutNoProject through the writer with typed persistence failures. */
  retainMovedOutNoProjectEffect(now: string): Effect.Effect<void, PersistenceFailure> {
    return repositoryWriteEffect(workspaceWriteOperations.retainMovedOutNoProject.name, () => this.retainMovedOutNoProject(now));
  }

  /** Hard-delete a swept workspace if it still qualifies. */
  deleteRemovableNoProject(id: string, createdBefore: string, retryUpdatedSince: string, now: string): Promise<boolean> {
    return this.writer.execute(workspaceWriteOperations.deleteRemovableNoProject, [id, createdBefore, retryUpdatedSince, now]);
  }

  /** Commits deleteRemovableNoProject through the writer with typed persistence failures. */
  deleteRemovableNoProjectEffect(id: string, createdBefore: string, retryUpdatedSince: string, now: string): Effect.Effect<boolean, PersistenceFailure> {
    return repositoryWriteEffect(workspaceWriteOperations.deleteRemovableNoProject.name, () => this.deleteRemovableNoProject(id, createdBefore, retryUpdatedSince, now));
  }

  prependToSortOrder(id: Parameters<WorkspaceStore["prependToSortOrder"]>[0]): Promise<ReturnType<WorkspaceStore["prependToSortOrder"]>> {
    return this.writer.execute(workspaceWriteOperations.prependToSortOrder, [id]);
  }

  /** Commits prependToSortOrder through the writer with typed persistence failures. */
  prependToSortOrderEffect(id: Parameters<WorkspaceStore["prependToSortOrder"]>[0]): Effect.Effect<ReturnType<WorkspaceStore["prependToSortOrder"]>, PersistenceFailure> {
    return repositoryWriteEffect(workspaceWriteOperations.prependToSortOrder.name, () => this.prependToSortOrder(id));
  }

  reorderToIndex(id: Parameters<WorkspaceStore["reorderToIndex"]>[0], newIndex: Parameters<WorkspaceStore["reorderToIndex"]>[1]): Promise<ReturnType<WorkspaceStore["reorderToIndex"]>> {
    return this.writer.execute(workspaceWriteOperations.reorderToIndex, [id, newIndex]);
  }

  /** Commits reorderToIndex through the writer with typed persistence failures. */
  reorderToIndexEffect(id: Parameters<WorkspaceStore["reorderToIndex"]>[0], newIndex: Parameters<WorkspaceStore["reorderToIndex"]>[1]): Effect.Effect<ReturnType<WorkspaceStore["reorderToIndex"]>, PersistenceFailure> {
    return repositoryWriteEffect(workspaceWriteOperations.reorderToIndex.name, () => this.reorderToIndex(id, newIndex));
  }

  findById(id: Parameters<WorkspaceStore["findById"]>[0]): ReturnType<WorkspaceStore["findById"]> {
    return this.reader.findById(id);
  }

  hasUnfinishedMove(workspaceId: string): boolean {
    return this.reader.hasUnfinishedMove(workspaceId);
  }

  /** Supply real-path terminal fencing after a process restart. */
  unfinishedMoveFolders(): string[] {
    return this.reader.unfinishedMoveFolders();
  }

  findByPath(path: Parameters<WorkspaceStore["findByPath"]>[0]): ReturnType<WorkspaceStore["findByPath"]> {
    return this.reader.findByPath(path);
  }

  listAll(): ReturnType<WorkspaceStore["listAll"]> {
    return this.reader.listAll();
  }

  search(query: Parameters<WorkspaceStore["search"]>[0], limit: Parameters<WorkspaceStore["search"]>[1]): ReturnType<WorkspaceStore["search"]> {
    return this.reader.search(query, limit);
  }

  rename(id: Parameters<WorkspaceStore["rename"]>[0], name: Parameters<WorkspaceStore["rename"]>[1]): Promise<ReturnType<WorkspaceStore["rename"]>> {
    return this.writer.execute(workspaceWriteOperations.rename, [id, name]);
  }

  /** Commits rename through the writer with typed persistence failures. */
  renameEffect(id: Parameters<WorkspaceStore["rename"]>[0], name: Parameters<WorkspaceStore["rename"]>[1]): Effect.Effect<ReturnType<WorkspaceStore["rename"]>, PersistenceFailure> {
    return repositoryWriteEffect(workspaceWriteOperations.rename.name, () => this.rename(id, name));
  }

  setIconPath(id: Parameters<WorkspaceStore["setIconPath"]>[0], iconPath: Parameters<WorkspaceStore["setIconPath"]>[1]): Promise<ReturnType<WorkspaceStore["setIconPath"]>> {
    return this.writer.execute(workspaceWriteOperations.setIconPath, [id, iconPath]);
  }

  /** Commits setIconPath through the writer with typed persistence failures. */
  setIconPathEffect(id: Parameters<WorkspaceStore["setIconPath"]>[0], iconPath: Parameters<WorkspaceStore["setIconPath"]>[1]): Effect.Effect<ReturnType<WorkspaceStore["setIconPath"]>, PersistenceFailure> {
    return repositoryWriteEffect(workspaceWriteOperations.setIconPath.name, () => this.setIconPath(id, iconPath));
  }

  setPinned(id: Parameters<WorkspaceStore["setPinned"]>[0], pinned: Parameters<WorkspaceStore["setPinned"]>[1]): Promise<ReturnType<WorkspaceStore["setPinned"]>> {
    return this.writer.execute(workspaceWriteOperations.setPinned, [id, pinned]);
  }

  /** Commits setPinned through the writer with typed persistence failures. */
  setPinnedEffect(id: Parameters<WorkspaceStore["setPinned"]>[0], pinned: Parameters<WorkspaceStore["setPinned"]>[1]): Effect.Effect<ReturnType<WorkspaceStore["setPinned"]>, PersistenceFailure> {
    return repositoryWriteEffect(workspaceWriteOperations.setPinned.name, () => this.setPinned(id, pinned));
  }

  touchLastOpened(id: Parameters<WorkspaceStore["touchLastOpened"]>[0]): Promise<ReturnType<WorkspaceStore["touchLastOpened"]>> {
    return this.writer.execute(workspaceWriteOperations.touchLastOpened, [id]);
  }

  /** Commits touchLastOpened through the writer with typed persistence failures. */
  touchLastOpenedEffect(id: Parameters<WorkspaceStore["touchLastOpened"]>[0]): Effect.Effect<ReturnType<WorkspaceStore["touchLastOpened"]>, PersistenceFailure> {
    return repositoryWriteEffect(workspaceWriteOperations.touchLastOpened.name, () => this.touchLastOpened(id));
  }

  removeRecent(id: Parameters<WorkspaceStore["removeRecent"]>[0]): Promise<ReturnType<WorkspaceStore["removeRecent"]>> {
    return this.writer.execute(workspaceWriteOperations.removeRecent, [id]);
  }

  /** Commits removeRecent through the writer with typed persistence failures. */
  removeRecentEffect(id: Parameters<WorkspaceStore["removeRecent"]>[0]): Effect.Effect<ReturnType<WorkspaceStore["removeRecent"]>, PersistenceFailure> {
    return repositoryWriteEffect(workspaceWriteOperations.removeRecent.name, () => this.removeRecent(id));
  }

  softDelete(id: Parameters<WorkspaceStore["softDelete"]>[0]): Promise<ReturnType<WorkspaceStore["softDelete"]>> {
    return this.writer.execute(workspaceWriteOperations.softDelete, [id]);
  }

  /** Commits softDelete through the writer with typed persistence failures. */
  softDeleteEffect(id: Parameters<WorkspaceStore["softDelete"]>[0]): Effect.Effect<ReturnType<WorkspaceStore["softDelete"]>, PersistenceFailure> {
    return repositoryWriteEffect(workspaceWriteOperations.softDelete.name, () => this.softDelete(id));
  }

  hardDelete(id: Parameters<WorkspaceStore["hardDelete"]>[0]): Promise<ReturnType<WorkspaceStore["hardDelete"]>> {
    return this.writer.execute(workspaceWriteOperations.hardDelete, [id]);
  }

  /** Commits hardDelete through the writer with typed persistence failures. */
  hardDeleteEffect(id: Parameters<WorkspaceStore["hardDelete"]>[0]): Effect.Effect<ReturnType<WorkspaceStore["hardDelete"]>, PersistenceFailure> {
    return repositoryWriteEffect(workspaceWriteOperations.hardDelete.name, () => this.hardDelete(id));
  }

  findDeleting(): ReturnType<WorkspaceStore["findDeleting"]> {
    return this.reader.findDeleting();
  }

  findDeletingByPath(path: Parameters<WorkspaceStore["findDeletingByPath"]>[0]): ReturnType<WorkspaceStore["findDeletingByPath"]> {
    return this.reader.findDeletingByPath(path);
  }

  findByIdIncludeDeleted(id: Parameters<WorkspaceStore["findByIdIncludeDeleted"]>[0]): ReturnType<WorkspaceStore["findByIdIncludeDeleted"]> {
    return this.reader.findByIdIncludeDeleted(id);
  }

  touch(id: Parameters<WorkspaceStore["touch"]>[0]): Promise<ReturnType<WorkspaceStore["touch"]>> {
    return this.writer.execute(workspaceWriteOperations.touch, [id]);
  }

  /** Commits touch through the writer with typed persistence failures. */
  touchEffect(id: Parameters<WorkspaceStore["touch"]>[0]): Effect.Effect<ReturnType<WorkspaceStore["touch"]>, PersistenceFailure> {
    return repositoryWriteEffect(workspaceWriteOperations.touch.name, () => this.touch(id));
  }

  setIsGitRepo(id: Parameters<WorkspaceStore["setIsGitRepo"]>[0], isGitRepo: Parameters<WorkspaceStore["setIsGitRepo"]>[1]): Promise<ReturnType<WorkspaceStore["setIsGitRepo"]>> {
    return this.writer.execute(workspaceWriteOperations.setIsGitRepo, [id, isGitRepo]);
  }

  /** Commits setIsGitRepo through the writer with typed persistence failures. */
  setIsGitRepoEffect(id: Parameters<WorkspaceStore["setIsGitRepo"]>[0], isGitRepo: Parameters<WorkspaceStore["setIsGitRepo"]>[1]): Effect.Effect<ReturnType<WorkspaceStore["setIsGitRepo"]>, PersistenceFailure> {
    return repositoryWriteEffect(workspaceWriteOperations.setIsGitRepo.name, () => this.setIsGitRepo(id, isGitRepo));
  }
}
