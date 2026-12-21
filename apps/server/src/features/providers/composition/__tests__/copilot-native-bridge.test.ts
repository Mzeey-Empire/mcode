import { CopilotSdkFailed, createCopilotProvider } from "@mcode/providers";
import { runBoundary } from "@mcode/shared/effect";
import { Effect, Result } from "effect";
import { expect, it } from "vitest";
import { mockShutdownHost } from "../../../../../../../packages/providers/src/private/__tests__/helpers/mock-shutdown-host.js";
import { runNativeCommand } from "./native-command.js";

it("preserves a tagged Copilot failure and maps its cause to the existing server rejection", async () => {
  const cause = new Error("Copilot CLI is unavailable");
  const provider = createCopilotProvider({
    configuration: { cliPath: "copilot", idleSessionTtlMs: 60_000 }, host: mockShutdownHost(() => {}),
    copilot: { launch: { resolve: async () => { throw cause; } } },
  });
  try {
    const result = await runBoundary(Effect.result(provider.listModels()));
    if (Result.isSuccess(result)) throw new Error("Unavailable CLI returned a model catalog");
    expect(result.failure).toBeInstanceOf(CopilotSdkFailed);
    expect(result.failure).toMatchObject({ _tag: "CopilotSdkFailed", provider: "copilot", operation: "listModels" });
    expect(result.failure.cause).toBe(cause);
    const bridge = promiseCommands(provider);
    await expect(bridge.listModels()).rejects.toBe(cause);
  } finally {
    await runBoundary(Effect.result(provider.shutdown()));
  }
});
const promiseCommands = (provider: ReturnType<typeof createCopilotProvider>) => ({
  listModels: (...args: Parameters<typeof provider.listModels>) => runNativeCommand(provider.listModels(...args)),
});

