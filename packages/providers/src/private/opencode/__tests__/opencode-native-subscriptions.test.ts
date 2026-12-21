import { getDefaultSettings } from "@mcode/contracts/models/settings";
import type { TurnRequest } from "@mcode/contracts/providers/interfaces";
import { runBoundary } from "@mcode/shared/effect";
import { Effect, Exit, Scope } from "effect";
import { expect, it } from "vitest";
import { mockShutdownHost } from "../../__tests__/helpers/mock-shutdown-host.js";
import type { OpenCodeHttpClient } from "../opencode-http-client.js";
import { createTestOpenCodeProvider } from "./test-provider.js";

const request: TurnRequest<"opencode"> = {
  turnId: "turn-1", turnExecutionId: "77777777-7777-4777-8777-777777777777",
  sessionId: "mcode-thread-1", workspaceId: "ws-1", threadId: "thread-1", message: "hello", cwd: "/w/a",
  model: "anthropic/claude-sonnet-4-6", permissionMode: "supervised", interactionMode: "build", providerOptions: {},
};

async function fixture() {
  const settings = getDefaultSettings();
  settings.provider.opencode.serveUrl = "http://attached:4096";
  const provider = createTestOpenCodeProvider(mockShutdownHost(() => {}), {
    settings: { get: () => settings }, processScope: { create: () => null },
  });
  let envelope: (event: unknown) => void = () => { throw new Error("Stream is not open"); };
  let opened!: () => void;
  const ready = new Promise<void>((resolve) => { opened = resolve; });
  const http: OpenCodeHttpClient = {
    createSession: async () => ({ id: "ses_1" }), promptAsync: async () => {}, abortSession: async () => {},
    listModels: async () => [], listSessionMessages: async () => [], getSessionStatus: async () => ({}),
    replyPermission: async () => {}, replyQuestion: async () => {}, rejectQuestion: async () => {},
    subscribeEvents: async (_endpoint, signal, onEnvelope) => {
      envelope = onEnvelope;
      opened();
      if (!signal.aborted) await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    },
  };
  provider.configureTestSeams({ http });
  const turning = provider.sendTurn(request);
  await ready;
  return {
    provider,
    ask: (id: string) => envelope({ type: "permission.v2.asked", properties: { id, sessionID: "ses_1", action: "bash", resources: ["echo hi"] } }),
    diff: (value: string) => envelope({ type: "session.diff", properties: { sessionID: "ses_1", diff: [{
      file: "notes.txt", patch: `--- notes.txt\n+++ notes.txt\n@@ -1 +1 @@\n-old\n+${value}\n`, additions: 1, deletions: 1, status: "modified",
    }] } }),
    dispose: async () => { await provider.shutdown(); await turning; },
  };
}

it("removes only the exact approval registration, even when the same callback is registered twice", async () => {
  const f = await fixture();
  const seen: string[] = [];
  const callback = (event: { requestId: string }) => { seen.push(event.requestId); };
  const removeFirst = f.provider.on("approval_request", callback);
  const removeSecond = f.provider.on("approval_request", callback);
  try {
    f.ask("first");
    removeFirst();
    f.ask("second");
    removeFirst();
    f.ask("third");
    removeSecond();
    f.ask("fourth");
    expect(seen).toEqual(["first", "first", "second", "third"]);
  } finally { await f.dispose(); }
});

it("delivers no approvals after the callback's owning scope is released", async () => {
  const f = await fixture();
  const scope = Scope.makeUnsafe();
  const seen: string[] = [];
  try {
    await runBoundary(Effect.acquireRelease(
      Effect.sync(() => f.provider.on("approval_request", (event) => { seen.push(event.requestId); })),
      (remove) => Effect.sync(remove),
    ).pipe(Scope.provide(scope)));
    f.ask("active");
    await runBoundary(Scope.close(scope, Exit.void));
    f.ask("released");
    expect(seen).toEqual(["active"]);
  } finally {
    await runBoundary(Scope.close(scope, Exit.void));
    await f.dispose();
  }
});

it("keeps duplicate turn-diff registrations independent and removal idempotent", async () => {
  const f = await fixture();
  const seen: number[] = [];
  const callback = (event: { revision: number }) => { seen.push(event.revision); };
  const removeFirst = f.provider.onTurnDiff(callback);
  const removeSecond = f.provider.onTurnDiff(callback);
  try {
    f.diff("first");
    removeFirst();
    f.diff("second");
    removeFirst();
    f.diff("third");
    removeSecond();
    f.diff("fourth");
    expect(seen).toEqual([1, 1, 2, 3]);
  } finally { await f.dispose(); }
});
