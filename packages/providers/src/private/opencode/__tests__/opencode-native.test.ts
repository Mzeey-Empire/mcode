import { getDefaultSettings } from "@mcode/contracts/models/settings";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { Effect, Result } from "effect";
import { afterEach, expect, it, vi } from "vitest";
import { createOpenCodeProvider } from "../../../index.js";
import { mockShutdownHost } from "../../__tests__/helpers/mock-shutdown-host.js";

function fixture() {
  const settings = getDefaultSettings();
  settings.provider.opencode.serveUrl = "http://attached:4096";
  return createOpenCodeProvider({
    configuration: { cliPath: "opencode", idleSessionTtlMs: 600_000 },
    host: mockShutdownHost(() => {}),
    opencode: { settings: { get: () => settings }, processScope: { create: () => null } },
  });
}

afterEach(() => { vi.unstubAllGlobals(); });

it("interrupts a public OpenCode command and releases its HTTP request and response reader", async () => {
  const provider = fixture();
  let entered!: () => void;
  const reading = new Promise<void>((resolve) => { entered = resolve; });
  let finished!: () => void;
  const closed = new Promise<void>((resolve) => { finished = resolve; });
  let signal: AbortSignal | null | undefined;
  let cancelled = 0;
  const body = new ReadableStream<Uint8Array>({ pull() { entered(); }, cancel() { cancelled += 1; } }, { highWaterMark: 0 });
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    signal = init.signal;
    return new Response(body);
  }));
  const stop = startBoundary(provider.listModels().pipe(Effect.result, Effect.ensuring(Effect.sync(finished))));
  try {
    await reading;
    stop();
    await closed;
    expect({ aborted: signal?.aborted, cancelled, locked: body.locked }).toEqual({ aborted: true, cancelled: 1, locked: false });
  } finally {
    stop();
    await closed;
    await runBoundary(Effect.result(provider.shutdown()));
  }
});

it("keeps the tagged operation failure when a shut down OpenCode provider rejects a turn", async () => {
  const provider = fixture();
  await runBoundary(Effect.result(provider.shutdown()));
  const result = await runBoundary(Effect.result(provider.sendTurn({
    turnId: "turn-1", turnExecutionId: "77777777-7777-4777-8777-777777777777", sessionId: "mcode-thread-1",
    workspaceId: "ws-1", threadId: "thread-1", message: "hello", cwd: "/fixture", model: "test/model",
    permissionMode: "supervised", interactionMode: "build", providerOptions: {},
  })));
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) {
    expect(result.failure).toMatchObject({ _tag: "ProviderOperationFailed", provider: "opencode", operation: "sendTurn", cause: expect.any(Error) });
    expect(result.failure.cause).toBeInstanceOf(Error);
  }
});
