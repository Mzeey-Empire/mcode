import * as NodeEvents from "node:events";
import { describe, expect, it } from "vitest";
import { CodexRpcCorrelator, ReplayChild } from "../replay-child.js";
import { ReplayNativeIdentities } from "../replay-native-identities.js";
import { CodexEventMapper } from "../../../../../../packages/providers/src/private/codex/codex-event-mapper.js";
import { CodexRpcClient, CodexRpcResponseError } from "../../../../../../packages/providers/src/private/codex/codex-rpc-client.js";

describe("Codex replay JSON-RPC", () => {
  it("returns a request failure naming divergent key paths without exposing recorded or runtime values", async () => {
    const child = new ReplayChild([
      { kind: "in", seq: 0, t: 0, lane: "root", line: JSON.stringify({ id: 1, method: "turn/start", params: {
        model: "recorded-model-secret", sandboxPolicy: { type: "recorded-policy-secret" },
      } }) },
      { kind: "out", seq: 1, t: 0, lane: "root", line: '{"id":1,"result":{}}' },
    ], 0, "/a", "/b", undefined, undefined, undefined, "codex");
    const rpc = new CodexRpcClient(child.stdin, child.stdout);
    try {
      const failure = await rpc.sendRequest("turn/start", {
        model: "runtime-model-secret", sandboxPolicy: { type: "runtime-policy-secret" },
      }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(CodexRpcResponseError);
      expect((failure as CodexRpcResponseError).code).toBe(-32602);
      expect((failure as Error).message).toContain("turn/start");
      expect((failure as Error).message).toContain("params.model");
      expect((failure as Error).message).toContain("params.sandboxPolicy.type");
      expect((failure as Error).message).not.toMatch(/recorded-model|recorded-policy|runtime-model|runtime-policy/);
      expect(child.signalCode).toBeNull();
      expect(child.exitCode).toBeNull();
    } finally { rpc.dispose(); child.kill("SIGTERM"); }
  });
  it("refuses a request the recording never made at that point and still answers the recorded one", async () => {
    const child = new ReplayChild([
      { kind: "in", seq: 0, t: 0, lane: "root", line: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "account/rateLimits/read", params: {} }) },
      { kind: "out", seq: 1, t: 0, lane: "root", line: '{"id":1,"result":{"rateLimits":null}}' },
      { kind: "out", seq: 2, t: 0, lane: "root", line: '{"method":"turn/completed","params":{}}' },
    ], 0, "/a", "/b", undefined, undefined, undefined, "codex");
    const output: Record<string, unknown>[] = [];
    child.stdout.on("data", (chunk) => output.push(JSON.parse(String(chunk))));
    try {
      // Both requests arrive in one write, as when a client read lands beside the adapter's own request.
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 9, method: "thread/goal/get", params: { threadId: "t" } }) + "\n"
        + JSON.stringify({ jsonrpc: "2.0", id: 4, method: "account/rateLimits/read", params: {} }) + "\n");
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(output).toEqual([
        { id: 9, error: expect.objectContaining({ code: -32602, message: expect.stringContaining("account/rateLimits/read") }) },
        { id: 4, result: { rateLimits: null } },
        { method: "turn/completed", params: {} },
      ]);
    } finally { child.kill("SIGTERM"); }
  });

  it("refuses a client read that lands while the recording waits for a reply, or after its last input, without ending the process", async () => {
    const child = new ReplayChild([
      { kind: "in", seq: 0, t: 0, lane: "root", line: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "account/rateLimits/read", params: {} }) },
      { kind: "out", seq: 1, t: 0, lane: "root", line: '{"id":1,"result":{"rateLimits":null}}' },
      // The next recorded input answers a server request, so it is not an adapter request.
      { kind: "in", seq: 2, t: 1, lane: "root", line: JSON.stringify({ jsonrpc: "2.0", id: 0, result: { decision: "accept" } }) },
    ], 0, "/a", "/b", undefined, undefined, undefined, "codex");
    const rpc = new CodexRpcClient(child.stdin, child.stdout);
    const goal = () => rpc.sendRequest("thread/goal/get", { threadId: "t" }).catch((error: unknown) => error);
    try {
      await rpc.sendRequest("account/rateLimits/read", {});
      const whileWaiting = await goal();
      expect(whileWaiting).toBeInstanceOf(CodexRpcResponseError);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 0, result: { decision: "accept" } }) + "\n");
      const afterLastInput = await goal();
      expect(afterLastInput).toBeInstanceOf(CodexRpcResponseError);
      expect((afterLastInput as Error).message).toContain("thread/goal/get");
      expect(child.exitCode).toBeNull();
      expect(child.signalCode).toBeNull();
    } finally { rpc.dispose(); child.kill("SIGTERM"); }
  });
  it("ignores locally regenerated turn instructions while comparing the model prompt and effort", () => {
    const ids = new CodexRpcCorrelator();
    const expected = { id: 1, method: "turn/start", params: { threadId: "thread", model: "model", effort: "low", input: [{ type: "text", text: "Run the fixture" }] } };
    const actual = { ...expected, id: 7, params: { ...expected.params, additionalContext: { instructions: "Local installation instructions" } } };
    expect(() => ids.accept(JSON.stringify(expected), JSON.stringify(actual), "/a", "/b")).not.toThrow();
    for (const params of [{ ...actual.params, effort: "high" }, { ...actual.params, input: [{ type: "text", text: "Different prompt" }] }]) {
      expect(() => ids.accept(JSON.stringify(expected), JSON.stringify({ ...actual, params }), "/a", "/b")).toThrow();
    }
    expect(JSON.parse(ids.output('{"id":1,"result":{"turn":{"id":"turn"}}}', "/a", "/b"))).toEqual({ id: 7, result: { turn: { id: "turn" } } });
  });

  it("completes translated native spawns from wait states and reverses only agentsStates keys", async () => {
    const spawn = { jsonrpc: "2.0", method: "item/completed", params: { threadId: "parent", item: {
      type: "collabAgentToolCall", id: "spawn", tool: "spawnAgent", receiverThreadIds: ["child"],
    } } };
    const wait = { jsonrpc: "2.0", method: "item/completed", params: { threadId: "parent", item: {
      type: "collabAgentToolCall", id: "wait", tool: "wait", agentsStates: {
        child: { status: "completed", message: "child done" },
        "state-only": { status: "running" },
      }, metadata: { child: "child" },
    } } };
    const identities = new ReplayNativeIdentities([spawn, wait].map((message, seq) => ({
      kind: "out", seq, t: 0, lane: "root", line: JSON.stringify(message),
    })), new Map());
    const translatedSpawn = identities.output(spawn) as typeof spawn;
    const translatedWait = identities.output(wait) as typeof wait;
    const child = translatedSpawn.params.item.receiverThreadIds[0]!;
    expect(child).not.toBe("child");
    expect(Object.keys(translatedWait.params.item.agentsStates)).toContain(child);
    expect(Object.keys(translatedWait.params.item.agentsStates)).not.toContain("state-only");
    expect(translatedWait.params.item.metadata).toEqual({ child: "child" });
    expect(identities.input(translatedSpawn)).toEqual(spawn);
    expect(identities.input(translatedWait)).toEqual(wait);
    const mapper = new CodexEventMapper("runtime-thread", translatedSpawn.params.threadId);
    await mapper.mapNotification({ ...translatedSpawn, method: "item/started" });
    await mapper.mapNotification(translatedSpawn);
    const completed = (await mapper.mapNotification(translatedWait)).map((event) => event.event);
    expect(completed).toEqual([{
      type: "toolResult", threadId: "runtime-thread", toolCallId: translatedSpawn.params.item.id, output: "child done", isError: false,
    }]);
  });

  it("maps repeated adapter methods by ordinal, including zero ids and error responses", () => {
    const ids = new CodexRpcCorrelator();
    ids.accept('{"id":1,"method":"thread/read","params":{"cwd":"C:\\\\recorded"}}',
      '{"id":0,"method":"thread/read","params":{"cwd":"/runtime"}}', "C:\\recorded", "/runtime");
    ids.accept('{"id":2,"method":"thread/read","params":{}}', '{"id":7,"method":"thread/read","params":{}}', "/recorded", "/runtime");
    expect(JSON.parse(ids.output('{"id":2,"error":{"code":-1}}', "/recorded", "/runtime"))).toEqual({ id: 7, error: { code: -1 } });
    expect(JSON.parse(ids.output('{"id":1,"result":{"cwd":"C:\\\\recorded"}}', "C:\\recorded", "/runtime"))).toEqual({ id: 0, result: { cwd: "/runtime" } });
  });

  it.each(["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/tool/requestUserInput"])("keeps server %s ids and gates output on the real adapter reply", async (method) => {
    const request = { id: 12, method, params: { threadId: "native-thread" } };
    const reply = { id: 12, result: { decision: "accept" } };
    const child = new ReplayChild([
      { kind: "out", seq: 0, t: 0, lane: "root", line: JSON.stringify(request) },
      { kind: "in", seq: 1, t: 0, lane: "root", line: JSON.stringify(reply) },
      { kind: "out", seq: 2, t: 0, lane: "root", line: '{"method":"turn/completed","params":{}}' },
      { kind: "exit", seq: 3, t: 0, lane: "root", code: 0, signal: null },
    ], 0, "/recorded", "/runtime", undefined, undefined, undefined, "codex");
    const output: unknown[] = [];
    child.stdout.on("data", (chunk) => output.push(JSON.parse(String(chunk))));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(output).toEqual([request]);
    const exited = NodeEvents.once(child, "exit");
    child.stdin.write(JSON.stringify(reply) + "\n");
    expect(await exited).toEqual([0, null]);
    expect(output).toEqual([request, { method: "turn/completed", params: {} }]);
  });

  it.each(['{"id":13,"result":{"decision":"synthetic-secret"}}', 'synthetic-secret: invalid JSON'])("fails divergent input without exposing wire content: %s", async (input) => {
    const ids = new CodexRpcCorrelator();
    for (const actual of [
      { id: 4, method: "turn/interrupt", params: {} },
      { id: 4, method: "turn/start", params: { secret: "synthetic-secret" } },
    ]) {
      expect(() => ids.accept('{"id":1,"method":"turn/start","params":{}}', JSON.stringify(actual), "/a", "/b"))
        .toThrow(/diverged/);
    }
    expect(() => ids.output('{"id":"synthetic-secret","result":{}}', "/a", "/b"))
      .toThrow("Replay Codex response has no matching request");
    const child = new ReplayChild([
      { kind: "in", seq: 0, t: 0, lane: "root", line: '{"id":12,"result":{"decision":"accept"}}' },
      { kind: "out", seq: 1, t: 0, lane: "root", line: '{"method":"must-stay-hidden"}' },
    ], 0, "/a", "/b", undefined, undefined, undefined, "codex");
    const output: string[] = [];
    child.stdout.on("data", (chunk) => output.push(String(chunk)));
    const failure = NodeEvents.once(child.stdin, "error");
    const exited = NodeEvents.once(child, "exit");
    child.stdin.write(input + "\n");
    expect(await exited).toEqual([null, "SIGTERM"]);
    const [error] = await failure;
    expect(error.message).toContain("diverged");
    expect(error.message).not.toContain("synthetic-secret");
    expect(output).toEqual([]);
  });
});
