import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { z } from "zod";
import { ReplayFixtureV1Schema, type ReplayFixtureV1 } from "@mcode/contracts/models/replay";
import { ToolKindSchema } from "@mcode/contracts/models/tool-kind";
import { BackgroundCallKindSchema } from "@mcode/contracts/models/tool-call-record";
import { scanReplay } from "./scan.js";
import { readableFiller } from "./readable-filler.js";

type Policy = Record<string, string>;
const policies: Record<string, Policy> = {
  delegatedTask: { taskId: "id", coordinatorThreadId: "id", childThreadId: "id", clientRequestId: "id", title: "text", prompt: "text", providerId: "taskProvider", modelId: "taskModel", reasoningLevel: "reasoning", creatorTurnId: "id", sourceToolCallId: "id", sourceMessageId: "id", createdAtMs: "number", endedAtMs: "number", stateChanges: "array:taskChange" },
  taskChange: { atMs: "number", state: "literal" },
  envelope: { eventId: "id", routing: "routing", sourceProviderId: "provider", sourceIdentities: "drop", sourceSequence: "number", acceptedSequence: "number", durableRevision: "number", rosterRevision: "number", progressPosition: "progress", providerTimestamp: "time", serverTimestamps: "timestamps", payload: "canonical" },
  routing: { threadId: "id", turnId: "id", executionId: "id", itemId: "id", collaborationActionId: "id" },
  progress: { epoch: "id", sequence: "number" },
  timestamps: { acceptedAt: "time", persistedAt: "time" },
  thread: { id: "id", workspaceId: "id", parentThreadId: "id", rootThreadId: "id", owningParentThreadId: "id", providerId: "provider", providerIdentities: "drop", activityState: "literal", conversationRevision: "number", rosterRevision: "number", createdAt: "time", updatedAt: "time" },
  turn: { id: "id", threadId: "id", executionId: "id", status: "literal", trigger: "trigger", attemptOf: "id", permissionMode: "literal", approvalReviewMode: "literal", approvalReviewReason: "text", providerIdentities: "drop", startedAt: "time", providerStartedAt: "time", endedAt: "time", ending: "ending", createdAt: "time", updatedAt: "time" },
  trigger: { kind: "literal", providerId: "provider", providerIdentities: "drop", sourceThreadId: "id", sourceTurnId: "id", sourceItemId: "id" },
  ending: { outcome: "literal", stop: "stop", cause: "literal", usageLimit: "usageLimit", failure: "failure" },
  stop: { by: "literal", reason: "literal" },
  usageLimit: { resetsAt: "time", limitType: "text" },
  failure: { kind: "literal", provider: "provider", message: "text", status: "number", code: "text", resetsAt: "time", limitType: "text", retries: "retries" },
  retries: { made: "number", max: "number" },
  item: { id: "id", threadId: "id", turnId: "id", parentItemId: "id", kind: "literal", providerIdentities: "drop", payload: "itemPayload", createdAt: "time", updatedAt: "time" },
  itemPayload: { content: "text", isStreaming: "boolean", projection: "literal", message: "message", narrative: "narrative", runtimeEvent: "runtimeEvent" },
  runtimeEvent: { deliveryAttempt: "number", event: "event" },
  message: { id: "id", thread_id: "id", role: "literal", sequence: "number", content: "text", timestamp: "time", model: "provider", provider: "provider", tokens_used: "zero", cost_usd: "zero", is_internal: "boolean", tool_call_count: "number", outcome: "literal", outcomeExecutionId: "id", reply_to_message_id: "id", quoted_text: "text", systemNotice: "notice", tool_calls: "empty", attachments: "empty", files_changed: "empty", mentions: "empty", previewAnnotations: "empty", selectedTextComments: "empty", pullRequestWake: "empty" },
  narrative: { kind: "literal", record: "record" },
  record: { id: "id", message_id: "id", kind: "literal", text: "text", is_final_response: "boolean", sort_order: "number", started_at: "time", ended_at: "time", completed_at: "time", tool_name: "tool", subject: "subject", display_name: "text", input_summary: "command", output_summary: "text", exit_code: "number", status: "literal", output_artifact_path: "path", output_total_bytes: "number", output_truncated: "boolean", parent_tool_call_id: "id", background_task_id: "id", model: "provider", provider_agent_key: "id", reasoning_effort: "text", subagent_agent_id: "id", subagent_identity_key: "id", subagent_prompt: "text", subagent_provider_name: "provider", subagent_type: "text", subagent_duration_ms: "number" },
  notice: { kind: "literal", presentation: "literal", scope: "literal", sessionId: "id", noticeKey: "id", delegatedTasks: "array:task" },
  task: { taskId: "id", threadId: "id", title: "text", providerId: "provider", status: "literal" },
  status: { state: "literal", modelId: "provider" },
  toolInput: { command: "command", clientRequestId: "id", isolation: "literal", modelId: "provider", options: "options", permissionMode: "literal", providerId: "provider", title: "text", taskId: "id", taskIds: "array:id", threadIds: "array:id", waiting: "boolean" },
  options: { reasoningEffort: "text" },
  subject: { paths: "array:path", pattern: "text", command: "command", url: "text", description: "text" },
};

const canonicalFields: Record<string, Policy> = {
  "execution.checkpoint": { operationKind: "literal" },
  "thread.recorded": { thread: "thread" },
  "child-thread.recorded": { parentThreadId: "id", childThread: "thread" },
  "turn.created": { turn: "turn" },
  "turn.started": { startedAt: "time" },
  "turn.provider-started": { at: "time" },
  "turn.completed": { endedAt: "time" },
  "turn.cancelled": { endedAt: "time", reason: "text", stop: "stop" },
  "turn.interrupted": { endedAt: "time", reason: "text", cause: "literal", usageLimit: "usageLimit" },
  "turn.errored": { endedAt: "time", error: "text", failure: "failure" },
  "turn.response-bound": { messageId: "id", outcome: "literal", endedAt: "time" },
  "item.recorded": { item: "item" },
  "item.content-appended": { offset: "number", text: "text", updatedAt: "time" },
  "publication.recorded": { publicationId: "publication", event: "event" },
};
const eventFields: Record<string, Policy> = {
  toolBackgrounded: { toolCallId: "id", kind: "literal", label: "text", taskId: "id" },
  toolUse: { toolCallId: "id", toolName: "tool", kind: "literal", subject: "subject", toolInput: "toolInput", backgroundTaskId: "id", occurredAt: "time" },
  toolResult: { toolCallId: "id", output: "text", isError: "boolean", exitCode: "number", occurredAt: "time", outputArtifactPath: "path", outputTotalBytes: "number", outputTruncated: "boolean" },
  message: { content: "text", tokens: "zero", messageId: "id", provider: "provider" },
  turnComplete: { reason: "text", costUsd: "zero", tokensIn: "zero", tokensOut: "zero", contextWindow: "zero", totalProcessedTokens: "zero", cacheReadTokens: "zero", providerId: "provider" },
  contextEstimate: { tokensIn: "zero", tokensOut: "zero", contextWindow: "zero", totalProcessedTokens: "zero", cacheReadTokens: "zero" },
  system: { message: "text", messageId: "id", subtype: "text", systemNotice: "notice" },
  mcpServerStartupStatus: { name: "text", providerId: "provider", serverThreadId: "id", status: "literal", error: "text" },
  fastModeStatus: { status: "status" },
  ended: { outcome: "literal" },
  turnStarted: {},
  assistantMessageBoundary: { content: "text", textItemId: "id", isFinalResponse: "boolean" },
};
const literals = new Set("Starting Active Idle Closed Unavailable Pending Running Completed Cancelled Interrupted Errored user provider child supervised full manual automatic app_closed provider_exited saving_stopped usage_limit unknown retryable auth fatal mcode approval_unanswerable thread_control thread_deleted message reasoning tool-call tool-result system summary error completed cancelled interrupted errored assistant pending running succeeded failed success failed_check denied needs_input setup_blocked diagnostic warning security configuration deprecation model-rerouted authentication-recovered provider-turn turn-reverted turn-revert-undone turn-revert-interrupted delegated-task timeline toast turn session begin append-events narrative-delta live-event checkpoint stop-requested effect-result provider-outcome worker-lost finish-live-event post-terminal-event plan-answer canonical compatibility runtime-event text tool_call tool-call-record thinking shared worktree ready starting stopped disabled enabled unavailable".split(" "));
const safeTools = new Set(["shell", "exec_command", "functions.exec_command", "functions.delegate_task", "functions.task_status", "functions.wait", "functions.send_message", "functions.close_agent", "functions.spawn_agent", "functions.wait_agent", "functions.task_wait", "functions.tasks", "functions.list_agents", "functions.t3_thread_read", "functions.t3_thread_wait", "functions.task_cancel", "functions.update_plan", "functions.apply_patch", "functions.request_user_input", "delegate_task", "task_status", "task_wait", "wait", "Agent", "Bash", "Read", "Grep", "Glob", "task", "update_plan"]);
for (const kind of ["providerRuntimeEvent", "narrativeRecovery", "assistantText", "narrationSegment", "toolCall", "on", "off", "cooldown", ...ToolKindSchema.options, ...BackgroundCallKindSchema().options]) literals.add(kind);
for (const tool of ["mcp:mcode/thread_target_list", "mcp:mcode/delegate_task", "command_execution", "mcp:mcode/task_status", "mcp:mcode/background_wait", "mcp:mcode/thread_wait", "mcp:mcode/task_cancel"]) safeTools.add(tool);
policies.record!.is_final_response = "flag";
policies.record!.output_truncated = "flag";
policies.record!.background = "flag";
policies.record!.background_kind = "literal";
policies.record!.background_label = "text";

const fixtureTitles: Record<string, string> = {
  "codex-luna-repo-scan": "Parallel repository inspection",
  "scan-haiku": "Parallel filesystem inspection",
  "hey-claude": "Background task continuation",
};
const recordSchema = z.record(z.unknown());
const projectionFields: Record<string, Policy> = {
  message: { projection: "literal", message: "message" },
  assistantText: { projection: "literal", content: "text", isStreaming: "boolean" },
  providerRuntimeEvent: { projection: "literal", runtimeEvent: "runtimeEvent" },
  narrativeRecovery: { projection: "literal", narrative: "narrative" },
};

function fail(path: string): never {
  throw new Error(`Unclassified replay field: ${path}`);
}

function discriminatedFields(record: Record<string, unknown>, policy: string, path: string): Policy {
  const type = record.type;
  if (typeof type !== "string") fail(`${path}.type`);
  const fieldPolicies = policy === "canonical" ? canonicalFields : eventFields;
  const fields = fieldPolicies[type];
  if (!Object.hasOwn(fieldPolicies, type) || !fields) fail(`${path}.type`);
  return { ...fields, type: "discriminant", ...(policy === "event" ? { threadId: "id", turnExecutionId: "id" } : {}) };
}

function fieldsFor(record: Record<string, unknown>, policy: string, path: string): Policy {
  if (policy === "canonical" || policy === "event") return discriminatedFields(record, policy, path);
  if (policy === "itemPayload") {
    if (typeof record.projection !== "string") fail(`${path}.projection`);
    const fields = projectionFields[record.projection];
    if (!Object.hasOwn(projectionFields, record.projection) || !fields) fail(`${path}.projection`);
    return fields;
  }
  const fields = policies[policy];
  if (!Object.hasOwn(policies, policy) || !fields) fail(path);
  return fields;
}

function validateNarrative(record: Record<string, unknown>, policy: string, path: string): void {
  if (policy === "narrative" && record.kind !== "narrationSegment" && record.kind !== "toolCall") fail(`${path}.kind`);
}

function textSources(fixture: ReplayFixtureV1): Map<ReplayFixtureV1["events"][number]["envelope"], string> {
  type Envelope = ReplayFixtureV1["events"][number]["envelope"];
  const sources = new Map<Envelope, string>();
  const versions = new Map<string, { text: string; envelopes: Envelope[] }>();
  for (const { envelope } of fixture.events) {
    const payload = envelope.payload;
    if (payload.type === "item.recorded" && typeof payload.item.payload.content === "string") {
      const version = { text: payload.item.payload.content, envelopes: [envelope] };
      versions.set(payload.item.id, version);
      sources.set(envelope, version.text);
    } else if (payload.type === "item.content-appended" && envelope.routing.itemId) {
      const version = versions.get(envelope.routing.itemId) ?? { text: " ".repeat(payload.offset), envelopes: [] };
      version.text = version.text.slice(0, payload.offset) + payload.text;
      version.envelopes.push(envelope);
      versions.set(envelope.routing.itemId, version);
      // Appends share a word mapping, but a replacement starts an independent historical version.
      for (const previous of version.envelopes) sources.set(previous, version.text);
    }
  }
  return sources;
}

/** Sanitizes allowlisted record shapes, retaining timeline structure and UTF-16 append positions. */
export function obfuscateReplay(input: unknown, name: string, key: string): ReplayFixtureV1 {
  const parsed = ReplayFixtureV1Schema().safeParse(input);
  if (!parsed.success) {
    const [issue] = parsed.error.issues;
    fail(issue ? issue.path.join(".") : "fixture");
  }
  if (!/^[a-z0-9-]+$/.test(name) || !key) throw new Error("Invalid obfuscation parameters");
  const fixture = parsed.data;
  const earliest = fixture.events[0] ? Date.parse(fixture.events[0].envelope.serverTimestamps.acceptedAt) : 0;
  const privateStrings: string[] = [];
  const digest = (domain: string, value: string) => NodeCrypto.createHmac("sha256", key).update(`${domain}\0${value}`).digest("hex");
  const sourceWords = new Set((JSON.stringify(fixture).match(/[\p{L}]{4,}/gu) ?? []).map((word) => word.toLowerCase()));
  const filler = readableFiller(digest, sourceWords);
  const sources = textSources(fixture);
  function transformEnvelope(envelope: ReplayFixtureV1["events"][number]["envelope"]): unknown {
    const payload = envelope.payload;
    const source = sources.get(envelope);
    if (source === undefined) return transform(envelope, "envelope", "envelope");
    const offsets: number[] = [];
    const rendered = filler.text(source, offsets);
    const transformed = recordSchema.parse(transform(envelope, "envelope", "envelope"));
    const outputPayload = recordSchema.parse(transformed.payload);
    if (payload.type === "item.content-appended") {
      outputPayload.offset = offsets[payload.offset] ?? payload.offset;
      outputPayload.text = rendered.slice(offsets[payload.offset], offsets[payload.offset + payload.text.length]);
    } else if (payload.type === "item.recorded" && typeof payload.item.payload.content === "string") {
      const item = recordSchema.parse(outputPayload.item);
      const itemPayload = recordSchema.parse(item.payload);
      itemPayload.content = rendered.slice(0, offsets[payload.item.payload.content.length]);
      item.payload = itemPayload;
      outputPayload.item = item;
    }
    transformed.payload = outputPayload;
    return transformed;
  }
  const identity = (value: string): string => {
    if (value.startsWith("toolCall:")) return `toolCall:${identity(value.slice("toolCall:".length))}`;
    const hash = digest("identity", value);
    if (/^assistant-text:[a-f0-9]{64}$/.test(value)) return `assistant-text:${hash}`;
    return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
  };
  const primitiveHandlers: Record<string, (value: unknown, path: string) => unknown> = {
    drop: () => [],
    zero: () => 0,
    flag: (value, path) => {
      if (typeof value !== "boolean" && value !== 0 && value !== 1) fail(path);
      return value;
    },
    empty: (value, path) => {
      if (!Array.isArray(value) || value.length !== 0) fail(path);
      return [];
    },
    number: (value, path) => {
      if (typeof value !== "number" || !Number.isFinite(value)) fail(path);
      return value;
    },
    boolean: (value, path) => {
      if (typeof value !== "boolean") fail(path);
      return value;
    },
  };
  const stringHandlers: Record<string, (value: string, path: string) => string> = {
    id: identity,
    publication: (value) => value,
    discriminant: (value) => value,
    time: (value, path) => {
      const time = Date.parse(value);
      if (!Number.isFinite(time)) fail(path);
      return new Date(Date.UTC(2000, 0, 1) + time - earliest).toISOString();
    },
    provider: () => "replay",
    taskProvider: (value, path) => {
      if (!["codex", "claude", "gemini", "copilot", "cursor", "opencode", "devin"].includes(value)) fail(path);
      return value;
    },
    taskModel: (value) => ["gpt-5", "gpt-5.1", "gpt-5.2", "gpt-5.3-codex", "gpt-6.1-sol", "gpt-6.2-sol", "gpt-6.2-astra", "claude-opus-4-6", "claude-sonnet-4-6"].includes(value) ? value : "gpt-5",
    reasoning: (value, path) => {
      if (!["none", "minimal", "low", "medium", "high", "max", "xhigh"].includes(value)) fail(path);
      return value;
    },
    literal: (value, path) => {
      if (!literals.has(value)) fail(path);
      return value;
    },
    tool: (value, path) => {
      if (!safeTools.has(value)) fail(path);
      return value;
    },
    path: (value) => {
      privateStrings.push(value);
      return filler.path(value);
    },
    command: (value) => {
      privateStrings.push(value);
      return filler.command(value);
    },
    text: (value) => {
      privateStrings.push(value);
      return filler.text(value);
    },
  };
  function transform(value: unknown, policy: string, path: string): unknown {
    if (value === null) return null;
    const primitiveHandler = primitiveHandlers[policy];
    if (primitiveHandler) return primitiveHandler(value, path);
    const stringHandler = stringHandlers[policy];
    if (stringHandler) {
      if (typeof value !== "string") fail(path);
      return stringHandler(value, path);
    }
    if (policy.startsWith("array:")) {
      if (!Array.isArray(value)) fail(path);
      return value.map((entry) => transform(entry, policy.slice(6), `${path}[]`));
    }
    return transformRecord(value, policy, path);
  }
  function transformRecord(value: unknown, policy: string, path: string): unknown {
    const record = recordSchema.safeParse(value);
    if (!record.success) fail(path);
    validateNarrative(record.data, policy, path);
    let fields = fieldsFor(record.data, policy, path);
    if (policy === "record" && record.data.tool_name !== "command_execution") fields = { ...fields, input_summary: "text" };
    const result: Record<string, unknown> = {};
    for (const [field, entry] of Object.entries(record.data)) {
      const action = fields[field];
      if (!Object.hasOwn(fields, field) || !action) fail(`${path}.<unknown-field>`);
      result[field] = transform(entry, action, `${path}.${field}`);
    }
    return result;
  }
  const result = ReplayFixtureV1Schema().safeParse({
    version: 1, id: name, title: fixtureTitles[name] ?? "Recorded replay", rootThreadId: identity(fixture.rootThreadId), durationMs: fixture.durationMs,
    threads: fixture.threads.map((thread) => ({ id: identity(thread.id), savedStatus: thread.savedStatus, parentThreadId: thread.parentThreadId === null ? null : identity(thread.parentThreadId), delegationCoordinatorThreadId: thread.delegationCoordinatorThreadId === null ? null : identity(thread.delegationCoordinatorThreadId) })),
    events: fixture.events.map((event) => ({ atMs: event.atMs, order: event.order, envelope: transformEnvelope(event.envelope) })),
    delegatedTasks: fixture.delegatedTasks.map((task) => transform(task, "delegatedTask", "delegatedTask")),
  });
  if (!result.success) throw new Error("Invalid sanitized replay structure");
  scanReplay(result.data, privateStrings);
  return result.data;
}

if (import.meta.main) {
  try {
    const [rawPath, name] = process.argv.slice(2);
    if (!rawPath || !name) throw new Error("Missing obfuscation arguments");
    const rawDirectory = NodePath.resolve(".dev/replay-raw");
    NodeFS.mkdirSync(rawDirectory, { recursive: true });
    const keyPath = NodePath.resolve(rawDirectory, ".obfuscation-key");
    if (!NodeFS.existsSync(keyPath)) NodeFS.writeFileSync(keyPath, NodeCrypto.randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" });
    const fixture = obfuscateReplay(JSON.parse(NodeFS.readFileSync(rawPath, "utf8")), name, NodeFS.readFileSync(keyPath, "utf8"));
    const directory = NodePath.resolve("fixtures/replays");
    NodeFS.mkdirSync(directory, { recursive: true });
    NodeFS.writeFileSync(NodePath.resolve(directory, `${name}.json`), `${JSON.stringify(fixture, null, 2)}\n`);
    console.log(`Obfuscated ${fixture.threads.length} threads, ${fixture.events.length} events`);
  } catch (error) {
    console.error(error instanceof Error && (error.message.startsWith("Unclassified replay field:") || error.message.startsWith("Unsafe replay output")) ? error.message : "Replay obfuscation failed");
    process.exitCode = 1;
  }
}
