import "reflect-metadata";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as NodeHTTP from "node:http";
import * as NodeEvents from "node:events";
import * as NodeFSPromises from "node:fs/promises";
import { container } from "tsyringe";
import { afterEach, expect, it, vi } from "vitest";
import { createClaudeProvider, createCodexProvider, warmCodexProviderVersion, type ProviderHostPorts } from "@mcode/providers";
import type { IAgentProvider } from "@mcode/contracts/providers/interfaces";
import { ApprovalService } from "../../agents/approvals/approval-service.js";
import { BrowserAutomationSessionLease } from "../../browser-automation/index.js";
import { BackgroundToolSettlementEffect } from "../../agents/turns/background-tool-settlement-effect.js";
import { McodeMcpServer, McodeSessionAuthority, createThreadControlToolkit } from "../../mcode-mcp/index.js";
import { ThreadControlService } from "../../thread-control/authority/thread-control-service.js";
import { DelegatedTaskService } from "../../thread-control/delegation/delegated-task-service.js";
import { ThreadLaunchService } from "../../thread-control/launch/thread-launch-service.js";
import { ThreadStartupService } from "../../thread-startup/thread-startup-service.js";
import { CoordinatorWakeService } from "../../thread-control/delegation/coordinator-wake-service.js";
import { PlannedRestart } from "../../agents/recovery/planned-restart/index.js";
import { TurnSteerRepo } from "../../agents/steering/persistence/turn-steer-repo.js";
import { TurnSteerService } from "../../agents/steering/turn-steer-service.js";
import { TurnSteerRuntimePort } from "../../agents/steering/turn-steer-runtime-port.js";
import { subscribeCommittedCanonicalEvents } from "../../agents/canonical/committed-canonical-events.js";
import { openWorkerServiceFixture } from "../../agents/orchestration/__tests__/worker-turn-fixture.js";
import { loadProviderRecording, RecordedProcessPort } from "../provider-recording.js";
import { ReplayPacing } from "../replay-pacing.js";
import { remapPaths } from "../replay-child.js";
import { validateProviderRecordingFixture } from "@mcode/providers/conformance";

const fixtures = NodePath.resolve(import.meta.dirname, "../../../../../../fixtures/provider-recordings");
const launchGuard = vi.hoisted(() => ({ launches: 0 }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeChildProcess>();
  return { ...actual, spawn: vi.fn((command: string, ...args: unknown[]) => {
    if (command === process.execPath || /claude|codex/i.test(command)) {
      launchGuard.launches++;
      throw new Error("Provider launch forbidden in fixture replay");
    }
    return Reflect.apply(actual.spawn, actual, [command, ...args]);
  }) };
});
let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => { await cleanup?.(); cleanup = undefined; vi.restoreAllMocks(); });

const recordings = (await NodeFSPromises.readdir(fixtures)).filter((file) => file.endsWith(".mcrec.jsonl"));
const cases = await Promise.all(recordings.map(async (file) => {
  const id = file.replace(".mcrec.jsonl", "");
  const expected = JSON.parse(await NodeFSPromises.readFile(NodePath.join(fixtures, id + ".expected.json"), "utf8")) as { provider: "claude" | "codex"; turns: string[] }[];
  return { id, providerId: expected[0]!.provider, expected };
}));

it("replays the committed Write approval within a POSIX project root", async () => {
  const scenarios = JSON.parse(await NodeFSPromises.readFile(NodePath.join(fixtures, "scenarios.json"), "utf8")) as Record<string, { id: string }>;
  const recording = await loadProviderRecording(NodePath.join(fixtures, scenarios["claude-approval"]!.id + ".mcrec.jsonl"));
  const requests = recording.entries.filter((entry) => entry.kind === "out").map((entry) => JSON.parse(entry.line));
  const write = requests.find((message) => message.type === "control_request" && message.request.subtype === "can_use_tool" && message.request.tool_name === "Write");
  const mapped = remapPaths(write.request.input, recording.header.projectRoot, "/fixture/project") as { file_path: string };
  expect(NodePath.posix.relative("/fixture/project", mapped.file_path)).toBe("replay-approval.txt");
  expect(NodePath.posix.resolve(mapped.file_path)).toBe("/fixture/project/replay-approval.txt");
});

it.each(cases)("replays committed $id through the real $providerId adapter, orchestration and canonical writer", async ({ id, providerId, expected }) => {
  const file = NodePath.join(fixtures, id + ".mcrec.jsonl");
  const recording = await loadProviderRecording(file);
  validateProviderRecordingFixture([recording.header, ...recording.entries]);
  // Remove waiting, preserving global order and all protocol gates, including auxiliary lanes.
  recording.entries = recording.entries.map((entry) => ({ ...entry, t: 0, ...(entry.kind === "mcp" ? { tEnd: 0 } : {}) }));
  let port!: RecordedProcessPort;
  let provider!: IAgentProvider;
  launchGuard.launches = 0;
  const pacing = new ReplayPacing();
  pacing.seek(Number.MAX_VALUE);
  const fixture = await openWorkerServiceFixture(providerId, undefined, undefined, (host: ProviderHostPorts, directory: string) => {
    container.resolve(BrowserAutomationSessionLease).configure({ worktreeIdentity: directory });
    port = new RecordedProcessPort(recording, directory,
      (threadId) => container.resolve(ThreadStartupService).findByThreadId(threadId)?.startupId, pacing);
    host.processes = port;
    const input = { host, configuration: { cliPath: process.execPath, idleSessionTtlMs: 600_000 },
      claude: { skills: { list: async () => [] } },
      codex: { settings: { get: () => ({ cliPath: process.execPath }) },
        attachments: { persistGeneratedImageFromPath: () => { throw new Error("Unexpected generated image"); } },
        catalog: { listModels: async () => [], currentSkills: () => [], currentPrompts: () => [],
          refreshCustomPrompts: async () => ({ prompts: [] }), shutdown: async () => {} } } };
    provider = providerId === "claude" ? createClaudeProvider(input) : createCodexProvider(input);
    return provider;
  });
  const control = container.resolve(ThreadControlService);
  if (!fixture.workers.progress) throw new Error("Accepted progress is required");
  container.resolve(BackgroundToolSettlementEffect).bindAcceptedProgress(fixture.workers.progress);
  const tasks = container.resolve(DelegatedTaskService);
  const launch = container.resolve(ThreadLaunchService);
  const authority = container.resolve(McodeSessionAuthority);
  const mcp = new McodeMcpServer({ authority, logger: { error: () => {} }, toolkits: [createThreadControlToolkit({
    authority, service: { workspaceSearch: control.workspaceSearch.bind(control), worktreeList: control.worktreeList.bind(control),
      threadTargetList: control.threadTargetList.bind(control), threadSearch: control.threadSearch.bind(control),
      threadGet: control.threadGet.bind(control), threadSend: control.threadSend.bind(control),
      threadStop: control.threadStop.bind(control), threadWait: control.threadWait.bind(control),
      delegate: tasks.delegate.bind(tasks), status: tasks.status.bind(tasks), cancel: tasks.cancel.bind(tasks), launch: launch.launch.bind(launch) },
  })] });
  const server = NodeHTTP.createServer((request, response) => { void mcp.handle(request, response); });
  server.listen(0, "127.0.0.1");
  await NodeEvents.once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("MCP listener has no port");
  mcp.setPort(address.port);
  container.registerInstance(McodeMcpServer, mcp);
  const steerRuntime = container.resolve(TurnSteerRuntimePort);
  const wake = new CoordinatorWakeService({ tasks, threads: fixture.threads, canonical: fixture.canonical, messages: fixture.messages,
    steers: container.resolve(TurnSteerRepo), steer: container.resolve(TurnSteerService), plannedRestart: container.resolve(PlannedRestart),
    runtime: { runningTurn: (threadId) => steerRuntime.runningTurn(threadId),
      isActive: (threadId) => fixture.service.runtimeAccess().activeThreadIds().includes(threadId),
      sendMessage: (command) => fixture.service.sendMessage(command) } });
  const offRoster = tasks.onRosterChanged((threadId) => wake.nudge(threadId));
  const offStartups = container.resolve(ThreadStartupService).subscribe((startup) => tasks.taskChanged(startup.startupId));
  const changed = (threadId: string) => {
    tasks.childChanged(threadId);
    const thread = fixture.threads.findById(threadId);
    wake.nudge(thread?.delegation_coordinator_thread_id ?? threadId);
  };
  const offTurns = subscribeCommittedCanonicalEvents((events) => {
    for (const event of events) if (["turn.completed", "turn.errored", "turn.interrupted"].includes(event.payload.type)) changed(event.routing.threadId);
  });
  const offReleased = fixture.service.onRuntimeReleased(changed);
  cleanup = async () => {
    offRoster(); offStartups(); offTurns(); offReleased(); await wake.dispose();
    port.fence(); await provider.shutdown(); await mcp.close();
    server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve()));
    await fixture.close();
  };
  NodeChildProcess.execFileSync("git", ["init", "-b", "main", fixture.directory], { stdio: "ignore" });
  NodeChildProcess.execFileSync("git", ["-C", fixture.directory, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "commit", "--allow-empty", "-m", "test: initialize replay fixture"], { stdio: "ignore" });
  port.bindRootThread(fixture.thread.id);
  await warmCodexProviderVersion(process.execPath, port.run);
  const approvals = container.resolve(ApprovalService);
  const outcomes: unknown[] = [];
  approvals.start({ publishApprovalRequest: (request) => port.approvalRequested(request),
    publishApprovalResolved: (resolution) => outcomes.push(resolution.outcome) });
  port.approvalDriver((params) => {
    const { requestId, ...response } = params;
    return approvals.respondToApproval(requestId, response);
  });
  const action = recording.entries.find((entry) => entry.kind === "action" && entry.action === "create-and-send");
  if (action?.kind !== "action" || action.action !== "create-and-send") throw new Error("Missing scripted prompt");
  await fixture.service.sendMessage({ ...action.params, threadId: fixture.thread.id });
  await vi.waitFor(() => {
    const turns = fixture.db.query<{ status: string }, [string]>("SELECT status FROM canonical_agent_turns WHERE thread_id=?").all(fixture.thread.id);
    expect(turns.map((turn) => turn.status)).toEqual(expected[0]!.turns);
  }, { timeout: 15_000, interval: 10 });
  await fixture.workers.progress?.waitForTerminalSaves(fixture.thread.id);
  await vi.waitFor(() => { expect(port.threadIds()).toHaveLength(expected.length); }, { timeout: 10_000 });
  expect(fixture.db.query<{ id: string }, [string]>("SELECT id FROM threads WHERE delegation_coordinator_thread_id=? ORDER BY created_at")
    .all(fixture.thread.id).map((thread) => thread.id)).toEqual(port.threadIds().slice(1));
  await vi.waitFor(async () => {
    const observed = [];
    for (const threadId of port.threadIds()) {
      await fixture.workers.progress?.waitForTerminalSaves(threadId);
      const rows = fixture.db.query<{ kind: string; payload_json: string }, [string]>(
        "SELECT kind, payload_json FROM canonical_agent_items WHERE thread_id=? ORDER BY rowid").all(threadId);
      const items = rows.filter((row) => row.kind !== "system").map((row) => {
        const p = JSON.parse(row.payload_json);
        if (p.projection === "message") return { kind: row.kind, role: p.message.role, text: p.message.content };
        if (p.projection === "assistantText") return { kind: row.kind, text: p.content };
        if (p.projection === "narrationSegment") return { kind: row.kind, text: p.record.text };
        if (p.projection === "toolCall") return { kind: row.kind, name: p.record.tool_name, toolKind: p.record.kind ?? null, subject: p.record.subject ?? null,
          phase: p.record.phase ?? null, background: p.record.background ?? false, backgroundKind: p.record.background_kind ?? null, status: p.record.status,
          input: p.record.input_summary, output: p.record.output_summary, exitCode: p.record.exit_code };
        throw new Error("Unexpected visible canonical row");
      });
      const usage = rows.map((row) => JSON.parse(row.payload_json)).filter((p) => p.runtimeEvent?.event?.type === "turnComplete")
        .map((p) => { const { threadId: _thread, turnExecutionId: _execution, ...values } = p.runtimeEvent.event; return values; });
      const thread = fixture.threads.findById(threadId)!;
      observed.push({ provider: thread.provider, model: thread.model, items, usage,
        turns: fixture.db.query<{ status: string }, [string]>("SELECT status FROM canonical_agent_turns WHERE thread_id=? ORDER BY rowid").all(threadId).map((turn) => turn.status) });
    }
    const normalize = (value: unknown) => JSON.parse(JSON.stringify(value).split(fixture.directory.replaceAll("\\", "\\\\")).join("$PROJECT_ROOT")
      .split(fixture.directory.replaceAll("\\", "/")).join("$PROJECT_ROOT")
      .replace(/\$PROJECT_ROOT\/\.fixture-paths\/([a-f0-9]+)(?:\/(?:powershell\.exe|sh))?/g, "$ABSOLUTE_PATH_$1")
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<id>"));
    expect(normalize(observed)).toEqual(expected);
  }, { timeout: 10_000, interval: 10 });
  expect(outcomes).toEqual(recording.entries.some((entry) => entry.kind === "action" && entry.action === "approval")
    ? [{ status: "allowed", intent: "allow_once", choiceLabel: "Allow once" }] : []);
  expect(approvals.listPendingApprovals()).toEqual([]);
  expect(launchGuard.launches).toBe(0);
}, 25_000);
