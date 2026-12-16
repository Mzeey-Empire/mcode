import "reflect-metadata";
import * as NodeEvents from "node:events";
import { Context, Effect, Exit, Fiber, Layer, Scope } from "effect";
import { expect, it, vi } from "vitest";
import type { ApprovalOutcome, ApprovalRequestBody, ApprovalRequestEnvelope, ApprovalRespondResult, ApprovalResponse } from "@mcode/contracts/models/approval";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { ProviderOperationFailed, type NativeProviderEvents } from "@mcode/providers";
import { AgentFeatureResources } from "../../composition/agent-feature-effects.js";
import { ApprovalService, type ApprovalPublication } from "../approval-service.js";

const body: ApprovalRequestBody = {
  requestedAt: "2026-10-10T10:00:00Z",
  subject: { kind: "command", command: "bun run lint" },
  choices: [
    { id: "allow", intent: "allow_once", label: "Allow once" },
    { id: "deny", intent: "deny", label: "Deny" },
  ],
  origin: { kind: "agent" },
};

// The adapter boundary keeps its native reply separate from its write acknowledgement.
class ApprovalProvider extends NodeEvents.EventEmitter {
  readonly id = "cursor";
  pending: ApprovalRequestEnvelope | undefined = { requestId: "approval", threadId: "thread", body };
  readonly replies: ApprovalResponse[] = [];
  readonly nativeReply = Promise.withResolvers<ApprovalResponse>();
  acknowledgement: Promise<boolean> = Promise.resolve(true);
  private cancelled = false;

  listPendingApprovals(): ApprovalRequestEnvelope[] {
    return this.pending ? [this.pending] : [];
  }

  async resolveApproval(requestId: string, response: ApprovalResponse): Promise<ApprovalRespondResult> {
    if (!this.pending || this.pending.requestId !== requestId || this.replies.length > 0) return { status: "not_pending" };
    this.replies.push(response);
    this.nativeReply.resolve(response);
    const delivered = await this.acknowledgement;
    if (!delivered) {
      if (this.cancelled) this.finish({ status: "cancelled", reason: "session_stopped" });
      return { status: "failed", message: "The answer did not reach the provider" };
    }
    this.finish("autoDeny" in response
      ? { status: "auto_denied", reason: response.autoDeny }
      : { status: "allowed", intent: "allow_once", choiceLabel: "Allow once" });
    return { status: "resolved" };
  }

  cancel(): void {
    if (this.replies.length > 0) this.cancelled = true;
    else this.finish({ status: "cancelled", reason: "session_stopped" });
  }

  private finish(outcome: ApprovalOutcome): void {
    if (!this.pending) return;
    const { requestId, threadId } = this.pending;
    this.pending = undefined;
    this.emit("approval_resolved", { requestId, threadId, outcome });
  }
}

function openApprovals() {
  return Effect.gen(function* () {
    const scope = yield* Scope.make();
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
    const context = yield* Layer.build(AgentFeatureResources.layer()).pipe(Scope.provide(scope));
    const resources = Context.get(context, AgentFeatureResources);
    const provider = new ApprovalProvider();
    const published: Parameters<ApprovalPublication["publishApprovalResolved"]>[0][] = [];
    const requests: Parameters<ApprovalPublication["publishApprovalRequest"]>[0][] = [];
    const stopped: string[] = [];
    const native = {
      id: provider.id,
      on: <Event extends keyof NativeProviderEvents>(event: Event, handler: (payload: NativeProviderEvents[Event]) => void) => {
        provider.on(event, handler);
        return () => { provider.off(event, handler); };
      },
      listPendingApprovals: provider.listPendingApprovals.bind(provider),
      resolveApproval: (requestId: string, response: ApprovalResponse) => Effect.tryPromise({
        try: () => provider.resolveApproval(requestId, response),
        catch: (cause) => new ProviderOperationFailed({ provider: provider.id, operation: "resolveApproval", cause }),
      }),
    };
    const service = new ApprovalService({ resolveAll: () => [native] }, resources, { run: runBoundary, start: startBoundary });
    service.start({
      publishApprovalRequest: (request) => { requests.push(request); },
      publishApprovalResolved: (result) => { published.push(result); },
      stopSession: async (threadId) => { stopped.push(threadId); provider.cancel(); },
    });
    return { scope, provider, native, service, published, requests, stopped };
  });
}

it("denies a pending native approval exactly once when the agent-features layer closes", async () => {
  await runBoundary(Effect.scoped(Effect.gen(function* () {
    const { scope, provider, service, published } = yield* openApprovals();
    expect(service.listPendingApprovals().map((request) => request.requestId)).toEqual(["approval"]);
    yield* Scope.close(scope, Exit.void);
    expect(yield* Effect.promise(() => provider.nativeReply.promise)).toEqual({ autoDeny: "unreadable" });
    expect(provider.replies).toEqual([{ autoDeny: "unreadable" }]);
    expect(provider.listPendingApprovals()).toEqual([]);
    expect(published).toEqual([{ requestId: "approval", threadId: "thread", outcome: { status: "auto_denied", reason: "unreadable" } }]);
    yield* Scope.close(scope, Exit.void);
    expect(provider.replies).toHaveLength(1);
  })));
});

it.each([true, false])("preserves the provider's cancellation race until write acknowledgement (delivered: %s)", async (delivered) => {
  await runBoundary(Effect.scoped(Effect.gen(function* () {
    const { provider, service, published } = yield* openApprovals();
    const acknowledgement = Promise.withResolvers<boolean>();
    provider.acknowledgement = acknowledgement.promise;
    const response = service.respondToApproval("approval", { choiceId: "allow" });
    const competing = service.respondToApproval("approval", { choiceId: "deny" });
    expect(competing).toBe(response);
    expect(yield* Effect.promise(() => provider.nativeReply.promise)).toEqual({ choiceId: "allow" });
    provider.cancel();
    expect(published).toEqual([]);
    acknowledgement.resolve(delivered);
    expect(yield* Effect.promise(() => response)).toEqual(delivered
      ? { status: "resolved" }
      : { status: "failed", message: "The answer did not reach the provider" });
    expect(published).toEqual([{ requestId: "approval", threadId: "thread", outcome: delivered
      ? { status: "allowed", intent: "allow_once", choiceLabel: "Allow once" }
      : { status: "cancelled", reason: "session_stopped" } }]);
    expect(provider.replies).toEqual([{ choiceId: "allow" }]);
    expect(provider.listPendingApprovals()).toEqual([]);
  })));
});

it("refuses an answer when cancellation already removed the approval", async () => {
  await runBoundary(Effect.scoped(Effect.gen(function* () {
    const { provider, service, published } = yield* openApprovals();
    provider.cancel();
    expect(yield* Effect.promise(() => service.respondToApproval("approval", { choiceId: "allow" }))).toEqual({ status: "not_pending" });
    expect(provider.replies).toEqual([]);
    expect(published).toEqual([{ requestId: "approval", threadId: "thread", outcome: { status: "cancelled", reason: "session_stopped" } }]);
  })));
});

it("ignores responses and provider callbacks after disposal without rejecting the boundary Promise", async () => {
  await runBoundary(Effect.scoped(Effect.gen(function* () {
    const { scope, provider, service, published, requests } = yield* openApprovals();
    yield* Scope.close(scope, Exit.void);
    expect(yield* Effect.promise(() => service.respondToApproval("approval", { choiceId: "allow" }))).toEqual({ status: "not_pending" });
    provider.emit("approval_request", { requestId: "late", threadId: "thread", body });
    provider.emit("approval_resolved", { requestId: "late", threadId: "thread", outcome: { status: "cancelled", reason: "session_stopped" } });
    expect(requests).toEqual([]);
    expect(service.listPendingApprovals()).toEqual([]);
    expect(provider.replies).toEqual([{ autoDeny: "unreadable" }]);
    expect(published).toEqual([{ requestId: "approval", threadId: "thread", outcome: { status: "auto_denied", reason: "unreadable" } }]);
  })));
});

it.each([false, true])("retains an in-flight acknowledgement through disposal without delivering a second answer (automatic: %s)", async (automatic) => {
  await runBoundary(Effect.scoped(Effect.gen(function* () {
    const { scope, provider, service, published } = yield* openApprovals();
    const acknowledgement = Promise.withResolvers<boolean>();
    provider.acknowledgement = acknowledgement.promise;
    if (automatic) provider.emit("approval_request", { requestId: "approval", threadId: "thread", body: null });
    const response = service.respondToApproval("approval", { choiceId: "allow" });
    yield* Effect.promise(() => provider.nativeReply.promise);
    const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void), { startImmediately: true });
    expect(provider.replies).toEqual([automatic ? { autoDeny: "unreadable" } : { choiceId: "allow" }]);
    expect(published).toEqual([]);
    acknowledgement.resolve(true);
    expect(yield* Effect.promise(() => response)).toEqual({ status: "resolved" });
    yield* Fiber.join(closing);
    expect(provider.replies).toHaveLength(1);
    expect(provider.listPendingApprovals()).toEqual([]);
    expect(published).toEqual(automatic
      ? [{ requestId: "approval", threadId: "thread", outcome: { status: "auto_denied", reason: "unreadable" } }]
      : []);
  })));
});

it("maps a rejected native delivery to today's failed response", async () => {
  await runBoundary(Effect.scoped(Effect.gen(function* () {
    const { native, service, published } = yield* openApprovals();
    const cause = new Error("native transport disconnected");
    vi.spyOn(native, "resolveApproval").mockReturnValueOnce(Effect.fail(new ProviderOperationFailed({ provider: "cursor", operation: "resolveApproval", cause })));
    expect(yield* Effect.promise(() => service.respondToApproval("approval", { choiceId: "allow" })))
      .toEqual({ status: "failed", message: "The answer did not reach the provider" });
    expect(published).toEqual([]);
  })));
});

it("stops the owner and publishes one cancellation when disposal cannot deliver its denial", async () => {
  await runBoundary(Effect.scoped(Effect.gen(function* () {
    const { scope, provider, published, stopped } = yield* openApprovals();
    const delivery = vi.spyOn(provider, "resolveApproval").mockRejectedValueOnce(new Error("native transport disconnected"));
    yield* Scope.close(scope, Exit.void);
    expect(delivery.mock.calls).toEqual([["approval", { autoDeny: "unreadable" }]]);
    expect(stopped).toEqual(["thread"]);
    expect(provider.listPendingApprovals()).toEqual([]);
    expect(published).toEqual([{ requestId: "approval", threadId: "thread", outcome: { status: "cancelled", reason: "unanswerable" } }]);
  })));
});
