import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { Effect, Exit, Scope } from "effect";
import { runBoundary } from "@mcode/shared/effect";
import { query } from "@anthropic-ai/claude-agent-sdk";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeEvents from "node:events";
import * as NodeChildProcess from "node:child_process";
import * as NodeStream from "node:stream";
import type { SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import { logger } from "@mcode/shared";
import { ProcessCommandError } from "@mcode/shared/node/process-command-error";
import { diag, parseDiagLine } from "@mcode/shared/diagnostics";
import { acquireClaudeProcess, ClaudeOwnedProcess } from "../claude-process.js";
import { CanonicalLiveEventPublisher } from "../../canonical-live-event-publisher.js";
import { ProviderRuntimeEventSchema, providerRuntimeEvent } from "@mcode/contracts/events/provider-runtime-event";

const scopes: Scope.Closeable[] = [];
afterEach(async () => {
  await Promise.all(scopes.splice(0).map((scope) => runBoundary(Scope.close(scope, Exit.void))));
});

async function scopedProcess(create: Parameters<typeof acquireClaudeProcess>[0]) {
  const scope = Scope.makeUnsafe();
  scopes.push(scope);
  return runBoundary(acquireClaudeProcess(create).pipe(Scope.provide(scope)));
}

it("closing the query scope releases its output signal and joins its captured child", async () => {
  let child: SpawnedProcess | undefined;
  let signal: AbortSignal | undefined;
  const terminated: number[] = [];
  await runBoundary(Effect.scoped(Effect.gen(function* () {
    const owned = yield* acquireClaudeProcess((resources) => {
      signal = resources.outputRelease.signal;
      return new ClaudeOwnedProcess({
        spawnStdio: (options) => NodeChildProcess.spawn(options.command, [...options.args], { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] }),
        attach: () => {},
        terminateTree: async (pid) => {
          terminated.push(pid);
          assert(child);
          const exited = NodeEvents.once(child, "exit");
          child.stdin.end();
          await exited;
        },
      }, "scoped process", () => {}, undefined, async () => {}, resources);
    });
    child = owned.spawn({ command: process.execPath, args: ["-e", "process.stdin.resume()"], cwd: process.cwd(), env: process.env });
    expect(signal?.aborted).toBe(false);
  })));
  assert(child);
  expect(terminated).toEqual([child.pid]);
  expect(child.exitCode).toBe(0);
  expect(signal?.aborted).toBe(true);
});

describe("ClaudeOwnedProcess diagnostics", () => {
  it("retires a transport without a PID and fences a late transport without terminating a host process", async () => {
    const signals: NodeJS.Signals[] = [];
    const children: NodeEvents.EventEmitter[] = [];
    const owned = await scopedProcess((resources) => new ClaudeOwnedProcess({
      spawnStdio: () => {
        const stdout = new NodeStream.PassThrough();
        const child = Object.assign(new NodeEvents.EventEmitter(), {
          stdout, stderr: new NodeStream.PassThrough(), stdin: new NodeStream.PassThrough(),
          exitCode: null, signalCode: null, killed: false,
          kill: (signal: NodeJS.Signals) => { signals.push(signal); stdout.end(); child.emit("exit", null, signal); return true; },
        });
        children.push(child);
        return child;
      },
      attach: () => { throw new Error("A replay transport cannot attach a PID"); },
      terminateTree: async () => { throw new Error("A replay transport cannot terminate a host process"); },
    }, "replay", () => {}, undefined, async () => {}, resources));
    const options = { command: "never-run", args: [], cwd: "/fixture", env: {} };
    owned.spawn(options);
    await owned.retire();
    owned.spawn(options);
    expect(signals).toEqual(["SIGTERM", "SIGTERM"]);
    expect(children).toHaveLength(2);
  });

  it.each([false, true])("logs process command diagnostics on retirement failure (wrapped: %s)", async (wrapped) => {
    const stderr = `Access denied\nAuthorization: Bearer sk-test-SENTINEL123456\n${"x".repeat(3_000)}\nSTDERR_TAIL`;
    const message = `Command failed: powershell.exe -Command "Write-Error 'token=summary-SENTINEL123456'"\n${stderr}`;
    const commandError = ProcessCommandError.fromExecFileError(Object.assign(new Error(message), {
      code: 5,
      signal: null,
      killed: false,
      stderr,
    }));
    const failure = wrapped ? new Error(`termination failed: ${message}`, { cause: commandError }) : commandError;
    const logError = vi.spyOn(logger, "error").mockImplementation(() => logger);
    const owned = await scopedProcess((resources) => new ClaudeOwnedProcess({
      spawnStdio: (options) => NodeChildProcess.spawn(options.command, [...options.args], { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] }),
      attach: () => undefined,
      terminateTree: async () => { throw failure; },
    }, "test process", () => undefined, undefined, async () => {}, resources));
    let child: SpawnedProcess | undefined;
    try {
      child = owned.spawn({
        command: process.execPath,
        args: ["-e", "process.stdin.resume()"],
        cwd: process.cwd(),
        env: process.env,
      });
      await expect(owned.retire()).rejects.toBe(failure);
      expect(commandError.message).toBe(message);
      const logged = JSON.stringify(logError.mock.calls);
      expect.soft(logged.includes("SENTINEL123456"), "log contains a secret").toBe(false);
      expect.soft(logged.includes("STDERR_TAIL"), "log contains the stderr tail").toBe(false);
      const call: readonly unknown[] = logError.mock.lastCall ?? [];
      expect(call[0]).toBe("Claude owned process retirement failed");
      const record = call[1];
      expect(record).toMatchObject({
        pid: child.pid,
        error: expect.stringMatching(/^Command failed:/),
        exitCode: 5,
        signal: null,
        timedOut: false,
        stderrExcerpt: expect.stringMatching(/^Access denied/),
      });
      assert(typeof record === "object" && record !== null && "stderrExcerpt" in record);
      assert(typeof record.stderrExcerpt === "string");
      expect(Buffer.byteLength(record.stderrExcerpt)).toBeLessThanOrEqual(2_048);
    } finally {
      logError.mockRestore();
      if (child && child.exitCode === null && child.signalCode == null) {
        const exited = NodeEvents.once(child, "exit");
        child.stdin.end();
        await exited;
      }
    }
  });

  it("holds the real SDK stdout pipe and drains all 1500 messages in order", async () => {
    const held = Promise.withResolvers<void>();
    let finishedWriting = false;
    let started = false;
    const indices: number[] = [];
    const route = { threadId: "test-thread", turnId: "turn", executionId: "00000000-0000-4000-8000-000000000001", deliveryAttempt: 1 };
    const publisher = new CanonicalLiveEventPublisher("unbounded", "claude", { submit: async (batch) => {
      await held.promise;
      for (const draft of batch.events) {
        if (draft.payload.type !== "item.recorded") throw new Error("Expected saved runtime event");
        const runtime = ProviderRuntimeEventSchema().parse(draft.payload.item.payload.runtimeEvent);
        if (runtime.event.type === "textDelta") indices.push(Number(runtime.event.delta));
      }
      return { commit: { outcome: "accepted", acceptedThrough: 1, eventCount: 1,
        progressPosition: { epoch: route.executionId, sequence: 1 } }, delivery: { ingress: "not-required" } };
    } });
    let pulled = 0;
    const owned = await scopedProcess((resources) => new ClaudeOwnedProcess({ spawnStdio: (options) => NodeChildProcess.spawn(options.command, [...options.args], { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] }), attach: () => undefined, terminateTree: async () => {} },
      "fake CLI", (chunk) => { started ||= chunk.includes("started"); finishedWriting ||= chunk.includes("finished"); },
      undefined, (signal) => publisher.waitForCapacity(route.threadId, signal), resources));
    const script = `const {once}=require('node:events');
      process.stderr.write('started');
      const write=async()=>{ for(let i=0;i<1500;i++) {
        const line=JSON.stringify({type:'stream_event',event:{type:'content_block_delta',index:i,delta:{type:'text_delta',text:'x'.repeat(2048)}}})+'\\n';
        if(!process.stdout.write(line)) await once(process.stdout,'drain');
      } process.stderr.write('finished'); };
      require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
        const m=JSON.parse(line); if(m.type==='control_request') { process.stdout.write(JSON.stringify({type:'control_response',response:{subtype:'success',request_id:m.request_id,response:{}}})+'\\n'); setImmediate(write); }
      });`;
    const sdk = query({ prompt: "test", options: { spawnClaudeCodeProcess: (options) => owned.spawn({ ...options,
      command: process.execPath, args: ["-e", script] }) } });
    const heapBefore = process.memoryUsage().heapUsed;
    const consuming = (async () => {
      for await (const message of sdk) {
        if (message.type !== "stream_event" || message.event.type !== "content_block_delta") continue;
        publisher.publish(route, providerRuntimeEvent({ type: "textDelta", threadId: route.threadId, delta: String(message.event.index) }), []);
        pulled++;
        await publisher.waitForCapacity(route.threadId);
        if (pulled === 1500) break;
      }
    })();
    try {
      await vi.waitFor(() => expect(started && pulled >= 256).toBe(true), { timeout: 10000 });
      await new Promise((resolve) => setTimeout(resolve, 2000));
      expect(finishedWriting).toBe(false);
      expect(process.memoryUsage().heapUsed - heapBefore).toBeLessThan(32 * 1024 * 1024);
      held.resolve();
      await consuming;
      await publisher.waitForExecution(route);
      expect(indices).toEqual(Array.from({ length: 1500 }, (_, index) => index));
    } finally {
      held.resolve();
      sdk.close();
      await Promise.allSettled([consuming]);
      await owned.retire();
    }
  }, 20000);
  it.each(["process-thread", undefined])("records the owned lifetime only with a thread id (%s)", async (threadId) => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "claude-process-"));
    diag.configure({ dir, enabled: true });
    let child: SpawnedProcess | undefined;
    const owned = await scopedProcess((resources) => new ClaudeOwnedProcess({
      spawnStdio: (options) => NodeChildProcess.spawn(options.command, [...options.args], { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] }),
      attach: () => undefined,
      terminateTree: async () => {
        if (!child) throw new Error("Expected captured process");
        const exited = NodeEvents.once(child, "exit");
        child.stdin.end();
        await exited;
      },
    }, "test process", () => undefined, threadId, async () => {}, resources));
    try {
      child = owned.spawn({
        command: process.execPath,
        args: ["-e", "process.stdin.resume()"],
        cwd: process.cwd(),
        env: process.env,
      });
      const pid = child.pid;
      expect(typeof pid).toBe("number");
      await owned.retire();
      diag.flushSync();
      const files = NodeFS.readdirSync(dir, { recursive: true }).filter((file) => typeof file === "string" && file.endsWith(".jsonl"));
      const rows = files.flatMap((file) => NodeFS.readFileSync(NodePath.join(dir, String(file)), "utf8")
        .split("\n").flatMap((line) => parseDiagLine(line) ?? []))
        .filter((row) => row.ch === "claude.process");
      expect(rows.map((row) => ({ th: row.th, d: row.d }))).toEqual(threadId ? [
        { th: "process-thread", d: { step: "spawned", pid } },
        { th: "process-thread", d: { step: "terminating", pid } },
        { th: "process-thread", d: { step: "exited", pid, code: 0, signal: null } },
        { th: "process-thread", d: { step: "terminated", pid, ok: true } },
      ] : []);
    } finally {
      await owned.retire();
      diag.configure({ enabled: false });
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});
