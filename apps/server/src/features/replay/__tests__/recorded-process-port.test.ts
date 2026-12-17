import { describe, expect, it, vi } from "vitest";
import { RecordedProcessPort, ReplayLaunchForbidden, restoreFixturePaths } from "../provider-recording.js";
import * as NodeHTTP from "node:http";
import * as NodeEvents from "node:events";
import type { StdioChild } from "@mcode/providers";
import type { ProviderRecordingEntry, ProviderRecordingHeader } from "@mcode/contracts/models/provider-recording";

function port() {
  return new RecordedProcessPort({ header: { v: 1, id: "text", appRevision: "abc", wallStart: "2026-12-16T00:00:00Z",
    complete: true, rootThread: "old", projectRoot: "/old", providers: [{ id: "claude", cliVersion: "2", sdkVersion: "0.3" }] }, entries: [
    { kind: "spawn", seq: 0, t: 0, lane: "session", provider: "claude", purpose: "session", argvShape: [] },
    { kind: "out", seq: 1, t: 0, lane: "session", line: '{"type":"text","text":"Recorded prose"}' },
  ] }, "/new");
}

describe("replay launch guard", () => {
  it.each(["thread_send", "thread_stop", "thread_launch", "workspace_search"])("rejects recorded %s before issuing HTTP", async (tool) => {
    const fetch = vi.spyOn(globalThis, "fetch");
    const recording: { header: ProviderRecordingHeader; entries: ProviderRecordingEntry[] } = {
      header: { v: 1, id: "foreign", appRevision: "test", wallStart: "2026-12-16T00:00:00Z",
        complete: true, rootThread: "root", projectRoot: "/old", providers: [] },
      entries: [
        { kind: "spawn", seq: 0, t: 0, lane: "root", provider: "claude", purpose: "session", argvShape: [] },
        { kind: "mcp", seq: 1, t: 0, tEnd: 0, lane: "root", tool, callId: "foreign", args: { threadId: "unrelated" }, resultIds: {} },
        { kind: "exit", seq: 2, t: 0, lane: "root", code: 0, signal: null },
      ],
    };
    try {
      expect(() => new RecordedProcessPort(recording, "/runtime")).toThrow("Replay divergence: MCP tool is outside the recorded family allowlist");
      expect(fetch.mock.calls).toEqual([]);
    } finally { fetch.mockRestore(); }
  });
  it("answers a legacy Codex version probe from its matching initialize response only", async () => {
    const header: ProviderRecordingHeader = { v: 1, id: "version", appRevision: "test", wallStart: "2026-12-16T00:00:00Z",
      complete: true, rootThread: "old", projectRoot: "/old", providers: [] };
    const entries: ProviderRecordingEntry[] = [
      { kind: "spawn", seq: 0, t: 0, lane: "codex", provider: "codex", purpose: "session", argvShape: [] },
      { kind: "in", seq: 1, t: 0, lane: "codex", line: '{"id":7,"method":"initialize"}' },
      { kind: "out", seq: 2, t: 0, lane: "codex", line: '{"id":8,"result":{"userAgent":"wrong/9.9.9"}}' },
      { kind: "out", seq: 3, t: 0, lane: "codex", line: '{"id":7,"result":{"userAgent":"T3 Code/0.178.0 (Windows)"}}' },
    ];
    const probe = { command: "codex", args: ["--version"], timeout: 100 };
    await expect(new RecordedProcessPort({ header, entries }, "/new").run(probe))
      .resolves.toEqual({ stdout: "codex-cli 0.178.0", stderr: "" });
    await expect(new RecordedProcessPort({ header, entries: entries.slice(0, 3) }, "/new").run(probe))
      .rejects.toBeInstanceOf(ReplayLaunchForbidden);
  });

  it.each(["claude", "codex"])("isolates repeated %s native identities and accepts translated approval replies", async (provider) => {
    const header: ProviderRecordingHeader = { v: 1, id: "repeat", appRevision: "test", wallStart: "2026-12-16T00:00:00Z",
      complete: true, rootThread: "old-root", projectRoot: "/old", providers: [] };
    const output = { type: "approval", item: { id: "call-original", parentItemId: "parent-original" },
      session_id: "session-original", threadId: "native-thread", turnId: "native-turn",
      receiverThreadIds: ["child-original"], reference: "call-original", text: "Keep call-original inside prose",
      models: [{ id: "model-original" }], toolInput: { modelId: "model-original", id: "ORDER-123", query: "ORDER-123", itemId: "call-original" },
      content: [{ type: "text", text: "ORDER-123" }, { type: "tool_use", id: "ORDER-123", input: { id: "ORDER-123", query: "ORDER-123" } }] };
    const reply = provider === "claude"
      ? { type: "control_response", response: { request_id: "approval-original", tool_use_id: "call-original" } }
      : { id: 42, result: { itemId: "call-original" } };
    const entries: ProviderRecordingEntry[] = [
      { kind: "spawn", seq: 0, t: 0, lane: "root", thread: "old-root", provider, purpose: "session", argvShape: [] },
      { kind: "out", seq: 1, t: 0, lane: "root", line: JSON.stringify(output) },
      { kind: "in", seq: 2, t: 0, lane: "root", line: JSON.stringify(reply) },
      { kind: "out", seq: 3, t: 0, lane: "root", line: '{"type":"text","text":"Done"}' },
      { kind: "exit", seq: 4, t: 0, lane: "root", code: 0, signal: null },
    ];
    const plays: typeof output[] = [];
    for (const threadId of ["play-one", "play-two"]) {
      const processes = new RecordedProcessPort({ header, entries }, "/new");
      const child = processes.spawnStdio({ command: "never", args: [], provider, purpose: "session", threadId });
      const lines: Record<string, unknown>[] = [];
      const done = NodeEvents.once(child, "exit");
      child.stdout.on("data", (chunk: Buffer) => {
        const message = JSON.parse(String(chunk));
        lines.push(message);
        if (lines.length === 1) {
          plays.push(message);
          const translated = provider === "claude"
            ? { type: "control_response", response: { request_id: "approval-original", tool_use_id: message.item.id } }
            : { id: 42, result: { itemId: message.item.id } };
          child.stdin.write(JSON.stringify(translated) + "\n");
        }
      });
      await done;
      expect(child.exitCode).toBe(0);
      expect(lines[1]).toEqual({ type: "text", text: "Done" });
    }
    const ids = (play: typeof output) => [play.item.id, play.item.parentItemId, play.session_id, play.threadId, play.turnId, ...play.receiverThreadIds];
    expect(ids(plays[0]!)).toHaveLength(6);
    expect(ids(plays[0]!).every((id) => !ids(output).includes(id) && !ids(plays[1]!).includes(id))).toBe(true);
    for (const play of plays) {
      expect(play).toEqual({ type: "approval", item: { id: play.item.id, parentItemId: play.item.parentItemId },
        session_id: play.session_id, threadId: play.threadId, turnId: play.turnId,
        receiverThreadIds: play.receiverThreadIds, reference: "call-original", text: "Keep call-original inside prose",
        models: [{ id: "model-original" }], toolInput: output.toolInput,
        content: [{ type: "text", text: "ORDER-123" }, { type: "tool_use", id: play.content[1]!.id, input: { id: "ORDER-123", query: "ORDER-123" } }] });
      expect(play.content[1]!.id).not.toBe("ORDER-123");
    }
    expect(plays[0]!.content[1]!.id).not.toBe(plays[1]!.content[1]!.id);
  });

  it.each(["claude", "codex"])("binds early %s children through task identities instead of spawn order, using the real HTTP endpoint", async (provider) => {
    const header: ProviderRecordingHeader = { v: 1, id: "children", appRevision: "test", wallStart: "2026-12-16T00:00:00Z",
      complete: true, rootThread: "old-root", projectRoot: "/old", providers: [] };
    const entries: ProviderRecordingEntry[] = [
      { kind: "spawn", seq: 0, t: 0, lane: "root", thread: "old-root", provider, purpose: "session", argvShape: [] },
      { kind: "mcp", seq: 1, t: 0, tEnd: 0, lane: "root", tool: "delegate_task", callId: "first", args: { prompt: "/old/first" }, resultIds: { taskId: "old-first" } },
      { kind: "mcp", seq: 2, t: 0, tEnd: 0, lane: "root", tool: "delegate_task", callId: "second", args: { prompt: "/old/second" }, resultIds: { taskId: "old-second" } },
      { kind: "out", seq: 3, t: 0, lane: "root", line: '{"type":"text","text":"delegated"}' },
      ...["first", "second"].flatMap((name, index): ProviderRecordingEntry[] => [
        { kind: "spawn", seq: 4 + index * 3, t: 0, lane: name, thread: `old-${name}-thread`, taskId: `old-${name}`, provider, purpose: "session", argvShape: [] },
        { kind: "in", seq: 5 + index * 3, t: 0, lane: name, line: provider === "claude" ? '{"type":"user","text":"buffered"}' : '{"method":"buffered"}' },
        { kind: "out", seq: 6 + index * 3, t: 0, lane: name, line: JSON.stringify({ type: "text", text: name }) },
      ]),
    ];
    const responses = new Map<string, NodeHTTP.ServerResponse>();
    const arrived = Promise.withResolvers<void>();
    const calls: unknown[] = [];
    const server = NodeHTTP.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += String(chunk); });
      req.on("end", () => {
        const call = JSON.parse(body);
        calls.push({ authorization: req.headers.authorization, ...call });
        responses.set(call.id, res);
        if (responses.size === 2) arrived.resolve();
      });
    });
    server.listen(0, "127.0.0.1");
    await NodeEvents.once(server, "listening");
    const address = server.address() as { port: number };
    const url = `http://127.0.0.1:${address.port}/`;
    const args = provider === "claude" ? ["--mcp-config", JSON.stringify({ mcpServers: { mcode: { url, headers: { Authorization: "Bearer runtime-only" } } } })]
      : ["-c", `mcp_servers.mcode.url=${JSON.stringify(url)}`, "-c", 'mcp_servers.mcode.bearer_token_env_var="REPLAY_TEST_TOKEN"'];
    const env = { REPLAY_TEST_TOKEN: "runtime-only" };
    const processes = new RecordedProcessPort({ header, entries }, "/new", (thread) => `${thread.replace("-thread", "")}-task`);
    const children: StdioChild[] = [];
    try {
      const parent = processes.spawnStdio({ command: "never", args, env, provider, purpose: "session", threadId: "new-root" });
      children.push(parent);
      const output: string[] = [];
      const childOutputs: Record<string, string[]> = {};
      const finished = Promise.withResolvers<void>();
      const collect = (chunk: Buffer) => { output.push(JSON.parse(String(chunk)).text); if (output.length === 3) finished.resolve(); };
      parent.stdout.on("data", collect);
      await arrived.promise;
      for (const name of ["second", "first"]) {
        const child = processes.spawnStdio({ command: "never", args, env, provider, purpose: "session", threadId: `${name}-thread` });
        children.push(child);
        childOutputs[name] = [];
        child.stdout.on("data", (chunk: Buffer) => {
          childOutputs[name]!.push(JSON.parse(String(chunk)).text);
          collect(chunk);
        });
        child.stdin.write((provider === "claude" ? '{"type":"user","text":"buffered"}' : '{"method":"buffered"}') + "\n");
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(output).toEqual([]);
      for (const name of ["first", "second"]) {
        const response = responses.get(name)!;
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify({ jsonrpc: "2.0", id: name, result: { content: [], structuredContent: { taskId: `${name}-task` } } }));
      }
      await finished.promise;
      expect(output.sort()).toEqual(["delegated", "first", "second"]);
      expect(childOutputs).toEqual({ second: ["second"], first: ["first"] });
      expect(calls).toEqual(["first", "second"].map((name) => ({ authorization: "Bearer runtime-only", jsonrpc: "2.0", id: name,
        method: "tools/call", params: { name: "delegate_task", arguments: { prompt: `/new/${name}` } } })));
      const unknown = processes.spawnStdio({ command: "never", args, env, provider, purpose: "session", threadId: "unknown" });
      expect(unknown.exitCode).toBe(1);
      expect(await new Promise<string>((resolve) => unknown.stderr.once("data", (chunk) => resolve(String(chunk))))).toContain("unrecorded launch");
    } finally {
      for (const child of children) child.kill("SIGTERM");
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  it("fails an unrecorded child at once while a recorded thread_wait is still in flight", async () => {
    const header: ProviderRecordingHeader = { v: 1, id: "wait", appRevision: "test", wallStart: "2026-12-16T00:00:00Z",
      complete: true, rootThread: "old-root", projectRoot: "/old", providers: [] };
    const entries: ProviderRecordingEntry[] = [
      { kind: "spawn", seq: 0, t: 0, lane: "root", thread: "old-root", provider: "claude", purpose: "session", argvShape: [] },
      { kind: "mcp", seq: 1, t: 0, tEnd: 0, lane: "root", tool: "thread_wait", callId: "wait", args: { threadIds: ["old-root"], timeoutSeconds: 1800 }, resultIds: {} },
      { kind: "out", seq: 2, t: 0, lane: "root", line: '{"type":"text","text":"waited"}' },
    ];
    const held: NodeHTTP.ServerResponse[] = [];
    const arrived = Promise.withResolvers<void>();
    const server = NodeHTTP.createServer((req, res) => {
      req.resume();
      req.on("end", () => { held.push(res); arrived.resolve(); });
    });
    server.listen(0, "127.0.0.1");
    await NodeEvents.once(server, "listening");
    const address = server.address() as { port: number };
    const args = ["--mcp-config", JSON.stringify({ mcpServers: { mcode: { url: `http://127.0.0.1:${address.port}/`, headers: {} } } })];
    const processes = new RecordedProcessPort({ header, entries }, "/new");
    const children: StdioChild[] = [];
    try {
      children.push(processes.spawnStdio({ command: "never", args, provider: "claude", purpose: "session", threadId: "new-root" }));
      await arrived.promise;
      const stray = processes.spawnStdio({ command: "never", args, provider: "claude", purpose: "session", threadId: "stray" });
      children.push(stray);
      // The wait is still held open by the server, so only an immediate failure can produce this.
      expect(await new Promise<string>((resolve) => stray.stderr.once("data", (chunk) => resolve(String(chunk))))).toContain("unrecorded launch");
      expect(stray.exitCode).toBe(1);
    } finally {
      for (const child of children) child.kill("SIGTERM");
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("plays the recorded lane and rejects its exhaustion, auxiliary launches and other providers", async () => {
    const processes = port();
    const child = processes.spawnStdio({ command: "never-execute", args: [], provider: "claude", purpose: "session" });
    const output = new Promise<string>((resolve) => child.stdout.once("data", (chunk) => resolve(String(chunk))));
    expect(JSON.parse(await output)).toEqual({ type: "text", text: "Recorded prose" });
    expect(() => processes.spawnStdio({ command: "claude", args: [], provider: "claude", purpose: "session" })).toThrow(ReplayLaunchForbidden);
    expect(() => processes.spawnStdio({ command: "claude", args: [], provider: "claude", purpose: "completion" })).toThrow(ReplayLaunchForbidden);
    expect(() => processes.spawnStdio({ command: "codex", args: [], provider: "codex", purpose: "session" })).toThrow(ReplayLaunchForbidden);
    child.kill("SIGTERM");
  });

  it("rejects missing probes and interactive processes before a host launcher can be reached", async () => {
    const processes = port();
    await expect(processes.run({ command: "claude", args: ["--version"], timeout: 100 })).rejects.toBeInstanceOf(ReplayLaunchForbidden);
    expect(() => processes.open({ command: "codex", args: [], timeout: 100 }, {})).toThrow(ReplayLaunchForbidden);
    expect(() => processes.attach(123, "provider")).toThrow(ReplayLaunchForbidden);
    await expect(processes.terminateTree(123)).rejects.toBeInstanceOf(ReplayLaunchForbidden);
  });
});

describe("restoreFixturePaths", () => {
  const root = "C:\\work\\replay";
  const fixtures = "C:/work/replay/.fixture-paths/";

  it("gives a recorded shell executable the program name its flags show, so the command reads by its program", () => {
    expect(restoreFixturePaths('"$ABSOLUTE_PATH_a8c5340b2ae4" -Command "Set-Content x"', root))
      .toBe(`"${fixtures}a8c5340b2ae4/powershell.exe" -Command "Set-Content x"`);
    expect(restoreFixturePaths('$ABSOLUTE_PATH_b9c68f634078 -lc "ls"', root)).toBe(`${fixtures}b9c68f634078/sh -lc "ls"`);
  });

  it("leaves a path that is not the command's program as a plain inert path", () => {
    expect(restoreFixturePaths('cat $ABSOLUTE_PATH_a8c5340b2ae4 -n', root)).toBe(`cat ${fixtures}a8c5340b2ae4 -n`);
    expect(restoreFixturePaths("$ABSOLUTE_PATH_a8c5340b2ae4", root)).toBe(`${fixtures}a8c5340b2ae4`);
    expect(restoreFixturePaths('"$ABSOLUTE_PATH_a8c5340b2ae4" --version', root)).toBe(`"${fixtures}a8c5340b2ae4" --version`);
  });
});
