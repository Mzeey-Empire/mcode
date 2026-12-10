import "reflect-metadata";
import { expect, it } from "vitest";
import { MessageSchema, type ActionStopMarker } from "@mcode/contracts/models/message";
import { createThreadPersistenceTestRuntime } from "../../../../thread-control/testing/thread-persistence-test-runtime.js";
import { ThreadRepo } from "../../../../thread-control/persistence/thread-repo.js";
import { WorkspaceRepo } from "../../../../projects/persistence/workspace-repo.js";
import { ToolCallRecordRepo } from "../../../tools/persistence/tool-call-record-repo.js";
import { loadHandoffMessages } from "../../../../handoff/v2/message-adapter.js";
import { loadConversationTail } from "../../read-model/conversation-page.js";
import { MessageRepo } from "../message-repo.js";

const marker: ActionStopMarker = {
  actionId: "web", actionName: "web", runId: "run-1", exitCode: 1,
  startedAt: "2026-12-08T10:00:00.000Z", stoppedAt: "2026-12-08T10:04:12.000Z",
  causeLine: "Cannot find module './routes/health'", tail: "Starting web\nCannot find module './routes/health'",
  dismissedAt: null,
};

async function fixture() {
  const runtime = createThreadPersistenceTestRuntime();
  const workspaces = new WorkspaceRepo(runtime.reader, runtime.writer);
  const threads = new ThreadRepo(runtime.reader, runtime.writer);
  const workspace = await workspaces.create("Fixture", "/fixture", true);
  const thread = await threads.create(workspace.id, "Feature", "worktree", "feature");
  const messages = new MessageRepo(runtime.reader, runtime.writer);
  return { ...runtime, thread, messages };
}

it("round-trips stop evidence through the writer, database and conversation tail", async () => {
  const f = await fixture();
  const created = await f.messages.createActionStop(f.thread.id, marker);
  const persisted = f.messages.findById(created.id);
  expect(MessageSchema().parse(persisted)).toMatchObject({
    id: "action-stop:run-1", role: "system", timestamp: marker.stoppedAt, sequence: 1,
    content: "web stopped", actionStop: marker,
  });
  expect(loadConversationTail({ messageRepo: f.messages }, { threadId: f.thread.id, limit: 2 }).messages)
    .toEqual([expect.objectContaining({ id: "action-stop:run-1", actionStop: marker })]);
});

it("retains the first note and its sequence when a final run update repeats", async () => {
  const f = await fixture();
  await f.messages.createActionStop(f.thread.id, marker);
  await f.messages.create(f.thread.id, "user", "Continue", 2);
  await f.messages.createActionStop(f.thread.id, { ...marker, causeLine: "Repeated update" });
  expect(f.messages.listByThread(f.thread.id, 10).messages.map(({ id, sequence, actionStop }) => ({ id, sequence, actionStop })))
    .toEqual([
      { id: "action-stop:run-1", sequence: 1, actionStop: marker },
      { id: expect.any(String), sequence: 2, actionStop: null },
    ]);
});

it("keeps stop evidence out of provider handoff history while retaining user context", async () => {
  const f = await fixture();
  await f.messages.create(f.thread.id, "user", "Build a health route", 1);
  await f.messages.createActionStop(f.thread.id, marker);
  const history = loadHandoffMessages({
    messageRepo: f.messages, threadId: f.thread.id,
    toolCallRecordRepo: new ToolCallRecordRepo(f.reader, f.writer),
  });
  expect(history.map(({ role, content }) => ({ role, content })))
    .toEqual([{ role: "user", content: "Build a health route" }]);
});

it("persists the first dismissal across repeated requests and final run updates", async () => {
  const f = await fixture();
  const note = await f.messages.createActionStop(f.thread.id, marker);
  const first = await f.messages.dismissActionStop(f.thread.id, note.id, "2026-12-08T10:05:00.000Z");
  const repeated = await f.messages.dismissActionStop(f.thread.id, note.id, "2026-12-08T10:06:00.000Z");
  await f.messages.createActionStop(f.thread.id, marker);
  expect(first?.actionStop?.dismissedAt).toBe("2026-12-08T10:05:00.000Z");
  expect(repeated).toEqual(first);
  expect(f.messages.findById(note.id)?.actionStop).toEqual({
    ...marker, dismissedAt: "2026-12-08T10:05:00.000Z",
  });
});

it("does not dismiss another thread's stop note, an ordinary message, or a missing message", async () => {
  const f = await fixture();
  const note = await f.messages.createActionStop(f.thread.id, marker);
  const ordinary = await f.messages.create(f.thread.id, "user", "Continue", 2);
  const at = "2026-12-08T10:05:00.000Z";
  expect(await f.messages.dismissActionStop("another-thread", note.id, at)).toBeNull();
  expect(await f.messages.dismissActionStop(f.thread.id, ordinary.id, at)).toBeNull();
  expect(await f.messages.dismissActionStop(f.thread.id, "missing", at)).toBeNull();
  expect(f.messages.findById(note.id)?.actionStop?.dismissedAt).toBeNull();
  expect(f.messages.findById(ordinary.id)?.content).toBe("Continue");
});
