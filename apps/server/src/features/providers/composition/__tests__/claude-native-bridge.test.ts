import { runClaudeCommand } from "../../../../../../../packages/providers/src/private/claude/__tests__/helpers/native-completion.js";
import { ClaudeQueryFailed, createClaudeProvider, ProviderOperationFailed } from "@mcode/providers";
import type { query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import { runBoundary } from "@mcode/shared/effect";
import { Effect, Result } from "effect";
import { expect, it, vi } from "vitest";
import { fixtureHost } from "../../../../../../../packages/providers/src/private/claude/__tests__/helpers/provider-fixture.js";
import { runNativeCommand } from "./native-command.js";

const promiseCommands = (provider: ReturnType<typeof createClaudeProvider>) => ({
  stopBackgroundTask: (...args: Parameters<typeof provider.stopBackgroundTask>) => runNativeCommand(provider.stopBackgroundTask(...args)),
  getUsage: (...args: Parameters<typeof provider.getUsage>) => runNativeCommand(provider.getUsage(...args)),
  runNativeGoalCommand: (...args: Parameters<typeof provider.runNativeGoalCommand>) => runNativeCommand(provider.runNativeGoalCommand(...args)),
  complete: (...args: Parameters<typeof provider.complete>) => runNativeCommand(provider.complete(...args)),
  sendTurn: (...args: Parameters<typeof provider.sendTurn>) => runNativeCommand(provider.sendTurn(...args)),
});
import { queryMethodStubs } from "../../../../../../../packages/providers/src/private/claude/__tests__/helpers/mock-sdk-query.js";

const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query }));

it("tags a background-task stop failure and maps its original cause through the server bridge", async () => {
  const cause = new Error("Claude SDK could not stop the task");
  const ready = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const stopTask = vi.fn().mockRejectedValue(cause);
  query.mockImplementation(({ prompt }: Parameters<typeof sdkQuery>[0]) => ({
    ...queryMethodStubs(), stopTask, close: () => closed.resolve(),
    async *[Symbol.asyncIterator]() {
      if (typeof prompt === "string") throw new Error("Expected a prompt queue");
      await prompt[Symbol.asyncIterator]().next();
      yield { type: "assistant", parent_tool_use_id: null, message: { content: [
        { type: "tool_use", id: "bash-call", name: "Bash", input: { command: "bun run build" } },
      ] } };
      yield { type: "user", parent_tool_use_id: null, tool_use_result: { backgroundTaskId: "bash-task" },
        message: { content: [{ type: "tool_result", tool_use_id: "bash-call", content: "Backgrounded" }] } };
      yield { type: "result", subtype: "success", result: "launched", usage: {} };
      ready.resolve();
      await closed.promise;
    },
  }));
  const provider = createClaudeProvider({ configuration: { cliPath: process.execPath, idleSessionTtlMs: 60_000 },
    host: fixtureHost(), claude: { skills: { list: async () => [] } } });
  try {
    await runClaudeCommand(provider.sendTurn({ turnId: "turn", turnExecutionId: "execution", sessionId: "mcode-thread", threadId: "thread",
      workspaceId: "workspace", cwd: process.cwd(), message: "hello", model: "claude-sonnet-4-6",
      permissionMode: "supervised", interactionMode: "build", providerOptions: {} }));
    await ready.promise;
    const program = provider.stopBackgroundTask("mcode-thread", "bash-task");
    expect(stopTask).not.toHaveBeenCalled();
    const result = await runBoundary(Effect.result(program));
    if (Result.isSuccess(result)) throw new Error("Failed SDK stop reported success");
    expect(result.failure).toMatchObject({ _tag: "ClaudeControlFailed", provider: "claude", operation: "stopBackgroundTask" });
    expect(result.failure.cause).toBe(cause);
    const bridge = promiseCommands(provider);
    if (!bridge.stopBackgroundTask) throw new Error("Claude bridge omitted background-task stopping");
    await expect(bridge.stopBackgroundTask("mcode-thread", "bash-task")).rejects.toBe(cause);
  } finally {
    await runClaudeCommand(provider.shutdown());
  }
});

it("tags a usage credential failure and maps its original cause through the server bridge", async () => {
  const cause = new Error("Credential store unavailable");
  const provider = createClaudeProvider({ configuration: { cliPath: process.execPath, idleSessionTtlMs: 60_000 },
    host: fixtureHost(), claude: { skills: { list: async () => [] } } });
  const oauth: { isAvailable(): Promise<boolean> } = Reflect.get(provider, "oauthUsageSource");
  const credentials = vi.spyOn(oauth, "isAvailable").mockRejectedValue(cause);
  try {
    const program = provider.getUsage();
    expect(credentials).not.toHaveBeenCalled();
    const result = await runBoundary(Effect.result(program));
    if (Result.isSuccess(result)) throw new Error("Unavailable credentials returned usage");
    expect(result.failure).toBeInstanceOf(ProviderOperationFailed);
    expect(result.failure).toMatchObject({ _tag: "ProviderOperationFailed", provider: "claude", operation: "getUsage" });
    expect(result.failure.cause).toBe(cause);
    const bridge = promiseCommands(provider);
    if (!bridge.getUsage) throw new Error("Claude bridge omitted usage");
    await expect(bridge.getUsage()).rejects.toBe(cause);
  } finally {
    credentials.mockRestore();
    await runClaudeCommand(provider.shutdown());
  }
});

it("tags a closed native goal queue and maps its original failure through the server bridge", async () => {
  let ready!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => { ready = resolve; });
  const held = new Promise<void>((resolve) => { release = resolve; });
  query.mockImplementation(({ prompt }: Parameters<typeof sdkQuery>[0]) => ({
    ...queryMethodStubs(), close: () => release(),
    async *[Symbol.asyncIterator]() {
      if (typeof prompt === "string") throw new Error("Expected a prompt queue");
      for await (const _message of prompt) {
        yield { type: "system", subtype: "init", slash_commands: ["goal"] };
        yield { type: "result", subtype: "success", result: "done", usage: {} };
        ready();
        await held;
        return;
      }
    },
  }));
  const provider = createClaudeProvider({ configuration: { cliPath: process.execPath, idleSessionTtlMs: 60_000 },
    host: fixtureHost(), claude: { skills: { list: async () => [] } } });
  try {
    await runClaudeCommand(provider.sendTurn({ turnId: "turn", turnExecutionId: "execution", sessionId: "mcode-thread", threadId: "thread",
      workspaceId: "workspace", cwd: process.cwd(), message: "hello", model: "claude-sonnet-4-6",
      permissionMode: "supervised", interactionMode: "build", providerOptions: {} }));
    await started;
    const runtime: { get(id: string): { closeQueue(): void } | undefined } = Reflect.get(provider, "runtime");
    const session = runtime.get("mcode-thread");
    if (!session) throw new Error("Missing pooled Claude session");
    session.closeQueue();
    const result = await runBoundary(Effect.result(provider.runNativeGoalCommand("mcode-thread", "/goal")));
    if (Result.isSuccess(result)) throw new Error("Closed queue accepted a native goal command");
    expect(result.failure).toBeInstanceOf(ProviderOperationFailed);
    expect(result.failure).toMatchObject({ _tag: "ProviderOperationFailed", provider: "claude", operation: "runNativeGoalCommand" });
    expect(result.failure.cause).toBeInstanceOf(Error);
    // Reuse the real adapter failure at the server boundary to check exact cause identity.
    vi.spyOn(provider, "runNativeGoalCommand").mockReturnValue(Effect.fail(result.failure));
    const bridge = promiseCommands(provider);
    await expect(bridge.runNativeGoalCommand("mcode-thread", "/goal")).rejects.toBe(result.failure.cause);
  } finally {
    await runClaudeCommand(provider.shutdown());
  }
});

it("retains a tagged Claude completion failure and maps its cause to the existing server rejection", async () => {
  const cause = new Error("Claude SDK could not start");
  query.mockImplementation(() => { throw cause; });
  const provider = createClaudeProvider({ configuration: { cliPath: process.execPath, idleSessionTtlMs: 60_000 },
    host: fixtureHost(), claude: { skills: { list: async () => [] } } });
  try {
    const result = await runBoundary(Effect.result(provider.complete("draft", "model", ".")));
    if (Result.isSuccess(result)) throw new Error("Unavailable SDK completed a request");
    expect(result.failure).toBeInstanceOf(ClaudeQueryFailed);
    expect(result.failure).toMatchObject({ _tag: "ClaudeQueryFailed", provider: "claude", operation: "complete" });
    expect(result.failure.cause).toBe(cause);
    const bridge = promiseCommands(provider);
    await expect(bridge.complete("draft", "model", ".")).rejects.toBe(cause);
  } finally {
    await runClaudeCommand(provider.shutdown());
  }
});

it("retains native dispatch failure context and maps it to the original SDK rejection", async () => {
  const cause = new Error("Claude SDK could not dispatch");
  query.mockImplementation(() => { throw cause; });
  const provider = createClaudeProvider({ configuration: { cliPath: process.execPath, idleSessionTtlMs: 60_000 },
    host: fixtureHost(), claude: { skills: { list: async () => [] } } });
  const turn = { turnId: "turn", turnExecutionId: "execution", sessionId: "mcode-thread", threadId: "thread",
    workspaceId: "workspace", cwd: process.cwd(), message: "hello", model: "claude-sonnet-4-6",
    permissionMode: "supervised" as const, interactionMode: "build" as const, providerOptions: {} };
  try {
    const result = await runBoundary(Effect.result(provider.sendTurn(turn)));
    if (Result.isSuccess(result)) throw new Error("Unavailable SDK dispatched a request");
    expect(result.failure).toBeInstanceOf(ClaudeQueryFailed);
    expect(result.failure).toMatchObject({ _tag: "ClaudeQueryFailed", provider: "claude", operation: "sendTurn" });
    expect(result.failure.cause).toBe(cause);
    const bridge = promiseCommands(provider);
    await expect(bridge.sendTurn(turn)).rejects.toBe(cause);
  } finally {
    await runClaudeCommand(provider.shutdown());
  }
});
