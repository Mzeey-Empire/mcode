import { expect, it } from "vitest";
import { ThreadBranchingService } from "../worktrees/thread-branching-service.js";

import { projectRootTestFixture } from "./project-root-test-support.js";

it("builds one branching service without metadata and persists only valid child lineage", async () => {
  const { root, directory, construction } = await projectRootTestFixture();
  const workspace = await root.repositories.projects.workspaces.create("Branching construction", directory);
  const threads = root.repositories.threads.threads;
  const parent = await threads.create(workspace.id, "Parent", "direct", "main", true, "claude");
  const message = await root.repositories.agents.messages.create(parent.id, "user", "Preserve this context", 1);
  const service = root.branching;
  expect(service).toBe(construction.branching.mock.results[0]?.value);
  expect(construction.turns.mock.calls[0]?.[0].creation[6]?.()).toBe(service);
  const input = {
    workspaceId: workspace.id, parentThreadId: parent.id, forkedFromMessageId: message.id,
    content: "Continue", title: "Child", model: "claude-haiku-5-5", provider: "claude",
    permissionMode: "default", mode: "direct", branch: "main",
  } satisfies Parameters<ThreadBranchingService["create"]>[0];
  const result = await service.create(input);
  expect(result.thread.parent_thread_id).toBe(parent.id);
  expect(threads.findById(result.thread.id)).toMatchObject({
    parent_thread_id: parent.id, forked_from_message_id: message.id, model: input.model,
  });
  expect(result.handoffPreamble).toContain("Preserve this context");
  const db = root.db;
  const before = db.prepare("SELECT id FROM threads ORDER BY id").all();
  await expect(service.create({ ...input, workspaceId: "other-workspace" })).rejects.toBeInstanceOf(Error);
  expect(db.prepare("SELECT id FROM threads ORDER BY id").all()).toEqual(before);
});
