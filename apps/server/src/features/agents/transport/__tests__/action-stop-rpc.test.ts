import "reflect-metadata";
import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";
import { expect, it, vi } from "vitest";
import { MessageSchema, type ActionStopMarker } from "@mcode/contracts/models/message";
import { CanonicalAgentProgressFrameSchema } from "@mcode/contracts/models/canonical-agent-progress";
import { WorkspaceEnvironmentActionRunSchema } from "@mcode/contracts/models/workspace-environment";
import { routeMessage, type RouterDeps } from "../../../../application/transport/ws-router.js";
import { createThreadPersistenceTestRuntime } from "../../../thread-control/testing/thread-persistence-test-runtime.js";
import { ThreadRepo } from "../../../thread-control/persistence/thread-repo.js";
import { WorkspaceRepo } from "../../../projects/persistence/workspace-repo.js";
import { MessageRepo } from "../../conversation/persistence/message-repo.js";
import { CanonicalAcceptedProgress } from "../../canonical/canonical-accepted-progress.js";
import { CanonicalAgentBoundary } from "../../canonical/canonical-agent-boundary.js";
import { CanonicalAgentWriterClient } from "../../canonical/canonical-agent-writer-client.js";
import { CanonicalExecutionWriterPort } from "../../canonical/canonical-execution-writer-port.js";
import { ExecutionWorkerHandler } from "../../execution/execution-worker-handler.js";
import { WorkspaceEnvironmentService } from "../../../projects/environment/workspace-environment-service.js";
import { ProjectActionService, PROJECT_ACTION_CLOCK_TOKEN, PROJECT_ACTION_RUN_ID_FACTORY_TOKEN } from "../../../projects/environment/project-action-service.js";
import { ProjectActionRunRepo } from "../../../projects/environment/persistence/project-action-run-repo.js";
import { routeWorkspaceEnvironment } from "../../../projects/environment/transport/workspace-environment-rpc.js";
import { InMemoryPtyHostAdapter } from "../../../terminal/testing/in-memory-pty-host-adapter.js";
import { actionTerminalTestFixture, ACTION_TEST_THREAD, ACTION_TEST_WORKSPACE } from "../../../terminal/testing/action-terminal-test-fixture.js";
import { TERMINAL_BACKEND_TOKEN } from "../../../terminal/backends/terminal-backend.js";

it("returns the live terminal sequence for concurrent and stale guarded restarts", async () => {
  const root = NodePath.resolve("../../.dev/fixture-repo", `note-restart-${crypto.randomUUID()}`);
  await NodeFSPromises.mkdir(root, { recursive: true });
  const runtime = createThreadPersistenceTestRuntime();
  runtime.database.query("INSERT INTO workspaces (id, name, path) VALUES (?, 'Fixture', ?)").run(ACTION_TEST_WORKSPACE, root);
  runtime.database.query("INSERT INTO threads (id, workspace_id, title, branch) VALUES (?, ?, 'Feature', 'main')").run(ACTION_TEST_THREAD, ACTION_TEST_WORKSPACE);
  const host = new InMemoryPtyHostAdapter("1");
  const fixture = actionTerminalTestFixture(host, root, {
    id: "certified:windows-powershell-7", name: "PowerShell", executable: "pwsh.exe", arguments: [], source: "certified", platform: "windows",
  });
  const environment = new WorkspaceEnvironmentService({ threads: fixture.threads, workspaces: fixture.workspaces,
    terminalCommands: fixture.commands, mcodeDir: NodePath.join(root, "data"), platform: "windows" });
  fixture.scope.registerInstance(ProjectActionRunRepo, new ProjectActionRunRepo(runtime.reader, runtime.writer));
  fixture.scope.registerInstance(WorkspaceEnvironmentService, environment);
  fixture.scope.registerInstance(TERMINAL_BACKEND_TOKEN, fixture.backend);
  fixture.scope.registerInstance(PROJECT_ACTION_CLOCK_TOKEN, () => new Date());
  let runSequence = 0;
  fixture.scope.registerInstance(PROJECT_ACTION_RUN_ID_FACTORY_TOKEN, () => `note-run-${++runSequence}`);
  const actions = fixture.scope.resolve(ProjectActionService);
  const creates = vi.spyOn(host, "create");
  try {
    await environment.save({ workspaceId: ACTION_TEST_WORKSPACE, sourceRevision: null,
      document: { version: "0.0.1", actions: [{ id: "web", name: "Web", command: { default: "bun run web" } }] } });
    const slot = { threadId: ACTION_TEST_THREAD, actionId: "web" };
    const original = await actions.start(slot);
    expect(original.runSeq).toBe(1);
    const command = creates.mock.calls[0]?.[0];
    if (!command) throw new Error("Missing initial command");
    host.emitExit(command.sessionId, 1);
    await vi.waitFor(() => expect(actions.get(slot)?.status).toBe("failed"));
    const params = { ...slot, expectedRunId: original.runId };
    const deps = { projectActionService: actions, workspaceEnvironmentService: environment,
      workspaceService: new WorkspaceRepo(runtime.reader, runtime.writer) };
    const restart = () => routeWorkspaceEnvironment("workspace.environment.action.restart", params, deps);
    const [first, concurrent] = await Promise.all([restart(), restart()]);
    expect(first).toMatchObject({ runId: "note-run-2", status: "running", runSeq: 3 });
    expect(concurrent).toEqual(first);
    expect(await restart()).toEqual(first);
    const { runSeq: _runSeq, ...retained } = WorkspaceEnvironmentActionRunSchema().parse(first);
    expect(actions.get(slot)).toEqual(retained);
    expect(new ProjectActionRunRepo(runtime.reader, runtime.writer).get(ACTION_TEST_THREAD, "web")?.runSeq).toBeUndefined();
    expect(fixture.backend.listActiveSessions()).toMatchObject([{ ptyId: original.terminalSessionId, runSeq: 3 }]);
  } finally {
    await actions.dispose();
    await fixture.terminals.shutdown();
    await NodeFSPromises.rm(root, { recursive: true, force: true });
  }
}, 60_000);

const pushes = vi.hoisted(() => ({ frames: [] as unknown[] }));
vi.mock("../../../../application/transport/push.js", () => ({
  broadcast: (channel: string, data: unknown) => {
    if (channel === "agent.canonical") pushes.frames.push(data);
  },
  subscribedThreadIds: () => new Set<string>(),
}));

function publishedMessages() {
  return pushes.frames.flatMap((value) => {
    const frame = CanonicalAgentProgressFrameSchema().parse(value);
    if (frame.phase !== "accepted") return [];
    return frame.events.flatMap((event) => {
      if (event.payload.type !== "item.recorded" || event.payload.item.payload.projection !== "message") return [];
      return [MessageSchema().parse(event.payload.item.payload.message)];
    });
  });
}

it("rejects malformed dismissals and publishes the persisted dismissal only once", async () => {
  pushes.frames.length = 0;
  const runtime = createThreadPersistenceTestRuntime();
  const workspace = await new WorkspaceRepo(runtime.reader, runtime.writer).create("Fixture", "/fixture", true);
  const thread = await new ThreadRepo(runtime.reader, runtime.writer).create(workspace.id, "Feature", "worktree", "feature");
  const messageRepo = new MessageRepo(runtime.reader, runtime.writer);
  const marker: ActionStopMarker = {
    actionId: "web", actionName: "web", runId: "rpc-run", exitCode: 1,
    startedAt: "2026-12-08T10:00:00.000Z", stoppedAt: "2026-12-08T10:04:12.000Z",
    causeLine: "Address already in use", tail: "Starting web\nAddress already in use", dismissedAt: null,
  };
  const note = await messageRepo.createActionStop(thread.id, marker);
  const writer = new CanonicalAgentWriterClient(runtime.writer);
  const progress = new CanonicalAcceptedProgress(new CanonicalAgentBoundary(runtime.reader, runtime.writer, writer, () => {}), writer);
  const handler = new ExecutionWorkerHandler(new CanonicalExecutionWriterPort(writer, () => {}, undefined, undefined, progress));
  await handler.handle({
    requestId: 1, ordinal: 1,
    execution: { threadId: thread.id, turnId: "stop-test-turn", executionId: "00000000-0000-4000-8000-000000000123" },
    lease: { ownerEpoch: 1, workerIndex: 0, workerGeneration: 1, leaseId: "stop-test-lease" },
    command: { kind: "start", providerId: "codex", publishParentStart: true,
      parentLive: { planFeature: "none", precedingMessageId: "stop-test-user" },
      input: { thread: { id: thread.id, workspaceId: workspace.id, providerId: "codex", createdAt: marker.startedAt },
        turnId: "stop-test-turn", executionId: "00000000-0000-4000-8000-000000000123", permissionMode: "full", providerIdentities: [],
        userMessage: { kind: "create", messageId: "stop-test-user", content: "Build web", sequence: 2 } } },
  });
  pushes.frames.length = 0;
  const deps = { messageRepo, canonicalProgress: progress } as RouterDeps;
  const dismiss = (params: unknown) => routeMessage(JSON.stringify({ id: "dismiss", method: "thread.actionStop.dismiss", params }), deps);
  try {
    progress.publishActionStop(note);
    expect(publishedMessages()).toEqual([note]);
    for (const params of [{ threadId: thread.id }, { threadId: "", messageId: note.id }, { threadId: thread.id, messageId: note.id, extra: true }]) {
      expect(await dismiss(params)).toMatchObject({ error: { code: "INVALID_PARAMS" } });
    }
    expect(messageRepo.findById(note.id)?.actionStop?.dismissedAt).toBeNull();
    expect(await dismiss({ threadId: thread.id, messageId: note.id })).toEqual({ id: "dismiss", result: undefined });
    const dismissed = messageRepo.findById(note.id);
    expect(dismissed?.actionStop?.dismissedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(await dismiss({ threadId: thread.id, messageId: note.id })).toEqual({ id: "dismiss", result: undefined });
    expect(messageRepo.findById(note.id)).toEqual(dismissed);
    expect(publishedMessages()).toEqual([note, dismissed]);
  } finally {
    await progress.close({ attemptsUntil: Date.now() + 1_000 });
  }
}, 30_000);
