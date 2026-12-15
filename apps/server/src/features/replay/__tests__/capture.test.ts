import { Database } from "bun:sqlite";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { AgentEventSchema } from "@mcode/contracts/events/agent-event";
import { captureReplay } from "../capture.js";
import { obfuscateReplay } from "../obfuscate.js";
import { scanReplay } from "../scan.js";

const directories: string[] = [];
const recoveredToolRecordSchema = z.object({ narrative: z.object({ record: z.object({ kind: z.string(), subject: z.record(z.unknown()) }) }) });
const backgroundEventSchema = z.object({ kind: z.string(), label: z.string(), toolCallId: z.string(), taskId: z.string() });
const recoveredBackgroundRecordSchema = z.object({ narrative: z.object({ record: z.object({ id: z.string(), background: z.number(), background_kind: z.string(), background_label: z.string(), background_task_id: z.string() }) }) });
const hookEventSchema = z.object({ event: z.object({ hookName: z.string(), hookType: z.string().optional(), toolName: z.string().optional(), exitCode: z.number().optional(), durationMs: z.number().optional(), didBlock: z.boolean().optional(), persistedHookId: z.string().optional() }) });
const recoveredHookRecordSchema = z.object({ narrative: z.object({ record: z.object({ id: z.string(), hook_name: z.string(), phase: z.string(), duration_ms: z.number(), did_block: z.boolean() }) }) });
const subagentEventSchema = z.object({ event: z.object({ toolCallId: z.string(), parentToolCallId: z.string().optional(), toolInput: z.record(z.unknown()).optional(),
  subagentPresentation: z.object({ hasExplicitIdentity: z.boolean(), detail: z.object({ kind: z.string() }) }).optional() }) });
const runtimeEvidenceSchema = z.object({ provenance: z.string(), runtimeEvent: z.object({ extension: z.object({ providerId: z.string(), kind: z.string(), childThread: z.object({ path: z.array(z.string()) }) }) }) });
const collaborationEventSchema = z.object({ changes: z.tuple([
  z.object({ kind: z.literal("thread-bound"), childThread: z.object({ providerIdentities: z.array(z.record(z.unknown())) }), identity: z.record(z.unknown()) }),
  z.object({ kind: z.literal("thread-recorded"), thread: z.object({ id: z.string(), parentThreadId: z.string() }) }),
  z.object({ kind: z.literal("action-recorded"), sourceExecution: z.object({ turnId: z.string() }),
    action: z.object({ kind: z.string(), status: z.string(), deliveryUnknown: z.boolean(), source: z.object({ threadId: z.string() }), target: z.object({ threadId: z.string() }) }) }),
]) });
afterEach(() => {
  for (const directory of directories.splice(0)) NodeFS.rmSync(directory, { recursive: true, force: true });
});

function snapshot() {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "replay-capture-"));
  directories.push(directory);
  const path = NodePath.join(directory, "source.sqlite");
  const db = new Database(path);
  db.exec("CREATE TABLE threads (id TEXT, parent_thread_id TEXT, delegation_coordinator_thread_id TEXT, status TEXT); CREATE TABLE canonical_agent_events (thread_id TEXT, envelope_json TEXT)");
  db.exec("CREATE TABLE delegated_tasks (task_id TEXT, coordinator_thread_id TEXT, client_request_id TEXT, input_fingerprint TEXT, plan_json TEXT, created_at INTEGER, notice_delivered TEXT, notice_claim TEXT)");
  for (const row of [["root", null, "grandchild"], ["child", "root", null], ["delegated", null, "root"], ["grandchild", "child", "root"], ["unrelated", null, null]]) {
    db.query("INSERT INTO threads VALUES (?, ?, ?, 'interrupted')").run(...row);
  }
  for (const [index, threadId] of ["root", "child", "delegated", "grandchild"].entries()) {
    const envelope = {
      eventId: `event-${index}`, routing: { threadId, itemId: `item-${index}`, executionId: `00000000-0000-4000-8000-00000000000${index}` },
      sourceProviderId: "codex", sourceIdentities: [], acceptedSequence: 1, durableRevision: 1,
      serverTimestamps: { acceptedAt: "2025-01-01T00:00:00.000Z" },
      payload: { type: "item.content-appended", offset: 12, text: "# Private 😀\nmail@example.org C:/private/source TOKEN=secret", updatedAt: "2025-01-01T00:00:00.000Z" },
    };
    db.query("INSERT INTO canonical_agent_events VALUES (?, ?)").run(threadId, JSON.stringify(envelope));
  }
  db.close();
  return path;
}

describe("recorded replay capture", () => {
  it.each(["subagent", "command"])("sanitizes background %s events and recovery records without allowing adjacent fields", (kind) => {
    const capture = captureReplay(snapshot(), "root");
    capture.events[0]!.envelope.payload = {
      type: "publication.recorded", publicationId: "1", event: {
        type: "toolBackgrounded", threadId: "root", toolCallId: "call", kind, label: "Confidential background activity", taskId: "task",
      },
    };
    const recovery = capture.events[1]!.envelope;
    const record = { id: "call", message_id: "message", tool_name: "Bash", kind: "shell",
      background: 1, background_kind: kind, background_label: "Confidential background activity", background_task_id: "task" };
    recovery.payload = {
      type: "item.recorded", item: { id: "item", threadId: "root", turnId: "turn", kind: "tool-call", providerIdentities: [],
        createdAt: recovery.serverTimestamps.acceptedAt, updatedAt: recovery.serverTimestamps.acceptedAt,
        payload: { projection: "narrativeRecovery", narrative: { kind: "toolCall", record } } },
    };
    const output = obfuscateReplay(capture, "synthetic", "test-key");
    const publication = output.events[0]!.envelope.payload;
    const item = output.events[1]!.envelope.payload;
    if (publication.type !== "publication.recorded" || item.type !== "item.recorded") throw new Error("Unexpected synthetic event");
    const background = backgroundEventSchema.parse(publication.event);
    const recovered = recoveredBackgroundRecordSchema.parse(item.item.payload).narrative.record;
    expect(background.kind).toBe(kind);
    expect(background.label).toMatch(/^[A-Z][a-z]+ [a-z]+ [a-z]+$/);
    expect(background.label).not.toContain("Confidential");
    expect(recovered.background).toBe(1);
    expect(recovered.background_kind).toBe(kind);
    expect(recovered.background_label).toBe(background.label);
    expect(recovered.id).toBe(background.toolCallId);
    expect(recovered.background_task_id).toBe(background.taskId);
    expect(background.taskId).not.toBe("task");
    Object.assign(record, { unclassified: "do-not-echo" });
    expect(() => obfuscateReplay(capture, "synthetic", "test-key")).toThrow(/Unclassified replay field/);
  });

  it("sanitizes Claude hook events and recovery records, keeping their link and an adjacent unclassified field fatal", () => {
    const capture = captureReplay(snapshot(), "root");
    const hook = { hookName: "Confidential guard", threadId: "root" };
    const events = [
      { type: "hookStarted", ...hook, hookType: "permission", toolName: "Bash" },
      { type: "hookProgress", ...hook, output: "Confidential hook output" },
      { type: "hookCompleted", ...hook, exitCode: 0, durationMs: 12, didBlock: false, persistedMessageId: "message", persistedHookId: "hook" },
    ];
    for (const [index, event] of events.entries()) {
      capture.events[index]!.envelope.payload = { type: "publication.recorded", publicationId: String(index + 1), event };
    }
    const recovery = capture.events[3]!.envelope;
    const record = { id: "hook", message_id: "message", hook_name: "Confidential guard", tool_name: "Bash", phase: "permission",
      payload: "Confidential hook payload", duration_ms: 12, did_block: false, started_at: recovery.serverTimestamps.acceptedAt,
      ended_at: null, sort_order: 0 };
    recovery.payload = {
      type: "item.recorded", item: { id: "item", threadId: "root", turnId: "turn", kind: "system", providerIdentities: [],
        createdAt: recovery.serverTimestamps.acceptedAt, updatedAt: recovery.serverTimestamps.acceptedAt,
        payload: { projection: "narrativeRecovery", narrative: { kind: "hook", record } } },
    };

    const output = obfuscateReplay(capture, "synthetic", "test-key");
    const [started, progress, completed] = output.events.slice(0, 3).map((event) => hookEventSchema.parse(event.envelope.payload).event);
    const item = output.events[3]!.envelope.payload;
    if (item.type !== "item.recorded") throw new Error("Unexpected synthetic event");
    const recovered = recoveredHookRecordSchema.parse(item.item.payload).narrative.record;
    expect(started).toMatchObject({ hookType: "permission", toolName: "Bash" });
    expect(completed).toMatchObject({ exitCode: 0, durationMs: 12, didBlock: false });
    expect(recovered).toMatchObject({ phase: "permission", duration_ms: 12, did_block: false });
    expect(completed?.persistedHookId).toBe(recovered.id);
    expect(completed?.persistedHookId).not.toBe("hook");
    expect(progress?.hookName).toBe(recovered.hook_name);
    expect(JSON.stringify(output)).not.toContain("Confidential");
    Object.assign(events[1]!, { unclassified: "do-not-echo" });
    expect(() => obfuscateReplay(capture, "synthetic", "test-key")).toThrow(/Unclassified replay field/);
  });

  it("keeps a sub-agent call's links across its presentation, child-thread evidence and parent tool call", () => {
    const capture = captureReplay(snapshot(), "root");
    const toolInput = { description: "Confidential task", subagent_type: "confidential-type", prompt: "Confidential prompt", run_in_background: true };
    const subagentPresentation = { displayName: "Confidential agent", task: "Confidential task", hasExplicitIdentity: true, identityKey: "agent-key",
      detail: { kind: "canonical-child", threadId: "child" }, model: "model", reasoningEffort: "high" };
    const toolUse = { type: "toolUse", threadId: "root", toolCallId: "call", toolName: "Agent", toolInput, subagentPresentation };
    const result = { type: "toolResult", threadId: "root", toolCallId: "call", output: "Confidential result", isError: false, parentToolCallId: "parent" };
    capture.events[0]!.envelope.payload = { type: "publication.recorded", publicationId: "1", event: toolUse };
    capture.events[1]!.envelope.payload = { type: "publication.recorded", publicationId: "2", event: result };
    const evidence = capture.events[2]!.envelope;
    const extension = { providerId: "claude", kind: "child-thread", childThread: { role: "delegate", path: ["call"], prompt: "Confidential prompt", agentType: "confidential-type" } };
    evidence.payload = {
      type: "item.recorded", item: { id: "item", threadId: "root", turnId: "turn", kind: "system", providerIdentities: [],
        createdAt: evidence.serverTimestamps.acceptedAt, updatedAt: evidence.serverTimestamps.acceptedAt,
        payload: { projection: "providerRuntimeEvent", provenance: "generated", runtimeEvent: { event: toolUse, extension, parentEvidence: { kind: "absent" } } } },
    };

    const output = obfuscateReplay(capture, "synthetic", "test-key");
    const outputToolUse = subagentEventSchema.parse(output.events[0]!.envelope.payload).event;
    const outputResult = subagentEventSchema.parse(output.events[1]!.envelope.payload).event;
    const item = output.events[2]!.envelope.payload;
    if (item.type !== "item.recorded") throw new Error("Unexpected synthetic event");
    const runtime = runtimeEvidenceSchema.parse(item.item.payload);
    expect(outputToolUse.subagentPresentation?.detail.kind).toBe("canonical-child");
    expect(outputToolUse.subagentPresentation?.hasExplicitIdentity).toBe(true);
    expect(outputToolUse.toolInput?.run_in_background).toBe(true);
    expect(outputResult.toolCallId).toBe(outputToolUse.toolCallId);
    expect(outputResult.parentToolCallId).not.toBe("parent");
    expect(runtime.provenance).toBe("generated");
    expect(runtime.runtimeEvent.extension).toMatchObject({ providerId: "claude", kind: "child-thread" });
    expect(runtime.runtimeEvent.extension.childThread.path).toEqual([outputToolUse.toolCallId]);
    expect(JSON.stringify(output)).not.toContain("Confidential");
    Object.assign(toolInput, { unclassified: "do-not-echo" });
    expect(() => obfuscateReplay(capture, "synthetic", "test-key")).toThrow(/Unclassified replay field/);
  });

  it("sanitizes a parent's collaboration observation and links its child thread, action and turn", () => {
    const capture = captureReplay(snapshot(), "root");
    const at = capture.events[0]!.envelope.serverTimestamps.acceptedAt;
    const execution = { threadId: "root", turnId: "turn", executionId: "00000000-0000-4000-8000-000000000009" };
    const thread = { id: "child", workspaceId: "workspace", parentThreadId: "root", rootThreadId: "root", providerId: "codex",
      providerIdentities: [], activityState: "Active", conversationRevision: 0, rosterRevision: 0, createdAt: at, updatedAt: at };
    const action = { id: "action", kind: "delegate", source: { threadId: "root", turnId: "turn", itemId: "call" }, target: { threadId: "child" },
      status: "Acknowledged", deliveryUnknown: false, message: "Confidential delegated prompt", providerIdentities: [], createdAt: at, updatedAt: at };
    const identity = { providerId: "codex", scope: "thread", value: "native-child", provenance: "native" };
    capture.events[0]!.envelope.payload = { type: "collaboration.observed", changes: [
      { kind: "thread-bound", sourceExecution: execution, parentExecution: execution, parentThreadId: "root", childThread: { ...thread, providerIdentities: [identity] }, identity },
      { kind: "thread-recorded", sourceExecution: execution, parentExecution: execution, thread },
      { kind: "action-recorded", sourceExecution: execution, parentExecution: execution, action },
    ] };

    const output = obfuscateReplay(capture, "synthetic", "test-key");
    const [bound, recorded, acted] = collaborationEventSchema.parse(output.events[0]!.envelope.payload).changes;
    // The reducer refuses a binding whose child thread does not carry the bound identity.
    expect(bound.childThread.providerIdentities).toEqual([bound.identity]);
    expect(bound.identity).toMatchObject({ providerId: "codex", scope: "thread", provenance: "native" });
    expect(bound.identity.value).not.toBe("native-child");
    expect(acted.action.target.threadId).toBe(recorded.thread.id);
    expect(acted.action.source.threadId).toBe(recorded.thread.parentThreadId);
    expect(acted.action).toMatchObject({ kind: "delegate", status: "Acknowledged", deliveryUnknown: false });
    expect(acted.sourceExecution.turnId).not.toBe("turn");
    expect(JSON.stringify(output)).not.toContain("Confidential");
  });

  it.each([
    ["scan-haiku", "Parallel filesystem inspection"],
    ["hey-claude", "Child agent collaboration"],
  ])("selects a synthetic title for %s", (name, title) => {
    expect(obfuscateReplay(captureReplay(snapshot(), "root"), name, "test-key").title).toBe(title);
  });

  it("captures a delegated child with linked identities and ordered state changes", () => {
    const path = snapshot();
    const db = new Database(path);
    const plan = { workspaceId: "workspace", title: "Inspect repository", prompt: "Review source files", providerId: "codex", modelId: "gpt-5", reasoningLevel: "high", permissionMode: "full", coordinatorPermissionMode: "full", checkout: { kind: "direct", branch: "main" }, messageId: "00000000-0000-4000-8000-000000000001", creatorTurnId: "creator", creatorToolCallId: "call", creatorProviderId: "codex", userId: "user" };
    db.query("INSERT INTO delegated_tasks VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)").run("task", "root", "request", "fingerprint", JSON.stringify(plan), Date.parse("2025-01-01T00:00:00.000Z"));
    for (const [sequence, type, milliseconds] of [[1, "turn.started", 10], [2, "turn.interrupted", 20]] satisfies [number, string, number][]) {
      const at = new Date(Date.parse("2025-01-01T00:00:00.000Z") + milliseconds).toISOString();
      const payload = type === "turn.started" ? { type, startedAt: at } : { type, endedAt: at, reason: "Stopped", cause: "app_closed" };
      db.query("INSERT INTO canonical_agent_events VALUES (?, ?)").run("delegated", JSON.stringify({ eventId: `state-${sequence}`, routing: { threadId: "delegated", turnId: "task", executionId: "00000000-0000-4000-8000-000000000010" }, sourceProviderId: "codex", sourceIdentities: [], acceptedSequence: sequence, durableRevision: sequence, serverTimestamps: { acceptedAt: at }, payload }));
    }
    db.close();
    const captured = captureReplay(path, "root");
    const output = obfuscateReplay(captured, "synthetic", "test-key");
    expect(captured.delegatedTasks[0]?.stateChanges).toEqual([{ atMs: 0, state: "pending" }, { atMs: 10, state: "running" }, { atMs: 20, state: "interrupted" }]);
    expect(output.delegatedTasks).toHaveLength(1);
    const task = output.delegatedTasks[0]!;
    expect(task.coordinatorThreadId).toBe(output.rootThreadId);
    expect(task.childThreadId).toBe(output.threads[2]?.id);
    expect(task.taskId).toBe(output.events[4]?.envelope.routing.turnId);
    expect(task.createdAtMs).toBe(0);
    expect(task.endedAtMs).toBe(20);
    expect(task.title).not.toContain("Inspect");
  });
  it("preserves readable markdown structure and separates command arguments", () => {
    const capture = captureReplay(snapshot(), "root");
    const source = "# Confidential Overview\n> **Sensitive material**\n- [Private guide](https://private.invalid/manual)\n| Heading | Detail |\n```sh\ngit show C:/private/source.ts && mystery --private '/home/person/secret.json' | rg -n token\n```\n`node /home/person/script.js` 12345";
    const payload = capture.events[0]!.envelope.payload;
    if (payload.type !== "item.content-appended") throw new Error("Unexpected payload");
    payload.text = source;
    const result = obfuscateReplay(capture, "synthetic", "test-key");
    const output = result.events[0]!.envelope.payload;
    if (output.type !== "item.content-appended") throw new Error("Unexpected payload");
    expect(output.text.split("\n")).toHaveLength(source.split("\n").length);
    expect(output.text).toMatch(/^# [A-Z][a-z]+ [A-Z][a-z]+\n> \*\*[A-Z][a-z]+ [a-z]+\*\*\n- \[.*\]\(https:\/\/example.test\//);
    expect(output.text).toContain("```sh\ngit ");
    expect(output.text.split("\n")[5]?.split(/\s+/)).toHaveLength(11);
    expect(output.text).toMatch(/ && \w+ --[a-z]+ '[^']+' \| rg -n \w+/);
    expect(output.text).toContain("`node src/");
    expect(output.text).not.toMatch(/Confidential|Overview|Sensitive|material|Private|guide|Heading|Detail|mystery|private|person|secret|token|12345|\b[A-Za-z]:[\\/]|\/home\//);
    expect(output.text).not.toContain("&& mystery");
    expect(obfuscateReplay(capture, "synthetic", "test-key")).toEqual(result);
  });
  it("keeps path emphasis and path link labels separate from markdown delimiters", () => {
    const capture = captureReplay(snapshot(), "root");
    capture.events[0]!.envelope.payload = { type: "item.content-appended", offset: 0,
      text: "**C:/private/file.ts**\n[C:/private/file.ts](https://private.invalid/manual)", updatedAt: "2025-01-01T00:00:00.000Z" };
    const output = obfuscateReplay(capture, "synthetic", "test-key").events[0]!.envelope.payload;
    if (output.type !== "item.content-appended") throw new Error("Unexpected synthetic payload");
    expect(output.text).toMatch(/^\*\*src\/[A-Za-z]+\/[A-Za-z]+\.ts\*\*\n\[src\/[A-Za-z]+\/[A-Za-z]+\.ts\]\(https:\/\/example.test\/[a-z]+\)$/);
  });

  it("preserves quoted shell arguments and file descriptor redirects", () => {
    const capture = captureReplay(snapshot(), "root");
    capture.events[0]!.envelope.payload = { type: "item.content-appended", offset: 0,
      text: "```sh\ngit show \"C:/private folder/source.ts\" --output=\"C:/private folder/result.json\" 2>&1 > \"C:/private folder/result.json\" && rg -n 'private phrase' < '/home/private folder/source.md' | node script.js\n```",
      updatedAt: "2025-01-01T00:00:00.000Z" };
    const output = obfuscateReplay(capture, "synthetic", "test-key").events[0]!.envelope.payload;
    if (output.type !== "item.content-appended") throw new Error("Unexpected synthetic payload");
    expect(output.text).toMatch(/^```sh\ngit [a-z]+ "src\/[A-Za-z]+\/[A-Za-z]+\.ts" --[a-z]+="src\/[A-Za-z]+\/[A-Za-z]+\.json" 2>&1 > "src\/[A-Za-z]+\/[A-Za-z]+\.json" && rg -n '[a-z]+ [a-z]+' < 'src\/[A-Za-z]+\/[A-Za-z]+\.md' \| node src\/[A-Za-z]+\/[A-Za-z]+\.js\n```$/);
    expect(output.text).not.toMatch(/private|folder|source|result|phrase|script|[A-Za-z]:[\\/]|\/home\//);
  });

  it.each([
    ["**https://private.invalid/manual**", /^\*\*https:\/\/example.test\/[a-z]+\*\*$/],
    ["_https://private.invalid/manual_", /^_https:\/\/example.test\/[a-z]+_$/],
    ["_C:/private/file.ts_", /^_src\/[A-Za-z]+\/[A-Za-z]+\.ts_$/],
    ["_src/private/file.ts_", /^_src\/[A-Za-z]+\/[A-Za-z]+\.ts_$/],
  ])("preserves emphasis around a URL or path (%#)", (source, expected) => {
    const capture = captureReplay(snapshot(), "root");
    capture.events[0]!.envelope.payload = { type: "item.content-appended", offset: 0,
      text: source, updatedAt: "2025-01-01T00:00:00.000Z" };
    const output = obfuscateReplay(capture, "synthetic", "test-key").events[0]!.envelope.payload;
    if (output.type !== "item.content-appended") throw new Error("Unexpected synthetic payload");
    expect(output.text).toMatch(expected);
  });

  it("preserves each historical replacement before a shorter final version", () => {
    const capture = captureReplay(snapshot(), "root");
    const first = capture.events[0]!.envelope;
    const item = { id: "history", threadId: "root", turnId: "turn", kind: "message", providerIdentities: [],
      createdAt: first.serverTimestamps.acceptedAt, updatedAt: first.serverTimestamps.acceptedAt };
    first.payload = { type: "item.recorded", item: { ...item, kind: "message", payload: { projection: "assistantText", content: "Earlier version\nSecond line", isStreaming: true } } };
    capture.events[1]!.envelope.payload = { type: "item.recorded", item: { ...item, kind: "message", payload: { projection: "assistantText", content: "Final version", isStreaming: false } } };
    const output = obfuscateReplay(capture, "synthetic", "test-key");
    const contents = output.events.slice(0, 2).map(({ envelope }) => {
      if (envelope.payload.type !== "item.recorded") throw new Error("Unexpected synthetic payload");
      return String(envelope.payload.item.payload.content);
    });
    expect(contents.map((content) => content.split("\n").length)).toEqual([2, 1]);
  });

  it("captures interrupted and resumed delegated attempts through completion", () => {
    const path = snapshot();
    const db = new Database(path);
    const at = (milliseconds: number) => new Date(Date.parse("2025-01-01T00:00:00.000Z") + milliseconds).toISOString();
    const plan = { workspaceId: "workspace", title: "Inspect repository", prompt: "Review source files", providerId: "codex", modelId: "gpt-5", permissionMode: "full", coordinatorPermissionMode: "full", checkout: { kind: "direct", branch: "main" }, messageId: "00000000-0000-4000-8000-000000000001", creatorTurnId: "creator", creatorToolCallId: "call", creatorProviderId: "codex", userId: "user" };
    db.query("INSERT INTO delegated_tasks VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)").run("task", "root", "request", "fingerprint", JSON.stringify(plan), Date.parse(at(0)));
    const payloads = [
      { type: "turn.started", startedAt: at(10) },
      { type: "turn.interrupted", endedAt: at(20), reason: "Stopped", cause: "app_closed" },
      { type: "turn.created", turn: { id: "resume", threadId: "delegated", attemptOf: "task", status: "Pending", trigger: { kind: "user" }, permissionMode: "full", approvalReviewMode: "manual", approvalReviewReason: "test", startedAt: null, endedAt: null, createdAt: at(30), updatedAt: at(30), providerIdentities: [] } },
      { type: "turn.started", startedAt: at(30) },
      { type: "turn.completed", endedAt: at(50) },
    ];
    for (const [index, payload] of payloads.entries()) {
      const milliseconds = [10, 20, 30, 30, 50][index]!;
      db.query("INSERT INTO canonical_agent_events VALUES (?, ?)").run("delegated", JSON.stringify({
        eventId: `resume-${index}`, routing: { threadId: "delegated", turnId: index < 2 ? "task" : "resume", executionId: "00000000-0000-4000-8000-000000000010" },
        sourceProviderId: "codex", sourceIdentities: [], acceptedSequence: index + 1, durableRevision: index + 1, serverTimestamps: { acceptedAt: at(milliseconds) }, payload,
      }));
    }
    db.close();
    const task = captureReplay(path, "root").delegatedTasks[0]!;
    expect(task.stateChanges).toEqual([{ atMs: 0, state: "pending" }, { atMs: 10, state: "running" }, { atMs: 20, state: "interrupted" }, { atMs: 30, state: "running" }, { atMs: 50, state: "completed" }]);
    expect(task.endedAtMs).toBe(50);
  });
  it("rejects a nonexistent source without creating a database", () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "replay-capture-"));
    directories.push(directory);
    const path = NodePath.join(directory, "missing.sqlite");

    expect(() => captureReplay(path, "root")).toThrow();
    expect(NodeFS.existsSync(path)).toBe(false);
  });

  it("captures both descendant relations once despite cycles, with stable tied order and a read-only source", () => {
    const path = snapshot();
    const before = Bun.file(path).size;
    const capture = captureReplay(path, "root");
    expect(capture.threads.map((thread) => thread.id)).toEqual(["root", "child", "delegated", "grandchild"]);
    expect(capture.threads.map((thread) => thread.savedStatus)).toEqual(["interrupted", "interrupted", "interrupted", "interrupted"]);
    expect(capture.events.map((event) => [event.atMs, event.order, event.envelope.routing.threadId])).toEqual([
      [0, 0, "root"], [0, 1, "child"], [0, 2, "delegated"], [0, 3, "grandchild"],
    ]);
    expect(Bun.file(path).size).toBe(before);
    expect(captureReplay(path, "root")).toEqual(capture);
  });

  it("obfuscates deterministically while retaining linked identities, UTF-16 lengths, markdown and offsets", () => {
    const capture = captureReplay(snapshot(), "root");
    const first = obfuscateReplay(capture, "synthetic", "test-key");
    expect(JSON.stringify(obfuscateReplay(capture, "synthetic", "test-key"))).toBe(JSON.stringify(first));
    expect(first.threads[1]?.parentThreadId).toBe(first.rootThreadId);
    expect(first.events[0]?.envelope.routing.threadId).toBe(first.rootThreadId);
    expect(first.events[0]?.envelope.serverTimestamps.acceptedAt).toBe("2000-01-01T00:00:00.000Z");
    const payload = first.events[0]!.envelope.payload;
    expect(payload.type).toBe("item.content-appended");
    if (payload.type !== "item.content-appended") throw new Error("Unexpected synthetic payload");
    expect(payload.offset).toBe(12);
    expect(payload.text.startsWith("# ")).toBe(true);
    expect(payload.text.split("\n")).toHaveLength(2);
    expect(JSON.stringify(first)).not.toMatch(/Private|example|private|TOKEN|secret/);
    expect(() => scanReplay(first)).not.toThrow();
  });

  it("rejects unknown opaque payload fields and kinds without echoing private values", () => {
    const capture = captureReplay(snapshot(), "root");
    const envelope = capture.events[0]!.envelope;
    envelope.payload = { type: "publication.recorded", publicationId: "1", event: { type: "toolUse", threadId: "root", toolCallId: "call", toolName: "shell", toolInput: { surprise: "do-not-echo" } } };
    expect(() => obfuscateReplay(capture, "synthetic", "test-key")).toThrow(/toolInput/);
    try { obfuscateReplay(capture, "synthetic", "test-key"); } catch (error) { expect(String(error)).not.toContain("do-not-echo"); }
    envelope.payload.event.type = "private-unknown-kind";
    expect(() => obfuscateReplay(capture, "synthetic", "test-key")).toThrow(/event.type/);
  });

  it("preserves assistant text identity contracts and links across publications and routing", () => {
    const capture = captureReplay(snapshot(), "root");
    const textItemId = `assistant-text:${"a".repeat(64)}`;
    capture.events[0]!.envelope.routing.itemId = textItemId;
    capture.events[0]!.envelope.payload = {
      type: "publication.recorded", publicationId: "1", event: {
        type: "assistantMessageBoundary", threadId: "root", textItemId, isFinalResponse: true,
      },
    };
    capture.events[1]!.envelope.payload = {
      type: "publication.recorded", publicationId: "2", event: {
        type: "assistantMessageBoundary", threadId: "root", textItemId, isFinalResponse: false,
      },
    };
    const output = obfuscateReplay(capture, "synthetic", "test-key");
    const publications = output.events.flatMap(({ envelope }) => envelope.payload.type === "publication.recorded"
      ? [AgentEventSchema().parse(envelope.payload.event)] : []);
    expect(publications.map((event) => event.type)).toEqual(["assistantMessageBoundary", "assistantMessageBoundary"]);
    const boundary = publications[0];
    const earlierBoundary = publications[1];
    if (boundary?.type !== "assistantMessageBoundary" || earlierBoundary?.type !== "assistantMessageBoundary") {
      throw new Error("Unexpected synthetic publication");
    }
    expect(boundary.textItemId).toMatch(/^assistant-text:[a-f0-9]{64}$/);
    expect(boundary.textItemId).not.toBe(textItemId);
    expect(earlierBoundary.textItemId).toBe(boundary.textItemId);
    expect(output.events[0]?.envelope.routing.itemId).toBe(boundary.textItemId);
  });

  it("reports only the canonical field path when schema validation rejects an unknown field", () => {
    const capture = captureReplay(snapshot(), "root");
    const malformed = { ...capture, events: capture.events.map((event) => ({ ...event,
      envelope: { ...event.envelope, payload: { ...event.envelope.payload, unclassified: "do-not-echo" } },
    })) };
    expect(() => obfuscateReplay(malformed, "synthetic", "test-key")).toThrow(/envelope.payload/);
    try { obfuscateReplay(malformed, "synthetic", "test-key"); } catch (error) { expect(String(error)).not.toContain("do-not-echo"); }
  });

  it.each(["constructor", "toString", "hasOwnProperty"])("rejects an inherited publication kind (%s)", (kind) => {
    const capture = captureReplay(snapshot(), "root");
    capture.events[0]!.envelope.payload = {
      type: "publication.recorded", publicationId: "1", event: { type: kind, threadId: "root" },
    };

    expect(() => obfuscateReplay(capture, "synthetic", "test-key"))
      .toThrow(/^Unclassified replay field: envelope\.payload\.event\.type$/);
  });

  it.each(["constructor", "toString", "hasOwnProperty"])("rejects an inherited payload projection (%s)", (projection) => {
    const capture = captureReplay(snapshot(), "root");
    const envelope = capture.events[0]!.envelope;
    envelope.payload = {
      type: "item.recorded", item: { id: "item", threadId: "root", turnId: "turn", kind: "message", providerIdentities: [],
        createdAt: envelope.serverTimestamps.acceptedAt, updatedAt: envelope.serverTimestamps.acceptedAt, payload: { projection } },
    };

    expect(() => obfuscateReplay(capture, "synthetic", "test-key"))
      .toThrow(/^Unclassified replay field: envelope\.payload\.item\.payload\.projection$/);
  });

  it.each(["constructor", "toString", "hasOwnProperty"])("rejects an inherited field policy without echoing its value (%s)", (field) => {
    const capture = captureReplay(snapshot(), "root");
    capture.events[0]!.envelope.payload = {
      type: "publication.recorded", publicationId: "1", event: { type: "turnStarted", threadId: "root", [field]: "do-not-echo" },
    };

    expect(() => obfuscateReplay(capture, "synthetic", "test-key"))
      .toThrow(/^Unclassified replay field: envelope\.payload\.event\.<unknown-field>$/);
  });

  it("keeps a split surrogate append coherent with a later complete item replacement", () => {
    const capture = captureReplay(snapshot(), "root");
    const first = capture.events[0]!.envelope;
    const item = { id: first.routing.itemId!, threadId: first.routing.threadId, turnId: "turn", kind: "message", providerIdentities: [],
      createdAt: first.serverTimestamps.acceptedAt, updatedAt: first.serverTimestamps.acceptedAt,
      payload: { projection: "assistantText", content: "Hi \ud83d", isStreaming: true } };
    first.payload = { type: "item.recorded", item: { ...item, kind: "message" } };
    const second = capture.events[1]!.envelope;
    second.payload = { type: "item.content-appended", offset: 4, text: "\ude00 there", updatedAt: first.serverTimestamps.acceptedAt };
    second.routing.itemId = item.id;
    capture.events[2]!.envelope.payload = { type: "item.recorded", item: { ...item, kind: "message", payload: { ...item.payload, content: "Hi 😀 there" } } };
    const output = obfuscateReplay(capture, "synthetic", "test-key");
    const base = output.events[0]!.envelope.payload;
    const append = output.events[1]!.envelope.payload;
    const final = output.events[2]!.envelope.payload;
    if (base.type !== "item.recorded" || append.type !== "item.content-appended" || final.type !== "item.recorded") throw new Error("Unexpected synthetic event");
    expect(base.item.payload.content).toMatch(/^[A-Z][a-z] o$/);
    expect(append.offset).toBe(4);
    expect(append.text).toMatch(/^o [a-z]{5}$/);
    expect(final.item.payload.content).toBe(String(base.item.payload.content) + append.text);
    expect(output.events[1]!.envelope.routing.itemId).toBe(base.item.id);
  });

  it("keeps a classified tool call's kind and replaces every private subject value", () => {
    const capture = captureReplay(snapshot(), "root");
    const subject = { paths: ["C:/private/source.ts"], pattern: "private-pattern", command: "git show private-token", url: "https://private.example/page", description: "private task" };
    capture.events[0]!.envelope.payload = { type: "publication.recorded", publicationId: "1", event: { type: "toolUse", threadId: "root", toolCallId: "call", toolName: "Read", toolInput: {}, kind: "read", subject } };
    const recovery = capture.events[1]!.envelope;
    recovery.payload = {
      type: "item.recorded", item: { id: "item", threadId: "root", turnId: "turn", kind: "tool-call", providerIdentities: [],
        createdAt: recovery.serverTimestamps.acceptedAt, updatedAt: recovery.serverTimestamps.acceptedAt,
        payload: { projection: "narrativeRecovery", narrative: { kind: "toolCall", record: { id: "call", message_id: "message", tool_name: "Bash", kind: "shell", subject } } } },
    };

    const output = obfuscateReplay(capture, "synthetic", "test-key");
    const event = output.events[0]!.envelope.payload;
    const item = output.events[1]!.envelope.payload;
    if (event.type !== "publication.recorded" || event.event.type !== "toolUse" || item.type !== "item.recorded") throw new Error("Unexpected synthetic event");
    const record = recoveredToolRecordSchema.parse(item.item.payload).narrative.record;
    expect(event.event.kind).toBe("read");
    expect(record.kind).toBe("shell");
    for (const obfuscated of [event.event.subject, record.subject]) expect(Object.keys(obfuscated ?? {}).sort()).toEqual(Object.keys(subject).sort());
    expect(JSON.stringify(output)).not.toMatch(/private/);
  });

  it("retains safe executable names while replacing every command argument with keyed words", () => {
    const capture = captureReplay(snapshot(), "root");
    capture.events[0]!.envelope.payload = { type: "publication.recorded", publicationId: "1", event: { type: "toolUse", threadId: "root", toolCallId: "call", toolName: "command_execution", toolInput: { command: "git show private-token" } } };
    const output = obfuscateReplay(capture, "synthetic", "test-key");
    expect(JSON.stringify(output)).toMatch(/git [a-z]{4} [a-z]{7}-[a-z]{5}/);
    expect(JSON.stringify(output)).not.toContain("private-token");
    const differentKey = obfuscateReplay(capture, "synthetic", "different-key");
    const command = JSON.stringify(output).match(/git [a-z]{4} [a-z]{7}-[a-z]{5}/)?.[0];
    const differentCommand = JSON.stringify(differentKey).match(/git [a-z]{4} [a-z]{7}-[a-z]{5}/)?.[0];
    expect(differentCommand).toMatch(/^git [a-z]{4} [a-z]{7}-[a-z]{5}$/);
    expect(differentCommand).not.toBe(command);
  });

  it.each(["sk-proj-abcdefghijklmnopqrstuvwxyz", "person@example.org", "C:/Users/private", "/home/private/file", "TOKEN=private", "https://private.example"]) ("rejects unsafe output without echoing its contents (%#)", (content) => {
    expect(() => scanReplay({ content })).toThrow("Unsafe replay output");
    try { scanReplay({ content }); } catch (error) { expect(String(error)).not.toContain(content); }
  });
});
