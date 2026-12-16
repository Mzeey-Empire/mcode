import * as NodeEvents from "node:events";
import { createCodexProvider, ProviderOperationFailed } from "@mcode/providers";
import { runBoundary } from "@mcode/shared/effect";
import { Effect, Result } from "effect";
import { expect, it, vi } from "vitest";
import type { TurnRequest } from "@mcode/contracts/providers/interfaces";
import { mockShutdownHost } from "../../../../../../../packages/providers/src/private/__tests__/helpers/mock-shutdown-host.js";
import { runNativeCommand } from "./native-command.js";

const goalFailure = vi.hoisted(() => new Error("Native goal unavailable"));
const childFailure = vi.hoisted(() => new Error("Native child unavailable"));

it("retains native model discovery failure context and maps its cause to the existing server rejection", async () => {
  const cause = new Error("Model catalog unavailable");
  const native = createCodexProvider({ configuration: { cliPath: "codex", idleSessionTtlMs: 60_000 }, host: mockShutdownHost(() => {}), codex: {
    settings: { get: () => ({ cliPath: "codex" }) }, attachments: { persistGeneratedImageFromPath: () => { throw new Error("Unexpected image"); } },
    catalog: { listModels: async () => { throw cause; }, currentSkills: () => [], currentPrompts: () => [], refreshCustomPrompts: async () => ({ prompts: [] }), shutdown: async () => {} },
  } });
  try {
    const result = await runBoundary(Effect.result(native.listModels()));
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isSuccess(result)) throw new Error("Failed native discovery succeeded");
    expect(result.failure).toBeInstanceOf(ProviderOperationFailed);
    expect(result.failure).toMatchObject({ _tag: "ProviderOperationFailed", provider: "codex", operation: "listModels", cause });
    expect(result.failure.cause).toBe(cause);
    const bridge = promiseCommands(native);
    await expect(bridge.listModels()).rejects.toBe(cause);
  } finally { await runBoundary(Effect.result(native.shutdown())); }
});
vi.mock("../../../../../../../packages/providers/src/private/codex/codex-version.js", () => ({
  checkCodexVersion: () => ({ ok: true, version: "0.150.0" }), currentCodexVersion: () => "0.150.0", clearVersionCache: () => {},
}));
vi.mock("../../../../../../../packages/providers/src/private/codex/codex-app-server.js", () => ({
  CodexAppServer: class extends NodeEvents.EventEmitter {
    isAlive = true;
    threadId = "native-thread";
    async start() {}
    async readConfig() { return { config: {} }; }
    async sendTurn() { return "native-turn"; }
    async getGoal() { throw goalFailure; }
    async interruptChildTurn() { throw childFailure; }
    async interruptTurnAndDrain() {}
    async kill() { this.isAlive = false; }
    pauseOutput() {}
    resumeOutput() {}
    releaseOutput() {}
    setNotificationProjection() {}
    async waitForNotifications() {}
  },
  warmCodexAppServer: async () => undefined,
}));

it("retains Codex's tagged dispatch context and maps its cause to the existing server rejection", async () => {
  const cause = new Error("Settings unavailable");
  const native = createCodexProvider({ configuration: { cliPath: "codex", idleSessionTtlMs: 60_000 }, host: mockShutdownHost(() => {}), codex: {
    settings: { get: () => { throw cause; } }, attachments: { persistGeneratedImageFromPath: () => { throw new Error("Unexpected image"); } },
    catalog: { listModels: async () => [], currentSkills: () => [], currentPrompts: () => [], refreshCustomPrompts: async () => ({ prompts: [] }), shutdown: async () => {} },
  } });
  const request: TurnRequest<"codex"> = {
    turnId: "turn", turnExecutionId: "11111111-1111-4111-8111-111111111111", sessionId: "mcode-thread",
    workspaceId: "workspace", threadId: "thread", cwd: ".", message: "hello", model: "gpt-5.4",
    permissionMode: "supervised", approvalReviewMode: "manual", interactionMode: "build", providerOptions: {},
  };
  try {
    const result = await runBoundary(Effect.result(native.sendTurn(request)));
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isSuccess(result)) throw new Error("Failed settings dispatch succeeded");
    expect(result.failure).toBeInstanceOf(ProviderOperationFailed);
    expect(result.failure).toMatchObject({ _tag: "ProviderOperationFailed", provider: "codex", operation: "sendTurn", cause });
    expect(result.failure.cause).toBe(cause);
    const bridge = promiseCommands(native);
    await expect(bridge.sendTurn(request)).rejects.toBe(cause);
  } finally { await runBoundary(Effect.result(native.shutdown())); }
});

it("retains native goal failure context and maps it to the existing server rejection", async () => {
  const native = createCodexProvider({ configuration: { cliPath: "codex", idleSessionTtlMs: 60_000 }, host: mockShutdownHost(() => {}), codex: {
    settings: { get: () => ({ cliPath: "codex" }) }, attachments: { persistGeneratedImageFromPath: () => { throw new Error("Unexpected image"); } },
    catalog: { listModels: async () => [], currentSkills: () => [], currentPrompts: () => [], refreshCustomPrompts: async () => ({ prompts: [] }), shutdown: async () => {} },
  } });
  const bridge = promiseCommands(native);
  try {
    await bridge.sendTurn({ turnId: "goal-turn", turnExecutionId: "22222222-2222-4222-8222-222222222222", sessionId: "goal-session",
      workspaceId: "workspace", threadId: "goal-thread", cwd: ".", message: "hello", model: "gpt-5.4",
      permissionMode: "supervised", approvalReviewMode: "manual", interactionMode: "build", providerOptions: {} });
    const result = await runBoundary(Effect.result(native.getGoal("goal-session")));
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isSuccess(result)) throw new Error("Failed native goal lookup succeeded");
    expect(result.failure).toBeInstanceOf(ProviderOperationFailed);
    expect(result.failure).toMatchObject({ _tag: "ProviderOperationFailed", provider: "codex", operation: "getGoal", cause: goalFailure });
    expect(result.failure.cause).toBe(goalFailure);
    await expect(bridge.getGoal("goal-session")).rejects.toBe(goalFailure);
  } finally { await bridge.shutdown(); }
});

it("retains child interruption failure context and maps its cause to the existing server rejection", async () => {
  const native = createCodexProvider({ configuration: { cliPath: "codex", idleSessionTtlMs: 60_000 }, host: mockShutdownHost(() => {}), codex: {
    settings: { get: () => ({ cliPath: "codex" }) }, attachments: { persistGeneratedImageFromPath: () => { throw new Error("Unexpected image"); } },
    catalog: { listModels: async () => [], currentSkills: () => [], currentPrompts: () => [], refreshCustomPrompts: async () => ({ prompts: [] }), shutdown: async () => {} },
  } });
  const bridge = promiseCommands(native);
  try {
    await bridge.sendTurn({ turnId: "child-turn", turnExecutionId: "33333333-3333-4333-8333-333333333333", sessionId: "child-session",
      workspaceId: "workspace", threadId: "child-thread", cwd: ".", message: "hello", model: "gpt-5.4",
      permissionMode: "supervised", approvalReviewMode: "manual", interactionMode: "build", providerOptions: {} });
    const result = await runBoundary(Effect.result(native.interruptChildTurn("child-session", "native-child", "native-turn")));
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isSuccess(result)) throw new Error("Failed child interruption succeeded");
    expect(result.failure).toBeInstanceOf(ProviderOperationFailed);
    expect(result.failure).toMatchObject({ _tag: "ProviderOperationFailed", provider: "codex", operation: "interruptChildTurn", cause: childFailure });
    expect(result.failure.cause).toBe(childFailure);
    await expect(bridge.interruptChildTurn("child-session", "native-child", "native-turn")).rejects.toBe(childFailure);
  } finally { await bridge.shutdown(); }
});
const promiseCommands = (provider: ReturnType<typeof createCodexProvider>) => ({
  listModels: (...args: Parameters<typeof provider.listModels>) => runNativeCommand(provider.listModels(...args)),
  sendTurn: (...args: Parameters<typeof provider.sendTurn>) => runNativeCommand(provider.sendTurn(...args)),
  getGoal: (...args: Parameters<typeof provider.getGoal>) => runNativeCommand(provider.getGoal(...args)),
  interruptChildTurn: (...args: Parameters<typeof provider.interruptChildTurn>) => runNativeCommand(provider.interruptChildTurn(...args)),
  shutdown: (...args: Parameters<typeof provider.shutdown>) => runNativeCommand(provider.shutdown(...args)),
});

