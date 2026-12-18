import { describe, expect, it, vi } from "vitest";
import { ClaudeControlCorrelator, ReplayChild } from "../replay-child.js";
import * as NodeStream from "node:stream";
import * as NodeEvents from "node:events";

describe("Claude replay control ids", () => {
  it("releases early output but holds later output until every preceding MCP completion returns", async () => {
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const child = new ReplayChild([
      { kind: "mcp", seq: 0, t: 0, tEnd: 1000, lane: "root", tool: "thread_wait", callId: "1", args: {}, resultIds: {} },
      { kind: "mcp", seq: 1, t: 0, tEnd: 1000, lane: "root", tool: "thread_wait", callId: "2", args: {}, resultIds: {} },
      { kind: "out", seq: 2, t: 0, lane: "root", line: '{"type":"text","text":"while waiting"}' },
      { kind: "out", seq: 3, t: 2000, lane: "root", line: '{"type":"text","text":"both finished"}' },
      { kind: "exit", seq: 4, t: 2000, lane: "root", code: 0, signal: null },
    ], 0, "/recorded", "/runtime", undefined, (entry) => entry.callId === "1" ? first.promise : second.promise);
    const output: string[] = [];
    child.stdout.on("data", (chunk) => output.push(JSON.parse(String(chunk)).text));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(output).toEqual(["while waiting"]);
    first.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(output).toEqual(["while waiting"]);
    const exited = NodeEvents.once(child, "exit");
    second.resolve();
    expect(await exited).toEqual([0, null]);
    expect(output).toEqual(["while waiting", "both finished"]);
  });

  it("fails a rejected MCP call without releasing its dependent output or leaking credentials", async () => {
    const child = new ReplayChild([
      { kind: "mcp", seq: 0, t: 0, tEnd: 0, lane: "root", tool: "delegate_task", callId: "1", args: {}, resultIds: {} },
      { kind: "out", seq: 1, t: 0, lane: "root", line: '{"type":"text","text":"must stay hidden"}' },
    ], 0, "/recorded", "/runtime", undefined, async () => { throw new Error("synthetic-secret-123"); });
    const output: string[] = [];
    let diagnostic = "";
    child.stdout.on("data", (chunk) => output.push(String(chunk)));
    child.stderr.on("data", (chunk) => { diagnostic += String(chunk); });
    expect(await NodeEvents.once(child, "exit")).toEqual([1, null]);
    expect(output).toEqual([]);
    expect(diagnostic).toContain("unrecorded launch");
    expect(diagnostic).not.toContain("synthetic-secret-123");
  });
  it.each(["can_use_tool", "hook_callback"])("holds tool output until the recorded %s reply arrives, preserving its id", async (subtype) => {
    const request = { type: "control_request", request_id: "cli-id", request: { subtype } };
    const response = { type: "control_response", response: { request_id: "cli-id", subtype: "success", response: { behavior: "allow" } } };
    const child = new ReplayChild([
      { kind: "out", seq: 0, t: 0, lane: "root", line: JSON.stringify(request) },
      { kind: "in", seq: 1, t: 0, lane: "root", line: JSON.stringify(response) },
      { kind: "out", seq: 2, t: 0, lane: "root", line: '{"type":"tool_result","content":"file created"}' },
      { kind: "exit", seq: 3, t: 0, lane: "root", code: 0, signal: null },
    ], 0, "/recorded", "/runtime");
    const output: unknown[] = [];
    child.stdout.on("data", (chunk) => output.push(JSON.parse(String(chunk))));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(output).toEqual([request]);
    const exited = NodeEvents.once(child, "exit");
    child.stdin.write(JSON.stringify(response) + "\n");
    expect(await exited).toEqual([0, null]);
    expect(output).toEqual([request, { type: "tool_result", content: "file created" }]);
  });

  it("fails a divergent approval answer without leaking the answer", async () => {
    const child = new ReplayChild([
      { kind: "in", seq: 0, t: 0, lane: "root", line: '{"type":"control_response","response":{"request_id":"cli-id","behavior":"allow"}}' },
      { kind: "out", seq: 1, t: 0, lane: "root", line: '{"type":"tool_result","content":"must stay hidden"}' },
    ], 0, "/recorded", "/runtime");
    const output: string[] = [];
    child.stdout.on("data", (chunk) => output.push(String(chunk)));
    const error = NodeEvents.once(child.stdin, "error");
    const exited = NodeEvents.once(child, "exit");
    child.stdin.write('{"type":"control_response","response":{"request_id":"cli-id","behavior":"deny","message":"synthetic-secret-123"}}\n');
    expect(await exited).toEqual([null, "SIGTERM"]);
    const [failure] = await error;
    expect(failure.message).toMatch(/diverged/);
    expect(failure.message).not.toContain("synthetic-secret-123");
    expect(output).toEqual([]);
  });

  it("cancels scheduled output on abort but preserves output after a stdin half-close", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const child = new ReplayChild([
        { kind: "out", seq: 0, t: 1_000_000, lane: "root", line: '{"type":"text","text":"late"}' },
      ], 0, "/recorded", "/runtime", controller.signal);
      const output: string[] = [];
      child.stdout.on("data", (chunk) => output.push(String(chunk)));
      child.stdin.end();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(1000);
      expect(output).toEqual(['{"type":"text","text":"late"}\n']);
      const pending = new ReplayChild([
        { kind: "out", seq: 0, t: 2_000_000, lane: "root", line: '{"type":"text","text":"must not emit"}' },
      ], 0, "/recorded", "/runtime", controller.signal);
      const cancelledOutput: string[] = [];
      pending.stdout.on("data", (chunk) => cancelledOutput.push(String(chunk)));
      await Promise.resolve();
      const exited = NodeEvents.once(child, "exit");
      controller.abort();
      expect(await exited).toEqual([null, "SIGTERM"]);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(2000);
      expect(cancelledOutput).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it.each(["C:\\recorded\\project", "/recorded/project"])("remaps parsed string values from %s", (root) => {
    const ids = new ClaudeControlCorrelator();
    const message = { type: "system", cwd: root, nested: [{ transcript_path: root + "/session.jsonl" }], uuid: "kept" };
    expect(JSON.parse(ids.output(JSON.stringify(message), root, "/runtime/project"))).toEqual({
      type: "system", cwd: "/runtime/project", nested: [{ transcript_path: "/runtime/project/session.jsonl" }], uuid: "kept",
    });
  });

  it("keeps unexpected input out of stream errors", async () => {
    const child = new ReplayChild([], 0, "/recorded", "/runtime");
    const error = NodeEvents.once(child.stdin, "error");
    child.stdin.write("token=synthetic-secret-123\n");
    const [failure] = await error;
    expect(failure.message).toMatch(/diverged/);
    expect(failure.message).not.toContain("synthetic-secret-123");
    expect(child.signalCode).toBe("SIGTERM");
  });

  it.each(["not-json token=synthetic-secret-123", '{"type":"control_response","response":{"request_id":"token=synthetic-secret-123"}}'])(
    "turns malformed recorded output into a sanitized process failure: %s", async (line) => {
      const child = new ReplayChild([{ kind: "out", seq: 1, t: 1000, lane: "root", line }], 0, "/recorded", "/runtime");
      let diagnostic = "";
      child.stderr.on("data", (chunk) => { diagnostic += String(chunk); });
      const exited = NodeEvents.once(child, "exit");
      expect(await exited).toEqual([1, null]);
      expect(diagnostic).toContain("Replay output");
      expect(diagnostic).not.toContain("synthetic-secret-123");
      expect(child.exitCode).toBe(1);
    },
  );

  it("rewrites replies to the current SDK id without changing CLI hook ids", () => {
    const ids = new ClaudeControlCorrelator();
    ids.accept('{"type":"control_request","request_id":"old-1","request":{"subtype":"initialize"}}',
      '{"type":"control_request","request_id":"new-1","request":{"subtype":"initialize"}}', "/recorded", "/runtime");
    ids.accept('{"type":"control_request","request_id":"old-2","request":{"subtype":"interrupt"}}',
      '{"type":"control_request","request_id":"new-2","request":{"subtype":"interrupt"}}', "/recorded", "/runtime");
    expect(JSON.parse(ids.output('{"type":"control_response","response":{"request_id":"old-2","subtype":"success"}}', "/recorded", "/runtime")))
      .toEqual({ type: "control_response", response: { request_id: "new-2", subtype: "success" } });
    expect(JSON.parse(ids.output('{"type":"control_request","request_id":"hook_0","request":{"subtype":"hook_callback"}}', "/recorded", "/runtime")))
      .toEqual({ type: "control_request", request_id: "hook_0", request: { subtype: "hook_callback" } });
  });

  it("rejects changed request bodies and replies with no bound request", () => {
    const ids = new ClaudeControlCorrelator();
    expect(() => ids.accept('{"type":"control_request","request_id":"a","request":{"subtype":"interrupt"}}',
      '{"type":"control_request","request_id":"b","request":{"subtype":"initialize"}}', "/a", "/b")).toThrow(/diverged/);
    expect(() => ids.output('{"type":"control_response","response":{"request_id":"unknown"}}', "/a", "/b")).toThrow(/Unbound/);
  });

  it("holds stdout until the SDK supplies the preceding recorded input", async () => {
    const child = new ReplayChild([
      { kind: "in", seq: 1, t: 0, lane: "root", line: '{"type":"control_request","request_id":"old","request":{"subtype":"initialize"}}' },
      { kind: "out", seq: 2, t: 0, lane: "root", line: '{"type":"control_response","response":{"request_id":"old","subtype":"success"}}' },
    ], 0, "/recorded", "/runtime");
    Object.assign(child, { stdout: NodeStream.Readable.from(child.stdout) });
    const output: string[] = [];
    child.stdout.on("data", (chunk) => output.push(String(chunk)));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(output).toEqual([]);
    child.stdin.write('{"type":"control_request","request_id":"current","request":{"subtype":"initialize"}}\n');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(output.map((line) => JSON.parse(line))).toEqual([{ type: "control_response", response: { request_id: "current", subtype: "success" } }]);
    child.kill("SIGTERM");
  });

  it("keeps credential-bearing wire URLs out of divergence errors", () => {
    const ids = new ClaudeControlCorrelator();
    const expected = JSON.stringify({ type: "user", url: "http://127.0.0.1/?token=recorded-credential" });
    const actual = JSON.stringify({ type: "user", url: "http://127.0.0.1/?token=runtime-credential" });
    expect(() => ids.accept(expected, actual, "/recorded", "/runtime")).toThrowError(expect.objectContaining({
      message: expect.not.stringMatching(/credential|https?:\/\//),
    }));
  });
});
