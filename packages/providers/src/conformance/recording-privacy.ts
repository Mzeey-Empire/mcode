import type { ProviderRecordingEntry } from "@mcode/contracts/models/provider-recording";

type Payload = Record<string, unknown>;
function scalar(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scalar);
  // Structured protocol fields must name their children instead of inheriting a scalar allowlist.
  if (value !== null && typeof value === "object") throw new TypeError("Recording field requires an explicit structured projection");
  return value;
}
const pick = (value: Payload = {}, keys: string[]): Payload => Object.fromEntries(keys.filter((key) => key in value).map((key) => [key, scalar(value[key])]));

const toolInputFields: Record<string, string[]> = {
  Bash: ["command", "description", "timeout", "run_in_background"],
  Read: ["file_path", "offset", "limit", "pages"],
  Write: ["file_path", "content"],
  ToolSearch: ["query", "max_results"],
  Agent: ["description", "prompt", "subagent_type", "model", "resume", "run_in_background", "isolation", "name", "team_name", "mode"],
  mcp__mcode__thread_target_list: [],
  mcp__mcode__delegate_task: ["clientRequestId", "prompt", "title", "isolation", "providerId", "modelId", "reasoningLevel", "permissionMode"],
};

function toolInput(name: string, input: Payload): Payload {
  const fields = toolInputFields[name];
  if (!fields) throw new TypeError("Recording contains an unsupported tool");
  return { ...pick(input, fields), ...(name === "mcp__mcode__delegate_task" && input.target ? {
    target: pick(input.target as Payload, ["projectId", "threadId", "workspaceId", "environmentId"]),
  } : {}) };
}

function hookInput(input: Payload): Payload {
  const name = String(input.tool_name);
  return { ...pick(input, ["hook_event_name", "session_id", "tool_name", "tool_use_id", "last_assistant_message", "stop_hook_active", "agent_id", "effort", "compact_summary"]),
    ...(input.tool_input ? { tool_input: toolInput(name, input.tool_input as Payload) } : {}),
    ...(input.tool_response ? { tool_response: toolResponse(name, input.tool_response as Payload) } : {}) };
}

function toolResponse(name: string, response: Payload): Payload {
  switch (name) {
    case "Read": return { ...pick(response, ["type"]), ...(response.file ? { file: pick(response.file as Payload, ["filePath", "content", "numLines", "startLine", "totalLines"]) } : {}) };
    case "Write": return { ...pick(response, ["type", "filePath", "content", "originalFile", "userModified"]),
      ...(Array.isArray(response.structuredPatch) ? { structuredPatch: response.structuredPatch.map((patch) => pick(patch as Payload, ["oldStart", "oldLines", "newStart", "newLines", "lines"])) } : {}) };
    case "Bash": return pick(response, ["stdout", "stderr", "interrupted", "isImage", "noOutputExpected", "backgroundTaskId", "backgroundedByUser", "backgroundedByAssistant"]);
    default: throw new TypeError("Recording contains an unsupported hook tool response");
  }
}

function claudeRequest(request: Payload): Payload {
  switch (request.subtype) {
    case "initialize": {
      const hooks = (request.hooks ?? {}) as Payload;
      return { subtype: request.subtype, hooks: Object.fromEntries(["PostCompact", "Stop", "PreToolUse", "PostToolUse", "SubagentStop"].filter((event) => event in hooks)
        .map((event) => [event, (hooks[event] as Payload[]).map((hook) => pick(hook, ["matcher", "hookCallbackIds"]))])) };
    }
    case "get_context_usage": return { subtype: request.subtype };
    case "can_use_tool": return { ...pick(request, ["subtype", "tool_name", "tool_use_id", "decision_reason", "decision_reason_type", "description", "display_name", "classifier_approvable"]), input: toolInput(String(request.tool_name), request.input as Payload) };
    case "hook_callback": return { ...pick(request, ["subtype", "callback_id", "tool_use_id"]),
      input: hookInput(request.input as Payload) };
    default: throw new TypeError("Recording contains an unsupported Claude control request");
  }
}

function claudeResponse(response: Payload, method?: string, toolName?: string): Payload {
  const body = (response.response ?? {}) as Payload;
  let projected: Payload;
  switch (method) {
    case "initialize": projected = { commands: [], agents: [], models: [] }; break;
    case "get_context_usage": projected = pick(body, ["model", "totalTokens", "maxTokens", "percentage", "autoCompactThreshold", "isAutoCompactEnabled", "rawMaxTokens"]); break;
    case "can_use_tool": projected = { ...pick(body, ["behavior", "message", "toolUseID"]),
      ...(body.updatedInput ? { updatedInput: toolInput(String(toolName), body.updatedInput as Payload) } : {}) }; break;
    case "hook_callback": projected = { ...pick(body, ["continue", "suppressOutput", "stopReason", "decision", "reason"]),
      ...(body.hookSpecificOutput ? { hookSpecificOutput: hookOutput(body.hookSpecificOutput as Payload, toolName) } : {}) }; break;
    default: throw new TypeError("Recording contains an unpaired Claude control response");
  }
  return { ...pick(response, ["subtype", "request_id", "error"]), response: projected };
}

function hookOutput(output: Payload, toolName?: string): Payload {
  return { ...pick(output, ["hookEventName", "permissionDecision", "permissionDecisionReason", "additionalContext"]),
    ...(output.updatedInput ? { updatedInput: toolInput(String(toolName), output.updatedInput as Payload) } : {}) };
}

function codexUserAgent(result: Payload): string {
  return "codex-cli/" + (/\/(\d+\.\d+\.\d+)/.exec(String(result.userAgent))?.[1] ?? "0.0.0");
}

function codexResponse(result: Payload, method?: string): unknown {
  switch (method) {
    case "initialize": return { userAgent: codexUserAgent(result) };
    case "config/read": return { config: { mcp_servers: { mcode: {} } } };
    case "account/rateLimits/read": return codexRateLimits(result);
    case "thread/start": case "thread/resume": return codexThreadResult(result);
    case "turn/start": return { turn: codexTurn(result.turn as Payload) };
    case "thread/goal/get": return { goal: null };
    case "turn/interrupt": return {};
    case "item/commandExecution/requestApproval": return { decision: codexDecision(result.decision) };
    default: throw new TypeError("Recording contains an unsupported Codex RPC result");
  }
}

function codexThreadResult(result: Payload): Payload {
  return { ...pick(result, ["threadId"]), ...(result.thread ? { thread: pick(result.thread as Payload, ["id"]) } : {}) };
}

function codexTurn(turn: Payload = {}): Payload {
  return { ...pick(turn, ["id", "status"]), ...(Array.isArray(turn.items) ? { items: turn.items.map((item) => codexItem(item as Payload)) } : {}),
    ...(turn.usage ? { usage: pick(turn.usage as Payload, ["input_tokens", "cached_input_tokens", "output_tokens"]) } : {}),
    ...(turn.error ? { error: codexError(turn.error as Payload) } : {}) };
}

function codexError(error: Payload): Payload {
  const info = error.codexErrorInfo;
  let projected = info;
  if (info && typeof info === "object") {
    const fields: Record<string, string[]> = { httpConnectionFailed: ["httpStatusCode"], responseStreamConnectionFailed: ["httpStatusCode"],
      responseStreamDisconnected: ["httpStatusCode"], responseTooManyFailedAttempts: ["httpStatusCode"], activeTurnNotSteerable: ["turnKind"] };
    const keys = Object.keys(info);
    if (keys.length !== 1 || !fields[keys[0]!]) throw new TypeError("Recording contains unsupported Codex error info");
    const name = keys[0]!;
    projected = { [name]: pick((info as Payload)[name] as Payload, fields[name]!) };
  }
  return { ...pick(error, ["message"]), ...(info !== undefined ? { codexErrorInfo: projected } : {}) };
}

function codexCommandAction(action: Payload): Payload {
  const fields: Record<string, string[]> = { read: ["command", "name", "path"], listFiles: ["command", "path"], search: ["command", "query", "path"], unknown: ["command"] };
  const allowed = fields[String(action.type)];
  if (!allowed) throw new TypeError("Recording contains an unsupported Codex command action");
  return pick(action, ["type", ...allowed]);
}

function codexItem(item: Payload): Payload {
  const common = ["type", "id"];
  switch (item.type) {
    case "agentMessage": return pick(item, [...common, "text", "phase"]);
    case "reasoning": return pick(item, [...common, "summary", "content", "reasoningContent"]);
    case "commandExecution": return { ...pick(item, [...common, "command", "cwd", "processId", "status", "aggregatedOutput", "output", "exitCode", "durationMs"]),
      ...(Array.isArray(item.commandActions) ? { commandActions: item.commandActions.map((action) => codexCommandAction(action as Payload)) } : {}) };
    case "userMessage": return { ...pick(item, common), content: (item.content as Payload[]).map((block) => {
      if (block.type !== "text") throw new TypeError("Unsupported Codex content block");
      return codexTextBlock(block);
    }) };
    default: throw new TypeError("Recording contains an unsupported Codex item");
  }
}

const codexParameterFields: Record<string, string[]> = {
  initialized: [], "account/rateLimits/read": [],
  "thread/start": ["cwd", "sandbox", "approvalPolicy", "threadId"],
  "thread/resume": ["cwd", "sandbox", "approvalPolicy", "threadId"],
  "config/read": ["includeLayers", "cwd"],
  "thread/goal/get": ["threadId", "turnId"], "turn/interrupt": ["threadId", "turnId"],
  "item/agentMessage/delta": ["threadId", "turnId", "itemId", "delta", "summaryIndex", "contentIndex"],
  "item/reasoning/textDelta": ["threadId", "turnId", "itemId", "delta", "summaryIndex", "contentIndex"],
  "item/reasoning/summaryTextDelta": ["threadId", "turnId", "itemId", "delta", "summaryIndex", "contentIndex"],
  "item/commandExecution/outputDelta": ["threadId", "turnId", "itemId", "delta", "summaryIndex", "contentIndex"],
  "serverRequest/resolved": ["threadId", "requestId"],
};
const codexDroppedMethods = new Set(["remoteControl/status/changed", "skills/changed", "hook/started", "hook/completed", "warning", "turn/moderationMetadata"]);
const codexParameterProjections: Record<string, (params: Payload) => Payload> = {
  "thread/readState/changed": (params) => {
    const state = params.readState as Payload;
    return { ...pick(params, ["threadId"]), readState: { ...pick(state, ["revision"]),
      ...(state.firstUnread ? { firstUnread: pick(state.firstUnread as Payload, ["type", "turnId"]) } : {}) } };
  },
  "item/commandExecution/requestApproval": (params) => ({ ...pick(params, ["threadId", "turnId", "itemId", "command", "cwd", "reason"]),
    ...(Array.isArray(params.availableDecisions) ? { availableDecisions: params.availableDecisions.map(codexDecision) } : {}) }),
  "thread/started": (params) => ({ thread: pick(params.thread as Payload, ["id"]) }),
  "thread/settings/updated": (params) => ({ ...pick(params, ["threadId"]), threadSettings: pick(params.threadSettings as Payload, ["model", "effort"]) }),
  "account/updated": () => ({}), "account/rateLimits/updated": codexRateLimits,
  "mcpServer/startupStatus/updated": (params) => pick(params, ["threadId", "name", "status"]),
  initialize: (params) => ({ clientInfo: pick(params.clientInfo as Payload, ["name", "version"]), capabilities: pick(params.capabilities as Payload, ["experimentalApi"]) }),
  "turn/start": (params) => ({ ...pick(params, ["threadId", "summary", "model", "effort"]), input: (params.input as Payload[]).map(codexTextBlock) }),
  "thread/status/changed": (params) => ({ ...pick(params, ["threadId"]), status: pick(params.status as Payload, ["type", "activeFlags"]) }),
  "turn/started": codexTurnParams, "turn/completed": codexTurnParams,
  "item/started": codexItemParams, "item/completed": codexItemParams,
  "thread/tokenUsage/updated": (params) => {
    const usage = params.tokenUsage as Payload;
    const tokens = (value: Payload) => pick(value, ["totalTokens", "inputTokens", "cachedInputTokens", "outputTokens", "reasoningOutputTokens"]);
    return { ...pick(params, ["threadId", "turnId"]), tokenUsage: { ...pick(usage, ["modelContextWindow"]), total: tokens(usage.total as Payload), last: tokens(usage.last as Payload) } };
  },
};
function codexDecision(value: unknown): unknown {
  if (value === null || typeof value !== "object") return scalar(value);
  const decision = value as Payload;
  if (Object.keys(decision).length !== 1 || !("acceptWithExecpolicyAmendment" in decision)) throw new TypeError("Recording contains an unsupported Codex approval decision");
  return { acceptWithExecpolicyAmendment: pick(decision.acceptWithExecpolicyAmendment as Payload, ["execpolicy_amendment"]) };
}
function codexRateLimits(params: Payload): Payload {
  if (!params.rateLimits) return {};
  const limits = params.rateLimits as Payload;
  return { rateLimits: Object.fromEntries(["primary", "secondary"].filter((key) => key in limits).map((key) =>
    [key, limits[key] === null ? null : pick(limits[key] as Payload, ["usedPercent", "windowDurationMins", "resetsAt"])])) };
}
function codexTextBlock(block: Payload): Payload {
  if (block.type !== "text") throw new TypeError("Unsupported Codex input block");
  return { ...pick(block, ["type", "text"]), ...(Array.isArray(block.text_elements) ? { text_elements: block.text_elements.map((element) => ({
    ...pick(element as Payload, ["placeholder"]), byteRange: pick((element as Payload).byteRange as Payload, ["start", "end"]),
  })) } : {}) };
}
function codexTurnParams(params: Payload): Payload {
  return { ...pick(params, ["threadId"]), turn: codexTurn(params.turn as Payload) };
}
function codexItemParams(params: Payload): Payload {
  return { ...pick(params, ["threadId", "turnId", "startedAtMs", "completedAtMs", "contentTokenCount"]), item: codexItem(params.item as Payload) };
}
function codexMetadata(payload: Payload, method?: string): Payload | undefined {
  const name = String(payload.method);
  const params = (payload.params ?? {}) as Payload;
  if (codexDroppedMethods.has(name)) return undefined;
  if (name === "mcpServer/startupStatus/updated" && params.name !== "mcode") return undefined;
  const envelope = pick(payload, ["jsonrpc", "id", "method", "emittedAtMs"]);
  if (codexParameterFields[name]) return { ...envelope, params: pick(params, codexParameterFields[name]) };
  if (codexParameterProjections[name]) return { ...envelope, params: codexParameterProjections[name](params) };
  if (payload.id !== undefined) return codexRpcResponse(payload, method);
  throw new TypeError("Recording contains an unsupported Codex method or message");
}

function codexRpcResponse(payload: Payload, method?: string): Payload {
  const envelope = pick(payload, ["jsonrpc", "id"]);
  // Shutdown may interrupt an already completed turn; diagnostic text can contain local details.
  if (method === "turn/interrupt" && payload.error) return { ...envelope,
    error: { ...pick(payload.error as Payload, ["code"]), message: "Recorded interruption failure" } };
  if (payload.result !== undefined) return { ...envelope, result: codexResponse(payload.result as Payload, method) };
  throw new TypeError("Recording contains an unsupported Codex RPC response");
}

/** Projects wire metadata onto the fields consumed by the two replay adapters. */
export function projectRecordingMetadata(payload: Payload, requestMethod?: string, toolName?: string): Payload | undefined {
  if (payload.type === "system") return claudeSystemMessage(payload);
  if (payload.type === "control_request") return { ...pick(payload, ["type", "request_id"]), request: claudeRequest(payload.request as Payload) };
  if (payload.type === "control_response") return { type: payload.type, response: claudeResponse(payload.response as Payload, requestMethod, toolName) };
  if (payload.type === undefined) return codexMetadata(payload, requestMethod);
  const envelope = pick(payload, ["type", "subtype", "session_id", "parent_tool_use_id", "uuid", "user_message_uuid", "user_message_uuids"]);
  switch (payload.type) {
    case "assistant": case "user": return claudeConversation(payload, envelope);
    case "stream_event": return { ...envelope, event: claudeStream(payload.event as Payload) };
    case "result": return claudeResult(payload, envelope);
    case "rate_limit_event": return { ...envelope, rate_limit_info: pick(payload.rate_limit_info as Payload, ["status", "resetsAt", "rateLimitType", "utilization", "isUsingOverage", "overageStatus", "overageResetsAt"]) };
    default: throw new TypeError("Recording contains an unsupported Claude message type");
  }
}

function claudeInit(payload: Payload): Payload {
  const commands = Array.isArray(payload.slash_commands) ? payload.slash_commands : [];
  return { ...pick(payload, ["type", "subtype", "session_id", "uuid", "model", "claude_code_version", "fast_mode_state", "fast_mode_disabled_reason"]), slash_commands: commands.includes("goal") ? ["goal"] : [] };
}

function claudeSystemMessage(payload: Payload): Payload | undefined {
  return payload.subtype === "init" ? claudeInit(payload) : claudeSystem(payload, pick(payload, ["type", "subtype", "session_id", "parent_tool_use_id", "uuid"]));
}

function claudeConversation(payload: Payload, envelope: Payload): Payload {
  return { ...envelope, message: claudeMessage(payload.message as Payload), ...pick(payload, ["isSynthetic", "isReplay", "error", "api_error"]),
    ...(typeof payload.tool_use_result === "object" && payload.tool_use_result !== null ? { tool_use_result: pick(payload.tool_use_result as Payload, ["backgroundTaskId", "background_task_id", "task_id", "status", "agentId"]) } : {}) };
}

function claudeSystem(payload: Payload, envelope: Payload): Payload | undefined {
  if (payload.subtype === "background_tasks_changed") return { ...envelope, tasks: (payload.tasks as Payload[]).map((task) => pick(task, ["task_id", "ambient", "description", "task_type"])) };
  const fields: Record<string, string[]> = { status: ["status"], thinking_tokens: ["estimated_tokens", "estimated_tokens_delta"],
    compact_boundary: [], api_retry: ["attempt", "max_retries", "retry_delay_ms", "error_status", "error"],
    task_started: ["task_id", "tool_use_id", "description", "task_type"], task_progress: ["task_id", "tool_use_id", "description"],
    task_notification: ["task_id", "tool_use_id", "status", "summary"] };
  if (["hook_started", "hook_progress", "hook_response", "session_state_changed", "session_title_changed", "task_updated"].includes(String(payload.subtype))) return undefined;
  const allowed = fields[String(payload.subtype)];
  if (!allowed) throw new TypeError("Recording contains an unsupported Claude system subtype");
  return { ...envelope, ...pick(payload, allowed),
    ...(payload.subtype === "compact_boundary" && payload.compact_metadata ? { compact_metadata: pick(payload.compact_metadata as Payload, ["pre_tokens", "trigger"]) } : {}),
    ...(payload.subtype === "task_progress" && payload.usage ? { usage: pick(payload.usage as Payload, ["total_tokens", "tool_uses", "duration_ms"]) } : {}) };
}

function claudeResult(payload: Payload, envelope: Payload): Payload {
  if (!["success", "error_during_execution", "error_max_turns", "error_max_budget_usd"].includes(String(payload.subtype))) throw new TypeError("Unsupported Claude result subtype");
  return { ...envelope, ...pick(payload, ["result", "is_error", "num_turns", "duration_ms", "duration_api_ms", "total_cost_usd", "stop_reason", "errors", "terminal_reason", "api_error_status", "api_error", "startup_failure_reason", "fast_mode_state", "fast_mode_disabled_reason"]),
    ...(payload.origin ? { origin: pick(payload.origin as Payload, ["kind"]) } : {}),
    ...(payload.usage ? { usage: claudeUsage(payload.usage as Payload) } : {}),
    ...(payload.modelUsage ? { modelUsage: Object.fromEntries(Object.entries(payload.modelUsage as Payload).map(([model, usage]) => [model, pick(usage as Payload, ["inputTokens", "outputTokens", "cacheReadInputTokens", "cacheCreationInputTokens", "webSearchRequests", "costUSD", "contextWindow", "maxOutputTokens"]) ])) } : {}) };
}

function claudeUsage(value: Payload): Payload {
  return { ...pick(value, ["input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "service_tier"]),
    ...(value.server_tool_use ? { server_tool_use: pick(value.server_tool_use as Payload, ["web_search_requests", "web_fetch_requests"]) } : {}) };
}

function claudeBlock(block: Payload): Payload {
  switch (block.type) {
    case "text": return pick(block, ["type", "text"]);
    case "thinking": return pick(block, ["type", "thinking", "signature"]);
    case "tool_use": return { ...pick(block, ["type", "id", "name"]), input: toolInput(String(block.name), block.input as Payload) };
    case "tool_reference": toolInput(String(block.tool_name), {}); return pick(block, ["type", "tool_name"]);
    case "tool_result": return { ...pick(block, ["type", "tool_use_id", "is_error"]), content: Array.isArray(block.content) ? block.content.map((item) => claudeBlock(item as Payload)) : scalar(block.content) };
    default: throw new TypeError("Recording contains an unsupported Claude content block");
  }
}

function claudeMessage(message: Payload): Payload {
  return { ...pick(message, ["id", "type", "role", "model", "stop_reason", "stop_sequence"]),
    content: Array.isArray(message.content) ? message.content.map((block) => claudeBlock(block as Payload)) : scalar(message.content),
    ...(message.usage ? { usage: claudeUsage(message.usage as Payload) } : {}) };
}

function claudeStream(event: Payload): Payload {
  switch (event.type) {
    case "message_start": return { type: event.type, message: claudeMessage(event.message as Payload) };
    case "content_block_start": return { ...pick(event, ["type", "index"]), content_block: claudeBlock(event.content_block as Payload) };
    case "content_block_delta": {
      const delta = event.delta as Payload;
      const fields: Record<string, string[]> = { text_delta: ["text"], thinking_delta: ["thinking"], signature_delta: ["signature"], input_json_delta: ["partial_json"] };
      const allowed = fields[String(delta.type)];
      if (!allowed) throw new TypeError("Unsupported Claude stream delta");
      return { ...pick(event, ["type", "index"]), delta: pick(delta, ["type", ...allowed]) };
    }
    case "message_delta": return { type: event.type, delta: pick(event.delta as Payload, ["stop_reason", "stop_sequence"]), usage: claudeUsage((event.usage ?? {}) as Payload) };
    case "content_block_stop": case "message_stop": return pick(event, ["type", "index"]);
    default: throw new TypeError("Unsupported Claude stream event");
  }
}

function requestToolName(request: Payload): string {
  return String(request.subtype === "hook_callback" ? (request.input as Payload).tool_name : request.tool_name);
}

/** Visits parsed wire messages with lane-local request correlation. */
export function mapRecordingWire(entries: ProviderRecordingEntry[], transform: (payload: Payload, method?: string, toolName?: string) => Payload | undefined): ProviderRecordingEntry[] {
  const requests = new Map<string, string>();
  const tools = new Map<string, string>();
  return entries.flatMap((entry) => {
    if (entry.kind !== "in" && entry.kind !== "out") return entry;
    const payload = JSON.parse(entry.line) as Payload;
    const response = payload.response as Payload | undefined;
    const id = payload.request_id ?? response?.request_id ?? payload.id;
    const key = entry.lane + ":" + String(id);
    if (payload.type === "control_request") {
      const request = payload.request as Payload;
      requests.set(key, String(request.subtype));
      tools.set(key, requestToolName(request));
    }
    else if (payload.method && id !== undefined) requests.set(key, String(payload.method));
    const projected = transform(payload, requests.get(key), tools.get(key));
    return projected ? [{ ...entry, line: JSON.stringify(projected) }] : [];
  });
}

function streamDelta(payload: Payload, lane: string, generations: Map<string, number>): { object: Payload; field: string; key: string } | undefined {
  const event = (payload.event ?? {}) as Payload;
  const blockKey = lane + ":" + String(event.index);
  if (event.type === "content_block_start") generations.set(blockKey, (generations.get(blockKey) ?? 0) + 1);
  if (event.type === "content_block_delta") {
    const object = event.delta as Payload;
    const field = ["partial_json", "text", "thinking"].find((candidate) => typeof object[candidate] === "string");
    if (field) return { object, field, key: blockKey + ":" + generations.get(blockKey) + ":" + field };
  }
  const params = payload.params as Payload | undefined;
  if (/^item\/.*delta$/i.test(String(payload.method)) && typeof params?.delta === "string") {
    return { object: params, field: "delta", key: lane + ":" + payload.method + ":" + params.itemId + ":" + params.turnId };
  }
  return undefined;
}

/** Reassembles stream blocks before inspecting or replacing their split strings. */
export function mapRecordingDeltas(entries: ProviderRecordingEntry[], transform: (text: string) => string): ProviderRecordingEntry[] {
  const parsed = entries.map((entry) => entry.kind === "in" || entry.kind === "out" ? JSON.parse(entry.line) as Payload : undefined);
  const groups = new Map<string, { object: Payload; field: string; length: number }[]>();
  const generations = new Map<string, number>();
  parsed.forEach((payload, index) => {
    const entry = entries[index]!;
    if (!payload || !("lane" in entry)) return;
    const delta = streamDelta(payload, entry.lane, generations);
    if (!delta) return;
    const group = groups.get(delta.key) ?? [];
    group.push({ ...delta, length: (delta.object[delta.field] as string).length });
    groups.set(delta.key, group);
  });
  for (const group of groups.values()) {
    const text = transform(group.map(({ object, field }) => object[field]).join(""));
    let offset = 0;
    group.forEach(({ object, field, length }, index) => {
      object[field] = index === group.length - 1 ? text.slice(offset) : text.slice(offset, offset + length);
      offset += length;
    });
  }
  return entries.map((entry, index) => parsed[index] ? { ...entry, line: JSON.stringify(parsed[index]) } as ProviderRecordingEntry : entry);
}
