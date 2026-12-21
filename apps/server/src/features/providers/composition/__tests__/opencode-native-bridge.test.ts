import { getDefaultSettings } from "@mcode/contracts/models/settings";
import { createOpenCodeProvider } from "@mcode/providers";
import { Effect } from "effect";
import { expect, it } from "vitest";
import { runNativeCommand } from "./native-command.js";

const promiseCommands = (provider: ReturnType<typeof createOpenCodeProvider>) => ({
  sendTurn: (...args: Parameters<typeof provider.sendTurn>) => runNativeCommand(provider.sendTurn(...args)),
  shutdown: (...args: Parameters<typeof provider.shutdown>) => runNativeCommand(provider.shutdown(...args)),
});
import { mockShutdownHost } from "../../../../../../../packages/providers/src/private/__tests__/helpers/mock-shutdown-host.js";

it("maps an OpenCode native command failure to the server's existing rejection", async () => {
  const settings = getDefaultSettings();
  settings.provider.opencode.serveUrl = "http://attached:4096";
  const native = createOpenCodeProvider({
    configuration: { cliPath: "opencode", idleSessionTtlMs: 600_000 }, host: mockShutdownHost(() => {}),
    opencode: { settings: { get: () => settings }, processScope: { create: () => null } },
  });
  const provider = promiseCommands(native);
  const sendTurn = native.sendTurn.bind(native);
  let cause: unknown;
  native.sendTurn = (request) => sendTurn(request).pipe(Effect.tapError((failure) => Effect.sync(() => { cause = failure.cause; })));
  await provider.shutdown();
  const rejected = provider.sendTurn({
    turnId: "turn-1", turnExecutionId: "77777777-7777-4777-8777-777777777777", sessionId: "mcode-thread-1",
    workspaceId: "ws-1", threadId: "thread-1", message: "hello", cwd: "/fixture", model: "test/model",
    permissionMode: "supervised", interactionMode: "build", providerOptions: {},
  });
  await expect(rejected).rejects.toBeInstanceOf(Error);
  await expect(rejected).rejects.toBe(cause);
});
