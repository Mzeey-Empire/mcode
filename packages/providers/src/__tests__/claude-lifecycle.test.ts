import * as NodeEvents from "node:events";
import { query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { makeBoundaryRunner, runBoundary } from "@mcode/shared/effect";
import { CLAUDE_STATIC_MODELS } from "@mcode/contracts/providers/claude-static-fallback";
import { Clock, Effect, Exit, ManagedRuntime, Scope } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, expect, it, vi } from "vitest";
import { ClaudeLifecycle, makeClaudeLifecycleLayer } from "../claude-lifecycle.js";
import { createClaudeProvider } from "../index.js";
import { completeClaude, runClaudeCommand } from "../private/claude/__tests__/helpers/native-completion.js";
import { ClaudeOwnedProcess } from "../private/claude/claude-process.js";
import { listClaudeModels, resetModelCache } from "../private/claude/list-models.js";
import { fixtureHost } from "../private/claude/__tests__/helpers/provider-fixture.js";

const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query }));
afterEach(() => { query.mockReset(); resetModelCache(); });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function expectGone(pid: number): void {
  let failure: unknown;
  try { process.kill(pid, 0); } catch (error) { failure = error; }
  expect(failure).toHaveProperty("code", "ESRCH");
}

it.each(["session", "completion"] as const)("runtime disposal retires a real live Claude %s query and settles its pending call", async (kind) => {
  const sdk = await vi.importActual<typeof import("@anthropic-ai/claude-agent-sdk")>("@anthropic-ai/claude-agent-sdk");
  const runtime = ManagedRuntime.make(makeClaudeLifecycleLayer());
  const lifecycle = await makeBoundaryRunner(runtime).run(ClaudeLifecycle);
  const started = deferred();
  const controlStarted = deferred();
  const queries: ReturnType<typeof sdkQuery>[] = [];
  const children: ReturnType<NonNullable<Options["spawnClaudeCodeProcess"]>>[] = [];
  const host = fixtureHost({ effect: { runner: lifecycle.runner, claudeLifecycle: lifecycle } });
  host.processes.terminateTree = async (pid) => {
    const child = children.find((candidate) => candidate.pid === pid);
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = NodeEvents.once(child, "exit");
    child.kill();
    await exited;
  };
  const script = `const send=x=>process.stdout.write(JSON.stringify(x)+'\\n');
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      const m=JSON.parse(line);
      if(m.type==='control_request' && m.request.subtype==='initialize') send({type:'control_response',response:{subtype:'success',request_id:m.request_id,response:{}}});
      else if(m.type==='control_request') process.stderr.write('control-pending');
      if(m.type==='user') process.stderr.write('started');
    });setInterval(()=>{},1000);`;
  query.mockImplementation((input: Parameters<typeof sdkQuery>[0]) => {
    const native = sdk.query({ ...input, options: {
    ...input.options,
    spawnClaudeCodeProcess: (options) => {
      const spawn = input.options?.spawnClaudeCodeProcess;
      if (!spawn) throw new Error("Missing captured process hook");
      const child = spawn({ ...options, command: process.execPath, args: ["-e", script] });
      children.push(child);
      child.stderr.on("data", (chunk: Buffer | string) => {
        if (chunk.toString().includes("started")) started.resolve();
        if (chunk.toString().includes("control-pending")) controlStarted.resolve();
      });
      return child;
    },
    } });
    queries.push(native);
    return native;
  });
  const provider = createClaudeProvider({ host, configuration: { cliPath: process.execPath, idleSessionTtlMs: 600_000 }, claude: { skills: { list: async () => [] } } });
  const pending = kind === "completion"
    ? completeClaude(provider, "hello", "claude-sonnet-4-6", process.cwd())
    : runClaudeCommand(provider.sendTurn({ turnId: "turn", turnExecutionId: "11111111-1111-4111-8111-111111111111", sessionId: "mcode-thread", threadId: "thread", workspaceId: "fixture", cwd: process.cwd(), message: "hello", model: "claude-sonnet-4-6", permissionMode: "supervised", interactionMode: "build", providerOptions: {} }));
  const settled = Promise.allSettled([pending]);
  try {
    await started.promise;
    const pid = children[0]?.pid;
    if (pid === undefined) throw new Error("No captured child PID");
    process.kill(pid, 0);
    const native = queries[0];
    if (!native) throw new Error("No live SDK query");
    const controls = kind === "session" ? Promise.allSettled([native.mcpServerStatus()]) : undefined;
    if (controls) await controlStarted.promise;
    await runtime.dispose();
    expect((await settled).map((result) => result.status)).toEqual([kind === "completion" ? "rejected" : "fulfilled"]);
    if (controls) expect((await controls).map((result) => result.status)).toEqual(["rejected"]);
    expectGone(pid);
  } finally {
    await runtime.dispose();
    await runClaudeCommand(provider.shutdown());
    for (const child of children) child.kill();
  }
});

it.each(["timeout", "dispose"] as const)("model probe %s releases its real process and Effect-clock timer", async (action) => {
  const runtime = ManagedRuntime.make(makeClaudeLifecycleLayer());
  const lifecycle = await makeBoundaryRunner(runtime).run(ClaudeLifecycle);
  const scope = await runBoundary(Scope.make());
  const clock = await runBoundary(TestClock.make().pipe(Effect.provideService(Scope.Scope, scope)));
  const runner = {
    run: <A>(effect: Effect.Effect<A>) => lifecycle.runner.run(effect.pipe(Effect.provideService(Clock.Clock, clock))),
    start: lifecycle.runner.start,
  };
  const host = fixtureHost();
  const children: ReturnType<NonNullable<Options["spawnClaudeCodeProcess"]>>[] = [];
  host.processes.terminateTree = async (pid) => {
    const child = children.find((candidate) => candidate.pid === pid);
    if (!child) throw new Error("Unknown captured process");
    const exited = NodeEvents.once(child, "exit");
    child.kill();
    await exited;
  };
  let closes = 0;
  query.mockImplementation(({ options }: { options: Options }) => {
    const child = options.spawnClaudeCodeProcess?.({ command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], cwd: process.cwd(), env: process.env, signal: new AbortController().signal });
    if (!child) throw new Error("Missing probe spawn hook");
    children.push(child);
    return { initializationResult: () => new Promise(() => {}), close: () => { closes++; } };
  });
  const pending = listClaudeModels(() => ({ pathToClaudeCodeExecutable: process.execPath }),
    (resources) => new ClaudeOwnedProcess(host.processes, "probe", () => {}, undefined, async () => {}, resources), runner);
  try {
    await vi.waitFor(() => expect(clock.stateUnsafe().sleeps.map(([deadline]) => deadline)).toEqual([10_000]));
    const pid = children[0]?.pid;
    if (pid === undefined) throw new Error("No probe PID");
    if (action === "timeout") {
      await runBoundary(clock.adjust(9_999));
      expect(closes).toBe(0);
      process.kill(pid, 0);
      await runBoundary(clock.adjust(1));
    } else await runtime.dispose();
    expect(await pending).toEqual([...CLAUDE_STATIC_MODELS]);
    await runtime.dispose();
    expect(closes).toBe(1);
    expectGone(pid);
    expect(clock.stateUnsafe().sleeps).toEqual([]);
    await runBoundary(clock.adjust(20_000));
    expect(closes).toBe(1);
  } finally {
    await runtime.dispose();
    await runBoundary(Scope.close(scope, Exit.void));
    for (const child of children) child.kill();
  }
});
