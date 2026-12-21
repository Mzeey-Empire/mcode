import { Effect } from "effect";
import "reflect-metadata";
import * as NodeEvents from "node:events";
import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import type { ApprovalRequest, ApprovalRespondResult } from "@mcode/contracts/models/approval";
import type { ProviderRecordingEntry, ProviderRecordingHeader } from "@mcode/contracts/models/provider-recording";
import { createMockApproval } from "@mcode/contracts/testing";
import type { ProviderProcessPort, StdioChild } from "@mcode/providers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApprovalService } from "../../agents/approvals/approval-service.js";
import { AgentService } from "../../agents/orchestration/agent-service.js";
import { routeAgentRpc } from "../../agents/transport/agent-rpc.js";
import { loadProviderRecording, ProviderRecorder, RecordedProcessPort } from "../provider-recording.js";

type ApprovalAction = Extract<ProviderRecordingEntry, { action: "approval" }>;
const header: ProviderRecordingHeader = { v: 1, id: "approval", appRevision: "test", wallStart: "2026-12-16T00:00:00Z",
  complete: true, rootThread: "recorded-thread", projectRoot: "/recorded", providers: [{ id: "claude", cliVersion: "test", sdkVersion: "test" }] };
const children: StdioChild[] = [];
let directory: string | undefined;
let flush: (() => Promise<void>) | undefined;

function request(requestId = "card", toolCallId = "tool"): ApprovalRequest {
  return createMockApproval({ requestId, toolCallId, threadId: "replay-thread", providerId: "claude",
    subject: { kind: "tool", toolName: "Write" }, noteChoiceId: "deny" });
}

function action(seq: number, delay: number, toolCallId = "tool", choiceId = "allow", note?: string): ApprovalAction {
  return { kind: "action", action: "approval", seq, t: 1_000_000 + delay * 1000, thread: "recorded-thread", toolCallId,
    params: { requestId: "recorded-card", choiceId, ...(note ? { note } : {}) } };
}

function playback(actions: ApprovalAction[], wire: ProviderRecordingEntry[] = [], installDriver = true) {
  const port = new RecordedProcessPort({ header, entries: [
    { kind: "spawn", seq: 0, t: 1_000_000, lane: "root", provider: "claude", purpose: "session", argvShape: [] },
    ...actions, ...wire,
  ] }, "/runtime");
  const child = port.spawnStdio({ command: "never-execute", args: [], provider: "claude", purpose: "session", threadId: "replay-thread" });
  children.push(child);
  const answer = vi.fn(async (_params: ApprovalAction["params"]): Promise<ApprovalRespondResult> => ({ status: "resolved" }));
  if (installDriver) port.approvalDriver(answer);
  return { port, child, answer, listenerCount: () => (child as NodeEvents.EventEmitter).listenerCount("exit") };
}

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] }); });
afterEach(async () => {
  for (const child of children.splice(0)) child.kill("SIGTERM");
  await flush?.();
  flush = undefined;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  if (directory) await NodeFSPromises.rm(directory, { recursive: true, force: true });
  directory = undefined;
});

function familyRecording(includeChildDecision = true): { header: ProviderRecordingHeader; entries: ProviderRecordingEntry[] } {
  return { header, entries: [
    { kind: "action", action: "create-and-send", seq: 0, t: 0, thread: header.rootThread,
      params: { workspaceId: "workspace", provider: "claude", model: "haiku", content: "Delegate" } },
    { kind: "spawn", seq: 1, t: 1_000_000, lane: "root", thread: header.rootThread, provider: "claude", purpose: "session", argvShape: [] },
    { kind: "mcp", seq: 2, t: 1_000_000, tEnd: 1_000_000, lane: "root", tool: "delegate_task", callId: "delegate", args: {},
      resultIds: { threadId: "recorded-child" } },
    action(3, 100, "tool", "deny"),
    { kind: "spawn", seq: 4, t: 3_000_000, lane: "child", thread: "recorded-child", provider: "claude", purpose: "session", argvShape: [] },
    ...(includeChildDecision ? [{ ...action(5, 2100), thread: "recorded-child" }] : []),
    { kind: "in", seq: 6, t: 3_100_000, lane: "child", line: '{"type":"user","text":"approved"}' },
    { kind: "out", seq: 7, t: 3_100_000, lane: "child", line: '{"type":"text","text":"child finished"}' },
    { kind: "exit", seq: 8, t: 3_100_000, lane: "child", code: 0, signal: null },
  ] };
}

async function familyPlayback(includeChildDecision = true) {
  vi.stubGlobal("fetch", async () => Response.json({ result: { content: [], structuredContent: { threadId: "runtime-child" } } }));
  const port = new RecordedProcessPort(familyRecording(includeChildDecision), "/runtime");
  const root = port.spawnStdio({ command: "never", args: ["--mcp-config", JSON.stringify({ mcpServers: { mcode: { url: "http://replay.invalid", headers: {} } } })],
    provider: "claude", purpose: "session", threadId: "replay-thread" });
  children.push(root);
  await vi.advanceTimersByTimeAsync(300);
  const child = port.spawnStdio({ command: "never", args: [], provider: "claude", purpose: "session", threadId: "runtime-child" });
  children.push(child);
  return { port, root, child };
}

describe("delegated child approvals", () => {
  it("matches a recorded decision to the translated native tool identity on its real approval card", async () => {
    const { port, child, answer } = playback([action(1, 100)], [{ kind: "out", seq: 2, t: 1_000_000, lane: "root",
      line: '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"tool","input":{}}]}}' }]);
    const output: { message: { content: { id: string }[] } }[] = [];
    child.stdout.on("data", (chunk) => output.push(JSON.parse(String(chunk))));
    await vi.advanceTimersByTimeAsync(1);
    const toolId = output[0]!.message.content[0]!.id;
    expect(toolId).not.toBe("tool");
    port.approvalRequested(request("translated-card", toolId));
    await vi.advanceTimersByTimeAsync(100);
    expect(answer.mock.calls).toEqual([[{ requestId: "translated-card", choiceId: "allow" }]]);
    expect(child.exitCode).toBeNull();
  });

  it("matches the recorded thread and native tool id and answers on the child's own clock", async () => {
    const { port, child } = await familyPlayback();
    const delivered: ApprovalAction["params"][] = [];
    let output = "";
    child.stdout.on("data", (chunk) => { output += String(chunk); });
    port.approvalDriver(async (params) => {
      delivered.push(params);
      if (params.requestId === "child-card") child.stdin.write('{"type":"user","text":"approved"}\n');
      return { status: "resolved" };
    });
    port.approvalRequested({ ...request("child-card"), threadId: "runtime-child" });
    port.approvalRequested(request("root-card"));
    await vi.advanceTimersByTimeAsync(99);
    expect(delivered).toEqual([{ requestId: "root-card", choiceId: "deny" }]);
    expect(output).toBe("");
    await vi.advanceTimersByTimeAsync(1);
    expect(delivered).toEqual([{ requestId: "root-card", choiceId: "deny" }, { requestId: "child-card", choiceId: "allow" }]);
    expect(output).toBe('{"type":"text","text":"child finished"}\n');
    expect(child.exitCode).toBe(0);
  });

  it("fails only the child lane when its card has no recorded decision even if the root tool id matches", async () => {
    const { port, root, child } = await familyPlayback(false);
    const delivered: ApprovalAction["params"][] = [];
    port.approvalDriver(async (params) => { delivered.push(params); return { status: "resolved" }; });
    port.approvalRequested({ ...request("child-card"), threadId: "runtime-child" });
    await vi.advanceTimersByTimeAsync(100);
    expect(child.exitCode).toBe(1);
    expect(root.exitCode).toBeNull();
    expect(delivered).toEqual([]);
  });

  it("refuses a user agent.send to a bound replayed child before turn dispatch", async () => {
    const scratch = NodePath.resolve(import.meta.dirname, "../../../../../..", ".codex", "tmp");
    await NodeFSPromises.mkdir(scratch, { recursive: true });
    directory = await NodeFSPromises.mkdtemp(NodePath.join(scratch, "mutation-"));
    const recordings = NodePath.join(directory, ".dev/replays/recordings");
    await NodeFSPromises.mkdir(recordings, { recursive: true });
    const recording = familyRecording();
    await NodeFSPromises.writeFile(NodePath.join(recordings, "approval.mcrec.jsonl"),
      [recording.header, ...recording.entries].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("MCODE_PROVIDER_REPLAY_MODE", "replay");
    vi.stubEnv("MCODE_WORKTREE_IDENTITY", directory);
    vi.resetModules();
    vi.stubGlobal("fetch", async () => Response.json({ result: { content: [], structuredContent: { threadId: "runtime-child" } } }));
    const runtime = await import("../provider-replay-runtime.js");
    await runtime.selectProviderRecording("approval");
    runtime.providerThreadCreated("replay-thread");
    const processes = runtime.providerRecordingProcesses({} as ProviderProcessPort);
    children.push(processes.spawnStdio({ command: "never", args: ["--mcp-config", JSON.stringify({ mcpServers: { mcode: { url: "http://replay.invalid", headers: {} } } })],
      provider: "claude", purpose: "session", threadId: "replay-thread" }));
    await vi.advanceTimersByTimeAsync(300);
    const child = processes.spawnStdio({ command: "never", args: [], provider: "claude", purpose: "session", threadId: "runtime-child" });
    children.push(child);
    let output = "";
    child.stdout.on("data", (chunk) => { output += String(chunk); });
    const service = new AgentService({} as ConstructorParameters<typeof AgentService>[0]);
    service.bindThreadMutationGuard(runtime.assertProviderReplayMutable);
    await expect(routeAgentRpc("agent.send", { threadId: "runtime-child", content: "Unrecorded user message" },
      { agentService: service } as Parameters<typeof routeAgentRpc>[2])).rejects.toThrow(/Replay threads/);
    child.stdin.write('{"type":"user","text":"approved"}\n');
    await vi.advanceTimersByTimeAsync(100);
    expect(output).toBe('{"type":"text","text":"child finished"}\n');
    expect(child.exitCode).toBe(0);
  });

  it("records an acknowledged child decision while excluding threads outside the recorded family", async () => {
    const scratch = NodePath.resolve(import.meta.dirname, "../../../../../..", ".codex", "tmp");
    await NodeFSPromises.mkdir(scratch, { recursive: true });
    directory = await NodeFSPromises.mkdtemp(NodePath.join(scratch, "record-"));
    const recorder = new ProviderRecorder(directory, "test", "test");
    flush = () => recorder.flush();
    recorder.begin({ workspaceId: "workspace", provider: "claude", model: "haiku", content: "Delegate" });
    recorder.created("replay-thread");
    const live = recorder.wrap({ spawnStdio: () => Object.assign(new NodeEvents.EventEmitter(), {
      stdin: new NodeStream.PassThrough(), stdout: new NodeStream.PassThrough(), stderr: new NodeStream.PassThrough(),
      killed: false, exitCode: null, kill: () => true,
    }) } as unknown as ProviderProcessPort);
    live.spawnStdio({ command: "never", args: [], provider: "claude", purpose: "session", threadId: "replay-thread" });
    const child = live.spawnStdio({ command: "never", args: [], provider: "claude", purpose: "session", threadId: "runtime-child" });
    const decision = { requestId: "child-card", choiceId: "allow" };
    for (const threadId of ["runtime-child", "unrelated-thread"]) {
      expect(await recorder.approval({ ...request("child-card"), threadId, requestId: threadId }, decision,
        async () => ({ status: "resolved" }))).toEqual({ status: "resolved" });
    }
    await recorder.flush();
    const [filename] = await NodeFSPromises.readdir(directory);
    const entries = (await NodeFSPromises.readFile(NodePath.join(directory, filename!), "utf8")).trim().split("\n")
      .slice(1).map((line) => JSON.parse(line) as ProviderRecordingEntry);
    expect(entries.filter((entry) => entry.kind === "action" && entry.action === "approval")).toEqual([
      { kind: "action", action: "approval", thread: "runtime-child", toolCallId: "tool", params: decision, seq: 3, t: 0 },
    ]);
    child.stdin.end();
  });
});

describe("recorded approval driver", () => {
  it("matches several tool ids independently and answers at their recorded offsets", async () => {
    const { port, answer } = playback([action(1, 100, "first"), action(2, 200, "second", "deny")]);
    port.approvalRequested(request("second-card", "second"));
    port.approvalRequested(request("first-card", "first"));
    await vi.advanceTimersByTimeAsync(99);
    expect(answer.mock.calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(answer.mock.calls).toEqual([[{ requestId: "first-card", choiceId: "allow" }]]);
    await vi.advanceTimersByTimeAsync(100);
    expect(answer.mock.calls).toEqual([
      [{ requestId: "first-card", choiceId: "allow" }], [{ requestId: "second-card", choiceId: "deny" }],
    ]);
  });

  it("consumes successive decisions for the same tool id once each", async () => {
    const { port, answer } = playback([action(1, 100), action(2, 200, "tool", "deny")]);
    port.approvalRequested(request("first-card"));
    port.approvalRequested(request("second-card"));
    await vi.advanceTimersByTimeAsync(200);
    expect(answer.mock.calls).toEqual([
      [{ requestId: "first-card", choiceId: "allow" }], [{ requestId: "second-card", choiceId: "deny" }],
    ]);
  });

  it("remaps a denial note before the real wire gate accepts it and releases tool output", async () => {
    const response = { type: "control_response", response: { request_id: "native", subtype: "success",
      response: { behavior: "deny", message: "Do not write /recorded/private.txt" } } };
    const { port, child } = playback([action(1, 100, "tool", "deny", "Do not write /recorded/private.txt")], [
      { kind: "in", seq: 2, t: 1_100_000, lane: "root", line: JSON.stringify(response) },
      { kind: "out", seq: 3, t: 1_100_000, lane: "root", line: '{"type":"tool_result","content":"denied"}' },
      { kind: "exit", seq: 4, t: 1_100_000, lane: "root", code: 0, signal: null },
    ]);
    let output = "";
    child.stdout.on("data", (chunk) => { output += String(chunk); });
    const errors: Error[] = [];
    child.stdin.on("error", (error) => { errors.push(error); });
    const delivered: ApprovalAction["params"][] = [];
    port.approvalDriver(async (params) => {
      delivered.push(params);
      child.stdin.write(JSON.stringify({ ...response, response: { ...response.response,
        response: { behavior: "deny", message: params.note } } }) + "\n");
      return { status: "resolved" };
    });
    port.approvalRequested(request());
    expect(output).toBe("");
    await vi.advanceTimersByTimeAsync(100);
    expect(delivered).toEqual([{ requestId: "card", choiceId: "deny", note: "Do not write /runtime/private.txt" }]);
    expect(output).toBe('{"type":"tool_result","content":"denied"}\n');
    expect(child.exitCode).toBe(0);
    expect(errors).toEqual([]);
  });

  it.each(["decision", "driver"])("fails closed when the recorded %s is missing", async (missing) => {
    const { port, child, answer } = playback(missing === "decision" ? [] : [action(1, 100)], [], missing !== "driver");
    port.approvalRequested(request());
    await vi.advanceTimersByTimeAsync(200);
    expect(child.exitCode).toBe(1);
    expect(answer.mock.calls).toEqual([]);
  });

  it.each(["not_pending", "failed", "rejected"])("fails closed when delivery is %s", async (status) => {
    const { port, child } = playback([action(1, 100)]);
    port.approvalDriver(async () => {
      if (status === "rejected") throw new Error("Synthetic delivery rejection");
      return status === "failed" ? { status, message: "Unavailable" } : { status: "not_pending" };
    });
    port.approvalRequested(request());
    await vi.advanceTimersByTimeAsync(100);
    expect(child.exitCode).toBe(1);
  });

  it("answers immediately when the real card arrives after its recorded offset", async () => {
    const { port, answer } = playback([action(1, 100)]);
    await vi.advanceTimersByTimeAsync(500);
    port.approvalRequested(request());
    await vi.advanceTimersByTimeAsync(0);
    expect(answer.mock.calls).toEqual([[{ requestId: "card", choiceId: "allow" }]]);
    expect(performance.now()).toBe(500);
  });

  it("removes each completed timer and exit listener across twelve approvals", async () => {
    const { port, answer, listenerCount } = playback(Array.from({ length: 12 }, (_, index) => action(index + 1, (index + 1) * 100)));
    for (let index = 0; index < 12; index++) {
      port.approvalRequested(request(`card-${index}`));
      expect(listenerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(100);
      expect(listenerCount()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    }
    expect(answer.mock.calls.map(([params]) => params.requestId)).toEqual([
      "card-0", "card-1", "card-2", "card-3", "card-4", "card-5", "card-6", "card-7", "card-8", "card-9", "card-10", "card-11",
    ]);
  });

  it("cancels outstanding approval timers and removes listeners when the child exits", async () => {
    const { port, child, answer, listenerCount } = playback([action(1, 100), action(2, 200, "second")]);
    port.approvalRequested(request());
    port.approvalRequested(request("second-card", "second"));
    expect(listenerCount()).toBe(2);
    child.kill("SIGTERM");
    expect(listenerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(200);
    expect(answer.mock.calls).toEqual([]);
  });
});

async function recordingFixture() {
  const scratch = NodePath.resolve(import.meta.dirname, "../../../../../..", ".codex", "tmp");
  await NodeFSPromises.mkdir(scratch, { recursive: true });
  directory = await NodeFSPromises.mkdtemp(NodePath.join(scratch, "approval-"));
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("MCODE_PROVIDER_REPLAY_MODE", "record");
  vi.stubEnv("MCODE_WORKTREE_IDENTITY", directory);
  vi.resetModules();
  const runtime = await import("../provider-replay-runtime.js");
  const { routeAgentRpc } = await import("../../agents/transport/agent-rpc.js");
  flush = runtime.flushProviderRecording;
  const stdout = new NodeStream.PassThrough();
  const fakeChild = Object.assign(new NodeEvents.EventEmitter(), {
    stdin: new NodeStream.PassThrough(), stdout, stderr: new NodeStream.PassThrough(),
    killed: false, exitCode: null, kill: () => true,
  }) as StdioChild;
  const live: ProviderProcessPort = {
    spawnStdio: () => fakeChild,
    run: async () => ({ stdout: "test", stderr: "" }),
    open: () => { throw new Error("Unexpected interactive launch"); },
    attach: () => {}, terminateTree: async () => {},
  };
  const processes = runtime.providerRecordingProcesses(live);
  runtime.beginProviderRecording({ workspaceId: "workspace", provider: "claude", model: "haiku", content: "Synthetic approval" });
  runtime.providerThreadCreated("replay-thread");
  processes.spawnStdio({ command: "claude", args: [], provider: "claude", purpose: "session", threadId: "replay-thread", cwd: "/recorded" });
  const card = request();
  const { requestId, threadId, providerId: _providerId, ...body } = card;
  const nativePending = [{ requestId, threadId, body }];
  const delivered: unknown[] = [];
  const acknowledgment = Promise.withResolvers<ApprovalRespondResult>();
  const service = new ApprovalService({ resolveAll: () => [{ id: "claude", on: () => {},
    listPendingApprovals: () => nativePending,
    resolveApproval: (_id, response) => Effect.promise(() => { delivered.push(response); return acknowledgment.promise; }),
  }] });
  const respond = (choiceId: string) => routeAgentRpc("approval.respond", { requestId, choiceId },
    { approvalService: service } as Parameters<typeof routeAgentRpc>[2]);
  const saved = async () => {
    const finished = NodeEvents.once(fakeChild.stdout, "finish");
    stdout.end();
    await finished;
    fakeChild.emit("close", 0, null);
    await runtime.flushProviderRecording();
    const recordings = NodePath.join(directory!, ".dev", "replays", "recordings");
    const [filename] = await NodeFSPromises.readdir(recordings);
    return loadProviderRecording(NodePath.join(recordings, filename!));
  };
  return { processes, runtime, respond, saved, acknowledgment, delivered, nativePending };
}

describe("approval RPC recording", () => {
  it("records only a successful retry after an unavailable choice, retaining its input offset", async () => {
    const fixture = await recordingFixture();
    await vi.advanceTimersByTimeAsync(10);
    expect(await fixture.respond("unavailable")).toMatchObject({ status: "failed" });
    await vi.advanceTimersByTimeAsync(10);
    const retry = fixture.respond("allow");
    await vi.advanceTimersByTimeAsync(20);
    await fixture.processes.run({ command: "claude", args: ["--version"], timeout: 100 });
    fixture.nativePending.splice(0);
    fixture.acknowledgment.resolve({ status: "resolved" });
    expect(await retry).toEqual({ status: "resolved" });
    const recording = await fixture.saved();
    expect(recording.entries.filter((entry) => entry.kind === "action" && entry.action === "approval")).toEqual([
      { kind: "action", action: "approval", thread: "replay-thread", toolCallId: "tool", params: { requestId: "card", choiceId: "allow" }, t: 20_000, seq: 2 },
    ]);
    expect(recording.entries.map((entry) => [entry.seq, entry.t])).toEqual([[0, 0], [1, 0], [2, 20_000], [3, 40_000], [4, 40_000]]);
    expect(fixture.delivered).toEqual([{ choiceId: "allow" }]);
  });

  it("records a double-click once even when both callers share a successful resolution", async () => {
    const fixture = await recordingFixture();
    const first = fixture.respond("allow");
    const second = fixture.respond("deny");
    fixture.acknowledgment.resolve({ status: "resolved" });
    expect(await Promise.all([first, second])).toEqual([{ status: "resolved" }, { status: "resolved" }]);
    fixture.nativePending.splice(0);
    expect(await fixture.respond("deny")).toEqual({ status: "not_pending" });
    const recording = await fixture.saved();
    expect(recording.entries.filter((entry) => entry.kind === "action" && entry.action === "approval")).toEqual([
      { kind: "action", action: "approval", thread: "replay-thread", toolCallId: "tool", params: { requestId: "card", choiceId: "allow" }, t: 0, seq: 2 },
    ]);
    expect(fixture.delivered).toEqual([{ choiceId: "allow" }]);
  });

  it("leaves a rejected delivery unrecorded and allows a successful retry", async () => {
    const fixture = await recordingFixture();
    const rejected = fixture.runtime.recordProviderApproval({ requestId: "card", choiceId: "deny" }, () => [request()],
      async () => { throw new Error("Synthetic boundary failure"); });
    await expect(rejected).rejects.toThrow(/boundary failure/);
    fixture.acknowledgment.resolve({ status: "resolved" });
    expect(await fixture.respond("allow")).toEqual({ status: "resolved" });
    const recording = await fixture.saved();
    expect(recording.entries.filter((entry) => entry.kind === "action" && entry.action === "approval").map((entry) => entry.params)).toEqual([
      { requestId: "card", choiceId: "allow" },
    ]);
  });
});
