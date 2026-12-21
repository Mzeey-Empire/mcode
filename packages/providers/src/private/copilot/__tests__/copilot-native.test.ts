import type { SessionConfig, SessionEvent } from "@github/copilot-sdk";
import type { TurnRequest } from "@mcode/contracts/providers/interfaces";
import { runBoundary } from "@mcode/shared/effect";
import { Cause, Effect, Exit, Fiber, Scope } from "effect";
import { beforeEach, expect, it, vi } from "vitest";
import { createCopilotProvider, type NativeProviderEvents } from "../../../index.js";
import { mockShutdownHost } from "../../__tests__/helpers/mock-shutdown-host.js";

const sdk = vi.hoisted(() => ({ start: vi.fn(), stop: vi.fn(), forceStop: vi.fn(), create: vi.fn(), models: vi.fn() }));
vi.mock("@github/copilot-sdk", () => ({
  approveAll: () => ({ kind: "approved" }),
  CopilotClient: class {
    start = sdk.start;
    stop = sdk.stop;
    forceStop = sdk.forceStop;
    createSession = sdk.create;
    listModels = sdk.models;
    getState = () => "connected";
  },
}));

class NativeSession {
  readonly sessionId = "native-session";
  readonly handlers = new Set<(event: SessionEvent) => void>();
  permission?: SessionConfig["onPermissionRequest"];
  on = (handler: (event: SessionEvent) => void) => { this.handlers.add(handler); return () => { this.handlers.delete(handler); }; };
  setModel = vi.fn(async () => {});
  rpc = { mode: { set: vi.fn(async () => {}) }, plan: { read: async () => ({ exists: false, content: null, path: null }) } };
  send = vi.fn(async () => "message");
  sendAndWait = vi.fn(() => new Promise<never>(() => {}));
  disconnect = vi.fn(async () => {});
  abort = vi.fn(async () => { this.idle(); });
  ask(command: string): void {
    if (!this.permission) throw new Error("Session permission callback was not configured");
    void this.permission({ kind: "shell", fullCommandText: command }, { sessionId: this.sessionId });
  }
  idle(): void {
    const event: SessionEvent = { id: "idle", timestamp: "2026-10-02T10:00:00.000Z", parentId: null,
      type: "session.idle", ephemeral: true, data: {} };
    for (const handler of this.handlers) handler(event);
  }
}

const request: TurnRequest<"copilot"> = {
  sessionId: "session", threadId: "thread", turnId: "turn", turnExecutionId: "11111111-1111-4111-8111-111111111111",
  workspaceId: "workspace", message: "hello", cwd: ".", model: "model", permissionMode: "default",
  approvalReviewMode: "manual", interactionMode: "build", providerOptions: {},
};

function commands(requests: NativeProviderEvents["approval_request"][]): string[] {
  return requests.flatMap(({ body }) => body.subject.kind === "command" ? [body.subject.command] : []);
}

beforeEach(() => {
  vi.resetAllMocks();
  sdk.start.mockResolvedValue(undefined); sdk.stop.mockResolvedValue([]); sdk.forceStop.mockResolvedValue(undefined);
  sdk.models.mockResolvedValue([{ id: "model", name: "Model", capabilities: { supports: {} } }]);
});

function fixture() {
  const host = mockShutdownHost(() => {});
  const provider = createCopilotProvider({
    configuration: { cliPath: "copilot", idleSessionTtlMs: 60_000 }, host,
    copilot: { launch: { resolve: async () => ({ cliPath: "/copilot", env: {} }) } },
  });
  return provider;
}

it("interrupts an acquired native completion and releases its session and scoped callback", async () => {
  const utility = new NativeSession();
  const followup = new NativeSession();
  sdk.create.mockImplementationOnce(async () => utility).mockImplementation(async (config: SessionConfig) => {
    followup.permission = config.onPermissionRequest;
    return followup;
  });
  const provider = fixture();
  const scope = Scope.makeUnsafe();
  const released: NativeProviderEvents["approval_request"][] = [];
  const active: NativeProviderEvents["approval_request"][] = [];
  const removeActive = provider.on("approval_request", (event) => active.push(event));
  try {
    await runBoundary(Effect.acquireRelease(
      Effect.sync(() => provider.on("approval_request", (event) => released.push(event))),
      (remove) => Effect.sync(remove),
    ).pipe(Scope.provide(scope)));
    const fiber = await runBoundary(Effect.forkIn(provider.complete("draft", "model", "."), scope, { startImmediately: true }));
    await vi.waitFor(() => expect(utility.sendAndWait).toHaveBeenCalledWith({ prompt: "draft" }, 120_000));
    expect(utility.disconnect).not.toHaveBeenCalled();
    await runBoundary(Scope.close(scope, Exit.void));
    const exit = await runBoundary(Fiber.await(fiber));
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(utility.disconnect).toHaveBeenCalledExactlyOnceWith();
    const before = [...released];
    await runBoundary(Effect.result(provider.sendTurn(request)));
    await vi.waitFor(() => expect(followup.send).toHaveBeenCalledOnce());
    followup.ask("after release");
    await vi.waitFor(() => expect(commands(active)).toEqual(["after release"]));
    expect(released).toEqual(before);
  } finally {
    removeActive();
    await runBoundary(Scope.close(scope, Exit.void));
    await runBoundary(Effect.result(provider.shutdown()));
  }
});

it("removes exactly one callback registration while other registrations keep receiving", async () => {
  const session = new NativeSession();
  sdk.create.mockImplementation(async (config: SessionConfig) => { session.permission = config.onPermissionRequest; return session; });
  const provider = fixture();
  const received: NativeProviderEvents["approval_request"][] = [];
  const other: NativeProviderEvents["approval_request"][] = [];
  const handler = (event: NativeProviderEvents["approval_request"]) => { received.push(event); };
  const remove = provider.on("approval_request", handler);
  const removeDuplicate = provider.on("approval_request", handler);
  const removeOther = provider.on("approval_request", (event) => { other.push(event); });
  try {
    await runBoundary(Effect.result(provider.sendTurn(request)));
    await vi.waitFor(() => expect(session.send).toHaveBeenCalledOnce());
    session.ask("before removal");
    await vi.waitFor(() => expect(commands(received)).toEqual(["before removal", "before removal"]));
    remove(); remove();
    session.ask("one remaining");
    await vi.waitFor(() => expect(commands(other)).toEqual(["before removal", "one remaining"]));
    expect(commands(received)).toEqual(["before removal", "before removal", "one remaining"]);
    removeDuplicate();
    session.ask("other only");
    await vi.waitFor(() => expect(commands(other)).toEqual(["before removal", "one remaining", "other only"]));
    expect(commands(received)).toEqual(["before removal", "before removal", "one remaining"]);
  } finally {
    remove(); removeDuplicate(); removeOther();
    await runBoundary(Effect.result(provider.shutdown()));
  }
});
