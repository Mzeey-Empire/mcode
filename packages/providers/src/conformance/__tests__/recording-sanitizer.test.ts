import { afterEach, expect, it, vi } from "vitest";
import * as NodeOS from "node:os";
import { assertRecordingMachinePrivacy, sanitizeProviderRecording } from "../recording-sanitizer.js";
import { validateProviderRecordingFixture } from "../fixture-safety.js";

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeOS>();
  return { ...actual, userInfo: vi.fn(actual.userInfo) };
});

const header = { v: 1, id: "scripted", appRevision: "test", wallStart: "2026-12-16T00:00:00Z",
  complete: true, rootThread: "root", projectRoot: "Z:/fixture-repo", recorder: { profile: "auth-only-v1", scenario: "claude-text" }, providers: [{ id: "claude", cliVersion: "2", sdkVersion: "0.3" }] };

afterEach(() => { vi.mocked(NodeOS.userInfo).mockReset(); });

const toolOutput = (text: string) => ({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tool", content: text }] } });

it("removes nested launch credentials and local identity while preserving prose and accounting", () => {
  const payload = { model: "claude-haiku-4-5", usage: { input_tokens: 43959, output_tokens: 532 }, cost: 0.0071987,
    text: "Replay lets us repeat the same provider events.",
    cwd: header.projectRoot, user: NodeOS.userInfo().username, host: NodeOS.hostname(), home: NodeOS.homedir(),
    headers: { Authorization: "Bearer fixture-secret-123456789" }, env: { API_TOKEN: "fixture-secret-123456789" },
    endpoint: "http://127.0.0.1:12345/mcp", arbitrary: "Q:/private/settings.json" };
  const rows = sanitizeProviderRecording([header,
    { kind: "spawn", seq: 0, t: 0, provider: "claude", purpose: "session", lane: "root",
      argvShape: ["-c", 'mcp_servers.mcode.url="http://127.0.0.1:12345/mcp"', "--token=fixture-secret-123456789"] },
    { kind: "out", seq: 1, t: 0, lane: "root", line: JSON.stringify(toolOutput(JSON.stringify(payload))) },
    { kind: "err", seq: 2, t: 0, lane: "root", chunk: "private stderr" },
  ], { API_TOKEN: "fixture-secret-123456789" });
  validateProviderRecordingFixture(rows);
  expect(JSON.parse(JSON.parse((rows[2] as { line: string }).line).message.content[0].content)).toEqual({
    ...payload, cwd: "$PROJECT_ROOT", user: "$USER", host: "$HOST", home: expect.stringMatching(/^\$ABSOLUTE_PATH_[a-f0-9]{12}$/),
    headers: { Authorization: "$REDACTED" }, env: { API_TOKEN: "$REDACTED" },
    endpoint: "$MCODE_MCP_URL", arbitrary: "$ABSOLUTE_PATH_b9c68f634078",
  });
  expect(rows[1]).toMatchObject({ argvShape: ["-c", "<value>", "--token"] });
  expect(rows[3]).toMatchObject({ chunk: "" });
});

const wire = (payload: unknown, seq = 0) => ({ kind: "out", seq, t: 0, lane: "root", line: JSON.stringify(payload) });
const safeHeader = { ...header, projectRoot: "$PROJECT_ROOT" };

it("removes unknown hook tool metadata and rejects it at the committed-fixture boundary", () => {
  const payload = { type: "control_request", request_id: "hook", request: { subtype: "hook_callback", input: {
    hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: "fixture.txt", ownerMetadata: { label: "private owner" } },
  } } };
  expect(() => validateProviderRecordingFixture([safeHeader, wire(payload)])).toThrow(TypeError);
  const rows = sanitizeProviderRecording([header, wire(payload)]);
  expect(JSON.parse((rows[1] as { line: string }).line).request.input.tool_input).toEqual({ file_path: "fixture.txt" });
  validateProviderRecordingFixture(rows);
});

it.each([
  { type: "control_request", request_id: "hook", request: { subtype: "hook_callback", input: { hook_event_name: "PostToolUse", tool_name: "Read",
    tool_input: { file_path: "fixture.txt" }, tool_response: { type: "text", file: { content: "Fixture", ownerMetadata: "private owner" } } } } },
  { type: "control_request", request_id: "hook", request: { subtype: "hook_callback", input: { hook_event_name: "PostToolUse", tool_name: "Write",
    tool_response: { structuredPatch: [{ oldStart: 1, lines: ["+Fixture"], ownerMetadata: "private owner" }] } } } },
  { type: "assistant", message: { content: [{ type: "tool_use", name: "mcp__mcode__delegate_task", input: { target: { projectId: "project", ownerMetadata: "private owner" } } }] } },
  { type: "system", subtype: "compact_boundary", compact_metadata: { pre_tokens: 10, ownerMetadata: "private owner" } },
  { type: "system", subtype: "task_progress", usage: { total_tokens: 10, ownerMetadata: "private owner" } },
  { type: "user", tool_use_result: { status: "async_launched", agentId: "agent", ownerMetadata: "private owner" }, message: { content: [] } },
  { type: "result", subtype: "success", origin: { kind: "human", ownerMetadata: "private owner" } },
  { method: "turn/completed", params: { threadId: "thread", turn: { status: "completed", usage: { input_tokens: 10, ownerMetadata: "private owner" } } } },
  { method: "turn/completed", params: { threadId: "thread", turn: { status: "failed", error: { message: "Fixture failed", ownerMetadata: "private owner", codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401, ownerMetadata: "private owner" } } } } } },
  { method: "item/started", params: { item: { type: "commandExecution", commandActions: [{ type: "search", query: "Fixture", path: null, command: "rg Fixture", ownerMetadata: "private owner" }] } } },
  { method: "account/rateLimits/updated", params: { rateLimits: { primary: { usedPercent: 100, ownerMetadata: "private owner" } } } },
])("removes unknown metadata at each retained structured boundary %#", (payload) => {
  expect(() => validateProviderRecordingFixture([safeHeader, wire(payload)])).toThrow(TypeError);
  const rows = sanitizeProviderRecording([header, wire(payload)]);
  expect(JSON.stringify(rows)).not.toContain("ownerMetadata");
  validateProviderRecordingFixture(rows);
});

it("projects approval replacement inputs using the paired tool schema", () => {
  const request = { type: "control_request", request_id: "approval", request: { subtype: "can_use_tool", tool_name: "Read", input: { file_path: "fixture.txt" } } };
  const response = { type: "control_response", response: { request_id: "approval", response: { behavior: "allow", updatedInput: { file_path: "fixture.txt", ownerMetadata: "private owner" } } } };
  expect(() => validateProviderRecordingFixture([safeHeader, wire(request), wire(response, 1)])).toThrow(TypeError);
  const rows = sanitizeProviderRecording([header, wire(request), wire(response, 1)]);
  expect(JSON.parse((rows[2] as { line: string }).line).response.response.updatedInput).toEqual({ file_path: "fixture.txt" });
  validateProviderRecordingFixture(rows);
});

it.each([
  { type: "result", subtype: "error_during_execution", errors: [{ ownerMetadata: "private owner" }] },
  { type: "result", subtype: "error_during_execution", terminal_reason: { ownerMetadata: "private owner" } },
  { type: "result", subtype: "error_during_execution", api_error_status: { ownerMetadata: "private owner" } },
  { type: "user", message: { content: [] }, tool_use_result: { status: { ownerMetadata: "private owner" } } },
  { type: "user", message: { content: [] }, tool_use_result: { agentId: { ownerMetadata: "private owner" } } },
])("rejects structured data hidden in a retained scalar field %#", (payload) => {
  expect(() => sanitizeProviderRecording([header, wire(payload)])).toThrow(TypeError);
  expect(() => validateProviderRecordingFixture([safeHeader, wire(payload)])).toThrow(TypeError);
});

it.each(["terminal_reason", "api_error_status", "api_error", "startup_failure_reason", "fast_mode_state", "fast_mode_disabled_reason", "user_message_uuid", "user_message_uuids"])("rejects hidden metadata in result field %s", (field) => {
  const payload = { type: "result", subtype: "error_during_execution", [field]: { ownerMetadata: "private owner" } };
  expect(() => sanitizeProviderRecording([header, wire(payload)])).toThrow(TypeError);
  expect(() => validateProviderRecordingFixture([safeHeader, wire(payload)])).toThrow(TypeError);
});

it.each([
  { method: "item/started", params: { item: { type: "commandExecution", commandActions: [{ type: "futureAction", ownerMetadata: "private owner" }] } } },
  { method: "turn/completed", params: { threadId: "thread", turn: { error: { codexErrorInfo: { futureError: { ownerMetadata: "private owner" } } } } } },
])("fails closed for unknown structured Codex variants %#", (payload) => {
  expect(() => sanitizeProviderRecording([header, wire(payload)])).toThrow(TypeError);
  expect(() => validateProviderRecordingFixture([safeHeader, wire(payload)])).toThrow(TypeError);
});

it.each([
  { method: "skills/list", params: {} },
  { id: 99, result: { skills: [{ description: "Private skill", storage: "/srv/private/skill" }] } },
  { type: "system", subtype: "future_metadata", private: "private" },
  { type: "future_message", private: "private" },
])("fails closed for unknown protocol messages and unpaired RPC results %#", (payload) => {
  expect(() => sanitizeProviderRecording([header, wire(payload)])).toThrow(TypeError);
  expect(() => validateProviderRecordingFixture([safeHeader, wire(payload)])).toThrow(TypeError);
});

it.each([
  { method: "mcpServer/startupStatus/updated", params: { name: "private-server", status: "ready" } },
  { method: "remoteControl/status/changed", params: { installationId: "private-installation" } },
  { method: "hook/completed", params: { run: { entries: [{ text: "Private hook output", sourcePath: "/srv/hook" }] } } },
  { type: "system", subtype: "hook_response", hook_name: "Private startup hook", output: "Private output" },
])("removes unused installation and hook events while the CI gate rejects their originals %#", (payload) => {
  expect(() => validateProviderRecordingFixture([safeHeader, wire(payload)])).toThrow(TypeError);
  expect(sanitizeProviderRecording([header, wire(payload)])).toEqual([{ ...header, projectRoot: "$PROJECT_ROOT" }]);
});

it("projects rate-limit metadata and rejects additional nested fields", () => {
  const payload = { type: "rate_limit_event", rate_limit_info: { status: "allowed", utilization: 0.1, account: { private: "account" } } };
  expect(() => validateProviderRecordingFixture([safeHeader, wire(payload)])).toThrow(TypeError);
  const result = sanitizeProviderRecording([header, wire(payload)]);
  expect(JSON.parse((result[1] as { line: string }).line)).toEqual({ type: "rate_limit_event", rate_limit_info: { status: "allowed", utilization: 0.1 } });
  validateProviderRecordingFixture(result);
});

it.each(["accessToken", "refreshToken", "ACCESS_TOKEN", "refresh-token"])("redacts nested and fragmented %s credentials", (key) => {
  const text = JSON.stringify({ nested: { [key]: "opaqueOAuthCredential987" } });
  const direct = sanitizeProviderRecording([header, wire(toolOutput(text))]);
  expect(JSON.parse(JSON.parse((direct[1] as { line: string }).line).message.content[0].content)).toEqual({ nested: { [key]: "$REDACTED" } });
  expect(() => validateProviderRecordingFixture([safeHeader, wire(toolOutput(text))])).toThrow(TypeError);
  const parts = [text.slice(0, 9), text.slice(9, 25), text.slice(25)];
  const entries = parts.map((partial_json, seq) => wire({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json } } }, seq));
  expect(() => validateProviderRecordingFixture([safeHeader, ...entries])).toThrow(TypeError);
  const sanitized = sanitizeProviderRecording([header, ...entries]);
  expect(JSON.parse(sanitized.slice(1).map((entry) => JSON.parse((entry as { line: string }).line).event.delta.partial_json).join(""))).toEqual({ nested: { [key]: "$REDACTED" } });
  validateProviderRecordingFixture(sanitized);
});

it.each(["\\\\private-host\\share\\file.txt", "/srv/private/file.txt", "https://private.example.test/mcp", "build.internal"])("rejects private paths and non-loopback endpoints in tool output %#", (text) => {
  expect(() => validateProviderRecordingFixture([safeHeader, wire(toolOutput(text))])).toThrow(TypeError);
});

it("preserves a public HTTPS link instead of matching its trailing s as a drive", () => {
  const content = "See https://example.com/guide for details.";
  const result = sanitizeProviderRecording([header, wire(toolOutput(content))]);
  expect(JSON.parse((result[1] as { line: string }).line).message.content[0].content).toBe(content);
});

it("hashes whole decoded paths with spaces identically through nested JSON", () => {
  const path = "C:\\Program Files\\Fixture\\app.exe";
  const rows = sanitizeProviderRecording([header, wire(toolOutput(JSON.stringify({ path, command: `Run \"${path}\" now.` }))), wire(toolOutput(JSON.stringify(JSON.stringify({ path }))), 1)]);
  const first = JSON.parse(JSON.parse((rows[1] as { line: string }).line).message.content[0].content);
  const nested = JSON.parse(JSON.parse(JSON.parse((rows[2] as { line: string }).line).message.content[0].content));
  expect(first.path).toMatch(/^\$ABSOLUTE_PATH_[a-f0-9]{12}$/);
  expect(first.command).toBe(`Run \"${first.path}\" now.`);
  expect(nested.path).toBe(first.path);
  validateProviderRecordingFixture(rows);
});

it("keeps protocol values intact with a three-character OS username", () => {
  vi.mocked(NodeOS.userInfo).mockReturnValue({ ...NodeOS.userInfo(), username: "use" });
  const result = sanitizeProviderRecording([header, wire({ type: "user", message: { role: "user", content: "Fixture prompt." } })]);
  expect(JSON.parse((result[1] as { line: string }).line)).toEqual({ type: "user", message: { role: "user", content: "Fixture prompt." } });
  validateProviderRecordingFixture(result);
});

it("normalizes project aliases to forward slashes", () => {
  const result = sanitizeProviderRecording([header, wire(toolOutput("Z:\\fixture-repo\\replay-approval.txt"))]);
  expect(JSON.parse((result[1] as { line: string }).line).message.content[0].content).toBe("$PROJECT_ROOT/replay-approval.txt");
  validateProviderRecordingFixture(result);
});

it("retains Claude terminal results and accounting rather than treating them as RPC replies", () => {
  const result = { type: "result", subtype: "success", session_id: "s", result: "Fixture complete.", usage: { input_tokens: 41, output_tokens: 9 }, total_cost_usd: 0.02 };
  const rows = sanitizeProviderRecording([header, wire(result)]);
  expect(JSON.parse((rows[1] as { line: string }).line)).toEqual(result);
});

it("projects known tool inputs and rejects unsupported tools", () => {
  const tool = { type: "tool_use", id: "tool", name: "Write", input: { file_path: "file.txt", content: "Fixture", privateMetadata: { details: "private" } } };
  const payload = { type: "assistant", message: { role: "assistant", content: [tool] } };
  expect(() => validateProviderRecordingFixture([safeHeader, wire(payload)])).toThrow(TypeError);
  const rows = sanitizeProviderRecording([header, wire(payload)]);
  expect(JSON.parse((rows[1] as { line: string }).line).message.content[0].input).toEqual({ file_path: "file.txt", content: "Fixture" });
  expect(() => sanitizeProviderRecording([header, wire({ ...payload, message: { content: [{ ...tool, name: "PrivateTool" }] } })])).toThrow(TypeError);
});

it.each(["installationId", "hook_name", "sourcePath", "skills"])("rejects recursively encoded %s in tool and command output", (key) => {
  const text = JSON.stringify(JSON.stringify({ nested: { [key]: "private detail" } }));
  expect(() => validateProviderRecordingFixture([safeHeader, wire(toolOutput(text))])).toThrow(TypeError);
  expect(() => validateProviderRecordingFixture([safeHeader, wire({ method: "item/commandExecution/outputDelta", params: { itemId: "i", turnId: "t", delta: text } })])).toThrow(TypeError);
});

it("redacts credentials whose values are nested objects instead of strings", () => {
  const rows = [header, wire(toolOutput(JSON.stringify({ accessToken: { value: "opaqueCredential" } })))];
  expect(() => validateProviderRecordingFixture([safeHeader, rows[1]])).toThrow(TypeError);
  const sanitized = sanitizeProviderRecording(rows);
  expect(JSON.parse(JSON.parse((sanitized[1] as { line: string }).line).message.content[0].content)).toEqual({ accessToken: "$REDACTED" });
  validateProviderRecordingFixture(sanitized);
});

it("retains only Codex thread identity and the required synthetic MCP registration", () => {
  const rows = sanitizeProviderRecording([header,
    wire({ id: 1, method: "thread/start", params: {} }), wire({ id: 1, result: { thread: { id: "native-thread", path: "/home/fixture/transcript", extra: "private profile" }, instructionSources: ["private"] } }, 1),
    wire({ id: 2, method: "config/read", params: {} }, 2), wire({ id: 2, result: { config: { skills: [{ description: "Internal systems" }], mcp_servers: { private: {} } }, origins: { private: {} } } }, 3),
  ]);
  expect(JSON.parse((rows[2] as { line: string }).line)).toEqual({ id: 1, result: { thread: { id: "native-thread" } } });
  expect(JSON.parse((rows[4] as { line: string }).line)).toEqual({ id: 2, result: { config: { mcp_servers: { mcode: {} } } } });
  validateProviderRecordingFixture(rows);
  const injected = [...rows];
  injected[2] = wire({ id: 1, result: { thread: { id: "native-thread", extra: "innocent-looking private detail" } } }, 1);
  expect(() => validateProviderRecordingFixture(injected)).toThrow(TypeError);
});

it("removes unconsumed handshake metadata instead of substituting known private strings", () => {
  const rows = sanitizeProviderRecording([header, wire({ type: "control_request", request_id: "init", request: { subtype: "initialize", systemPrompt: "Private instructions" } }),
    wire({ type: "control_response", response: { subtype: "success", request_id: "init", response: { account: { email: "owner@example.test", organization: "Private Company" }, commands: [{ description: "Internal system details" }], futureMetadata: "Unknown personal detail" } } }, 1),
    wire({ type: "system", subtype: "init", session_id: "session", model: "model", skills: ["private"], memory_paths: { auto: "private" }, slash_commands: ["private"] }, 2)]);
  expect(JSON.parse((rows[2] as { line: string }).line)).toEqual({ type: "control_response", response: { subtype: "success", request_id: "init", response: { commands: [], agents: [], models: [] } } });
  expect(JSON.parse((rows[3] as { line: string }).line)).toEqual({ type: "system", subtype: "init", session_id: "session", model: "model", slash_commands: [] });
  validateProviderRecordingFixture(rows);
});

it("preserves a completed-turn interrupt error code without retaining its diagnostic metadata", () => {
  const request = wire({ id: 7, method: "turn/interrupt", params: { threadId: "thread", turnId: "turn" } });
  const response = wire({ id: 7, error: { code: -32600, message: "Private diagnostic", data: { installationId: "private" } } }, 1);
  expect(() => validateProviderRecordingFixture([safeHeader, request, response])).toThrow(TypeError);
  const rows = sanitizeProviderRecording([header, request, response]);
  expect(JSON.parse((rows[2] as { line: string }).line)).toEqual({ id: 7, error: { code: -32600, message: "Recorded interruption failure" } });
  validateProviderRecordingFixture(rows);
  expect(() => sanitizeProviderRecording([header, wire({ id: 8, method: "unknown/request" }), response])).toThrow(TypeError);
});

it("sanitizes split tool JSON as a block and retains chunk count, order and timing", () => {
  const fragments = ['{"file_path":"Z:/fix', 'ture-repo/file.txt","content":"hello"}'];
  const source = [header, ...fragments.map((partial_json, seq) => wire({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json } } }, seq))];
  const rows = sanitizeProviderRecording(source);
  expect(rows.slice(1).map((row) => { const r = row as { seq: number; t: number }; return [r.seq, r.t]; })).toEqual([[0, 0], [1, 0]]);
  const joined = rows.slice(1).map((row) => JSON.parse((row as { line: string }).line).event.delta.partial_json).join("");
  expect(JSON.parse(joined)).toEqual({ file_path: "$PROJECT_ROOT/file.txt", content: "hello" });
  validateProviderRecordingFixture(rows);
  expect(() => validateProviderRecordingFixture([safeHeader, ...source.slice(1)])).toThrow(TypeError);
});

it("rejects and sanitizes an email split across Codex text deltas", () => {
  const entries = ["Contact owner@", "example.test"].map((delta, seq) => wire({ method: "item/reasoning/summaryTextDelta", params: { itemId: "item", turnId: "turn", delta } }, seq));
  expect(() => validateProviderRecordingFixture([safeHeader, ...entries])).toThrow(TypeError);
  const rows = sanitizeProviderRecording([header, ...entries]);
  const text = rows.slice(1).map((row) => JSON.parse((row as { line: string }).line).params.delta).join("");
  expect(text).toBe("Contact $ACCOUNT_EMAIL");
  validateProviderRecordingFixture(rows);
});

it.each(["text_delta", "thinking_delta"])("checks reassembled %s and case-insensitive machine slugs", (type) => {
  const username = NodeOS.userInfo().username.toUpperCase();
  const fragments = [username.slice(0, 2), username.slice(2)];
  const field = type === "text_delta" ? "text" : "thinking";
  const rows = [safeHeader, ...fragments.map((part, seq) => wire({ event: { type: "content_block_delta", index: 0, delta: { type, [field]: part } } }, seq))];
  expect(() => assertRecordingMachinePrivacy(rows)).toThrow(TypeError);
  expect(() => assertRecordingMachinePrivacy([safeHeader, wire({ text: "C--Users-" + username.replaceAll(".", "-") })])).toThrow(TypeError);
});

it.each([
  { installationId: "synthetic-installation" }, { hook_name: "Synthetic startup hook" },
])("rejects persistent machine metadata independently of its value %#", (payload) => {
  expect(() => assertRecordingMachinePrivacy([safeHeader, wire(payload)])).toThrow(TypeError);
});

it.each([
  { type: "system", subtype: "init", session_id: "s", slash_commands: [], unexpected: "innocent-looking private detail" },
  { text: "owner@example.test" }, { text: "$HOME/.claude/projects/synthetic-slug" },
  { memory_paths: [] }, { transcript_path: "$REDACTED" },
])("rejects structural metadata and generic identity independently of this machine %#", (payload) => {
  expect(() => validateProviderRecordingFixture([safeHeader, wire(payload)])).toThrow(TypeError);
});

it.each([
  { text: "Z:/private/file" }, { text: "/home/private/file" }, { text: "http://localhost:12345/mcp" },
  { headers: { Authorization: "Bearer fixture-secret-123456789" } },
  { env: { API_KEY: "fixture-secret-123456789" } },
  { text: "sk-fixturesecret123456789" },
])("rejects an unsanitized recording payload %#", (payload) => {
  expect(() => validateProviderRecordingFixture([{ ...header, projectRoot: "$PROJECT_ROOT" },
    { kind: "out", seq: 0, t: 0, lane: "root", line: JSON.stringify(payload) }])).toThrow(TypeError);
});
