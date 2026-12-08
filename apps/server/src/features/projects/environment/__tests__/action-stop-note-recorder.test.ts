import "reflect-metadata";
import { expect, it } from "vitest";
import type { WorkspaceEnvironmentActionRun } from "@mcode/contracts/models/workspace-environment";
import type { Message } from "@mcode/contracts/models/message";
import { ActionStopNoteRecorder } from "../action-stop-note-recorder.js";
import type { ProjectActionService } from "../project-action-service.js";
import { MessageRepo } from "../../../agents/conversation/persistence/message-repo.js";
import { ThreadRepo } from "../../../thread-control/persistence/thread-repo.js";
import { WorkspaceRepo } from "../../../projects/persistence/workspace-repo.js";
import { ThreadStartupStateStore } from "../../../thread-startup/thread-startup-state-store.js";
import { ThreadStartupStore } from "../../../thread-startup/persistence/thread-startup-store.js";
import { createThreadPersistenceTestRuntime } from "../../../thread-control/testing/thread-persistence-test-runtime.js";

const startedAt = "2026-12-08T10:00:00.000Z";
const stoppedAt = "2026-12-08T10:04:12.000Z";

async function harness(outcome: "ready" | "running" = "ready", firstTurn = true) {
  const runtime = createThreadPersistenceTestRuntime();
  const workspace = await new WorkspaceRepo(runtime.reader, runtime.writer).create("Fixture", "/fixture", true);
  const thread = await new ThreadRepo(runtime.reader, runtime.writer).create(workspace.id, "Feature", "worktree", "feature");
  const startupStore = new ThreadStartupStore(runtime.database);
  const startups = new ThreadStartupStateStore(startupStore, () => new Date("2026-12-08T10:00:01.000Z"));
  const startupId = "00000000-0000-4000-8000-000000000001";
  startups.start({ startupId, workspaceId: workspace.id, kind: "managed-worktree" });
  startups.bindThread(startupId, thread.id);
  startups.advance(startupId, "thread");
  startups.advance(startupId, "worktree");
  startups.advance(startupId, "setup", { phase: "setup", actions: [
    { actionId: "web", runId: "run-2", scriptHash: "a".repeat(64), outcome },
  ] });
  startups.advance(startupId, "agent");
  if (firstTurn) {
    runtime.database.prepare(`INSERT OR IGNORE INTO canonical_agent_threads
      (id, workspace_id, root_thread_id, provider_id, activity_state, created_at, updated_at)
      VALUES (?, ?, ?, 'codex', 'running', ?, ?)`).run(thread.id, workspace.id, thread.id, startedAt, startedAt);
    runtime.database.prepare(`INSERT INTO canonical_agent_turns
      (id, thread_id, execution_id, status, trigger_json, permission_mode, started_at, created_at, updated_at)
      VALUES ('first-turn', ?, 'execution', 'running', '{}', 'full', ?, ?, ?)`)
      .run(thread.id, "2026-12-08T10:00:02.000Z", startedAt, startedAt);
  }
  const updates = new Set<Parameters<ProjectActionService["onUpdate"]>[0]>();
  const outputs = new Set<Parameters<ProjectActionService["onCommandOutput"]>[0]>();
  const messages = new MessageRepo(runtime.reader, runtime.writer);
  const published: Message[] = [];
  const recorder = new ActionStopNoteRecorder({
    database: runtime.reader,
    actions: {
      onUpdate: (listener) => { updates.add(listener); return () => { updates.delete(listener); }; },
      onCommandOutput: (listener) => { outputs.add(listener); return () => { outputs.delete(listener); }; },
    },
    startups: startupStore, messages, progress: { publishActionStop: (message) => { published.push(message); } },
  });
  const run: WorkspaceEnvironmentActionRun = {
    runId: "run-2", actionId: "web", actionName: "Web server", threadId: thread.id, workspaceId: workspace.id,
    revision: 2, trigger: "startup", terminalSessionId: "terminal", port: null,
    status: "failed", exitCode: 1, createdAt: startedAt, startedAt, finishedAt: stoppedAt,
    snapshot: { platform: "linux", script: "bun dev", checkoutPath: "/fixture",
      terminal: { executable: "sh", arguments: [] }, environmentNames: [] },
  };
  return {
    recorder, messages, published, run,
    output: (value: WorkspaceEnvironmentActionRun, text: string) => {
      for (const listener of outputs) listener(value, Buffer.from(text));
    },
    update: (value: WorkspaceEnvironmentActionRun) => {
      for (const listener of updates) listener({ threadId: value.threadId, actionId: value.actionId, runId: value.runId, run: value });
    },
    notes: () => messages.listByThread(thread.id, 100).messages,
  };
}

it("persists and publishes one released-run note with decoded evidence from that run only", async () => {
  const h = await harness();
  h.output({ ...h.run, runId: "run-1" }, "Earlier run secret\n");
  h.update({ ...h.run, runId: "run-1", status: "completed", exitCode: 0 });
  h.output(h.run, "Starting web\n\x1b[31mAddress already in use\x1b[0m\x07\n\n");
  h.update(h.run);
  h.update(h.run);
  await h.recorder.stop();
  const notes = h.notes();
  expect(notes).toHaveLength(1);
  expect(notes[0]).toMatchObject({ id: "action-stop:run-2", role: "system", timestamp: stoppedAt,
    actionStop: { actionId: "web", actionName: "Web server", runId: "run-2", exitCode: 1,
      startedAt, stoppedAt, causeLine: "Address already in use", tail: "Starting web\nAddress already in use\n", dismissedAt: null } });
  expect(h.published).toEqual(notes);
}, 30_000);

it.each(["startup", "manual"] as const)("records successor failures after a %s restart of a released run", async (trigger) => {
  const h = await harness();
  h.update(h.run);
  const successor = { ...h.run, runId: "run-3", trigger, startedAt: "2026-12-08T10:00:01.500Z", finishedAt: "2026-12-08T10:06:00.000Z" };
  h.output(successor, "Successor failed\n");
  h.update(successor);
  h.update(successor);
  await h.recorder.stop();
  expect(h.notes().map((note) => note.id)).toEqual(["action-stop:run-2", "action-stop:run-3"]);
  expect(h.notes()[1]?.actionStop).toMatchObject({ runId: "run-3", causeLine: "Successor failed", tail: "Successor failed\n" });
  expect(h.published).toEqual(h.notes());
});

it("does not release a successor of a run that never passed the release gate", async () => {
  const h = await harness("running");
  h.update({ ...h.run, runId: "run-3", startedAt: "2026-12-08T10:05:00.000Z", finishedAt: "2026-12-08T10:06:00.000Z" });
  await h.recorder.stop();
  expect(h.notes()).toEqual([]);
  expect(h.published).toEqual([]);
});

it("does not record an earlier run of an action that was released later", async () => {
  const h = await harness();
  h.update({ ...h.run, runId: "run-1" });
  await h.recorder.stop();
  expect(h.notes()).toEqual([]);
  expect(h.published).toEqual([]);
});

it.each([
  { name: "exit zero", status: "completed", exitCode: 0, outcome: "ready", firstTurn: true, trigger: "startup" },
  { name: "user or app stop", status: "interrupted", exitCode: null, outcome: "ready", firstTurn: true, trigger: "startup" },
  { name: "wait-gated run", status: "failed", exitCode: 1, outcome: "running", firstTurn: true, trigger: "startup" },
  { name: "crash before first turn", status: "failed", exitCode: 1, outcome: "ready", firstTurn: false, trigger: "startup" },
  { name: "manual run", status: "failed", exitCode: 1, outcome: "ready", firstTurn: true, trigger: "manual" },
] as const)("does not record $name", async ({ status, exitCode, outcome, firstTurn, trigger }) => {
  const h = await harness(outcome, firstTurn);
  h.output(h.run, "failure\n");
  h.update({ ...h.run, status, exitCode, trigger });
  await h.recorder.stop();
  expect(h.notes()).toEqual([]);
  expect(h.published).toEqual([]);
});

it("bounds long output by both characters and lines and bounds the cause separately", async () => {
  const h = await harness();
  h.output(h.run, "old\n".repeat(100) + "x".repeat(5_000));
  h.update(h.run);
  await h.recorder.stop();
  expect(h.notes()[0]?.actionStop).toMatchObject({ tail: "x".repeat(4_000), causeLine: "x".repeat(512) });
  const lines = await harness();
  lines.output(lines.run, Array.from({ length: 60 }, (_, index) => `line ${index}`).join("\n"));
  lines.update(lines.run);
  await lines.recorder.stop();
  expect(lines.notes()[0]?.actionStop?.tail).toBe(Array.from({ length: 40 }, (_, index) => `line ${index + 20}`).join("\n"));
});
