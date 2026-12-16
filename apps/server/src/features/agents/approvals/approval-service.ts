import { ApprovalRequestBodySchema, ApprovalRequestSchema, ApprovalResponseSchema, type ApprovalOutcome, type ApprovalRequest, type ApprovalRequestEnvelope, type ApprovalRespondResult, type ApprovalResponse } from "@mcode/contracts/models/approval";
import { type ProviderId } from "@mcode/contracts/providers/interfaces";
import type { NativeAgentProvider } from "@mcode/providers";
import { type TurnStopCause } from "@mcode/contracts/compat/agent-model";
import { logger } from "@mcode/shared";
import { diag } from "@mcode/shared/diagnostics";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Data, Effect } from "effect";
import { inject, injectable } from "tsyringe";
import { AgentFeatureResources } from "../composition/agent-feature-effects.js";
import { NativeProviderRegistry } from "../../providers/composition/provider-resources.js";

class ApprovalDeliveryFailure extends Data.TaggedError("ApprovalDeliveryFailure")<{ readonly cause: unknown }> {}

type ApprovalProvider = Pick<NativeAgentProvider<{ readonly _tag: string; readonly cause: unknown }>, "id" | "on" | "resolveApproval" | "listPendingApprovals">;
type ApprovalOwner = Pick<ApprovalProvider, "resolveApproval" | "listPendingApprovals"> & { id: ProviderId | null };
type Resolution = { requestId: string; threadId: string; outcome: ApprovalOutcome };
type ThreadApprovalSource = {
  listPendingApprovals(threadId?: string): ApprovalRequest[];
  respondToApproval(requestId: string, response: ApprovalResponse): Promise<ApprovalRespondResult>;
};

/** Runtime effects shared by provider and thread-operation approvals. */
export interface ApprovalPublication {
  publishApprovalRequest(request: ApprovalRequest): void;
  publishApprovalResolved(payload: Resolution): void;
  stopSession(threadId: string, stop: TurnStopCause): Promise<unknown>;
}

/** Validates all approval ingress, routes answers, and stops unanswerable turns. */
@injectable()
export class ApprovalService {
  private publication?: ApprovalPublication;
  private threadControl?: ThreadApprovalSource;
  private readonly inFlight = new Map<string, Promise<ApprovalRespondResult>>();
  private readonly automatic = new Set<string>();

  constructor(
    @inject(NativeProviderRegistry.key) private readonly providers: { resolveAll(): ApprovalProvider[] },
    private readonly resources: typeof AgentFeatureResources.Service = AgentFeatureResources.make(),
    private readonly runner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary },
  ) {
    resources.onDispose(runner, Effect.suspend(() => this.dispose()));
  }

  /** Connect the publication effects and subscribe once during server startup. */
  start(publication: ApprovalPublication, threadControl?: ThreadApprovalSource): void {
    this.publication = publication;
    this.threadControl = threadControl;
    for (const provider of this.providers.resolveAll()) {
      this.resources.own(this.runner, provider.on("approval_request", (envelope) => this.publishNative(envelope, provider)), (remove) => remove());
      this.resources.own(this.runner, provider.on("approval_resolved", (payload) => this.resolved(payload)), (remove) => remove());
    }
  }

  /** Publish only bodies accepted by the same validator used for listing. */
  publish(envelope: ApprovalRequestEnvelope, owner: { id: ProviderId | null; resolveApproval?: ThreadApprovalSource["respondToApproval"] }): void {
    const resolve = owner.resolveApproval;
    this.publishNative(envelope, {
      id: owner.id,
      resolveApproval: resolve ? (id, response) => Effect.tryPromise({
        try: () => resolve(id, response),
        catch: (cause) => new ApprovalDeliveryFailure({ cause }),
      }) : undefined,
    });
  }

  private publishNative(envelope: ApprovalRequestEnvelope, owner: ApprovalOwner): void {
    if (this.resources.closed) return;
    diag.begin("approval", envelope.requestId, { th: envelope.threadId }, () => ({ provider: owner.id }));
    const request = this.toApprovalRequest(envelope, owner);
    if (request) {
      this.effects().publishApprovalRequest(request);
    } else {
      diag.end("approval", envelope.requestId, "rejected");
    }
  }

  /** Publish an acknowledged native outcome unless an automatic answer owns it. */
  resolved(payload: Resolution): void {
    if (this.resources.closed) return;
    if (this.automatic.has(payload.requestId)) return;
    diag.end("approval", payload.requestId, "ok", () => ({ status: payload.outcome.status }));
    this.effects().publishApprovalResolved(payload);
  }

  /** Coalesce concurrent answers and return the adapter's acknowledged result. */
  respondToApproval(requestId: string, response: ApprovalResponse): Promise<ApprovalRespondResult> {
    if (this.resources.closed) return Promise.resolve({ status: "not_pending" });
    const pending = this.inFlight.get(requestId);
    if (pending) return pending;
    return this.track(requestId, () => this.respond(requestId, response));
  }

  /** An invalid provider item cannot hide valid approvals from other providers. */
  listPendingApprovals(threadId?: string): ApprovalRequest[] {
    if (this.resources.closed) return [];
    const threadItems = (this.threadControl?.listPendingApprovals(threadId) ?? []).flatMap((request) => {
      const { requestId, threadId: ownerThreadId, providerId, ...body } = request;
      const validated = this.toApprovalRequest({ requestId, threadId: ownerThreadId, body }, {
        id: providerId, resolveApproval: (id, response) => this.respondToThreadApproval(id, response),
      });
      return validated ? [validated] : [];
    });
    return [...threadItems, ...this.providers.resolveAll().flatMap((owner) => (owner.listPendingApprovals?.(threadId) ?? []).flatMap((envelope) => {
      const request = this.toApprovalRequest(envelope, owner);
      return request ? [request] : [];
    }))];
  }

  private effects(): ApprovalPublication {
    if (!this.publication) throw new Error("ApprovalService has not started");
    return this.publication;
  }

  private toApprovalRequest(envelope: ApprovalRequestEnvelope, owner: ApprovalOwner): ApprovalRequest | undefined {
    const body = ApprovalRequestBodySchema().safeParse(envelope.body);
    const parsed = body.success
      ? ApprovalRequestSchema().safeParse({ ...body.data, requestId: envelope.requestId, threadId: envelope.threadId, providerId: owner.id })
      : body;
    if (parsed.success && "requestId" in parsed.data) return parsed.data;
    if (parsed.success) return undefined;
    logger.warn("Provider approval violated its contract", {
      providerId: owner.id, requestId: envelope.requestId,
      issues: parsed.error.issues.map(({ path, code }) => ({ path, code })),
    });
    if (!this.inFlight.has(envelope.requestId)) {
      const reason = parsed.error.issues.some((issue) => issue.code === "too_big") ? "too_large" : "unreadable";
      void this.track(envelope.requestId, () => this.failClosed(envelope, owner, reason));
    }
    return undefined;
  }

  private respond(requestId: string, response: ApprovalResponse): Effect.Effect<ApprovalRespondResult> {
    return Effect.gen({ self: this }, function* () {
      if (!("autoDeny" in response)) {
        const parsed = ApprovalResponseSchema().safeParse(response);
        if (!parsed.success) return { status: "failed", message: "This approval response is not supported" };
      }
      const threadResult = yield* Effect.promise(async () => this.threadControl?.respondToApproval(requestId, response));
      if (threadResult && threadResult.status !== "not_pending") return threadResult;
      for (const owner of this.providers.resolveAll()) {
        const envelope = owner.listPendingApprovals?.().find((item) => item.requestId === requestId);
        if (envelope) return yield* this.respondToProvider(envelope, owner, response);
      }
      return { status: "not_pending" };
    });
  }

  private respondToProvider(envelope: ApprovalRequestEnvelope, owner: ApprovalOwner, response: ApprovalResponse): Effect.Effect<ApprovalRespondResult> {
    return Effect.gen({ self: this }, function* () {
      if (!("autoDeny" in response)) {
        const request = this.toApprovalRequest(envelope, owner);
        if (!request) {
          const parsed = ApprovalRequestBodySchema().safeParse(envelope.body);
          const reason = !parsed.success && parsed.error.issues.some((issue) => issue.code === "too_big") ? "too_large" : "unreadable";
          return yield* this.failClosed(envelope, owner, reason);
        }
        if (!request.choices.some((choice) => choice.id === response.choiceId)) return { status: "failed", message: "The approval choice is unavailable" };
        if (response.answers && request.subject.kind !== "question") return { status: "failed", message: "This approval does not accept question answers" };
        if (response.note && response.choiceId !== request.noteChoiceId) return { status: "failed", message: "This approval does not accept a note" };
      }
      return yield* this.deliver(envelope.requestId, owner, response).pipe(
        Effect.catch(() => Effect.succeed<ApprovalRespondResult>({ status: "failed", message: "The answer did not reach the provider" })),
      );
    });
  }

  private deliver(requestId: string, owner: ApprovalOwner, response: ApprovalResponse): Effect.Effect<ApprovalRespondResult, ApprovalDeliveryFailure> {
    const delivery = owner.resolveApproval?.(requestId, response) ?? Effect.succeed<ApprovalRespondResult>({ status: "not_pending" });
    return delivery.pipe(Effect.mapError((error) => new ApprovalDeliveryFailure({ cause: error.cause })));
  }

  private respondToThreadApproval(requestId: string, response: ApprovalResponse): Effect.Effect<ApprovalRespondResult, ApprovalDeliveryFailure> {
    return Effect.tryPromise({
      try: async () => await this.threadControl?.respondToApproval(requestId, response) ?? { status: "not_pending" },
      catch: (cause) => new ApprovalDeliveryFailure({ cause }),
    });
  }

  private track(requestId: string, run: () => Effect.Effect<ApprovalRespondResult>): Promise<ApprovalRespondResult> {
    // Once dispatched, the native acknowledgement still decides its race with cancellation.
    const task = Promise.resolve().then(() => this.resources.closed
      ? { status: "not_pending" } satisfies ApprovalRespondResult
      : this.resources.runAcknowledged(this.runner, Effect.suspend(run)))
      .finally(() => this.inFlight.delete(requestId));
    this.inFlight.set(requestId, task);
    return task;
  }

  private failClosed(envelope: ApprovalRequestEnvelope, owner: ApprovalOwner, reason: "unreadable" | "too_large"): Effect.Effect<ApprovalRespondResult> {
    return Effect.gen({ self: this }, function* () {
      this.automatic.add(envelope.requestId);
      const result = yield* this.deliver(envelope.requestId, owner, { autoDeny: reason }).pipe(Effect.catch(() => Effect.sync(() => {
        logger.error("Provider could not deny unreadable approval", { providerId: owner.id, requestId: envelope.requestId });
        return undefined;
      })));
      if (result?.status === "resolved") {
        diag.end("approval", envelope.requestId, "ok", () => ({ status: "auto_denied" }));
        this.effects().publishApprovalResolved({ requestId: envelope.requestId, threadId: envelope.threadId, outcome: { status: "auto_denied", reason } });
        this.automatic.delete(envelope.requestId);
        return result;
      }
      yield* Effect.tryPromise({
        try: () => this.effects().stopSession(envelope.threadId, { by: "mcode", reason: "approval_unanswerable" }),
        catch: (cause) => new ApprovalDeliveryFailure({ cause }),
      }).pipe(Effect.catch(() => Effect.sync(() => {
        logger.error("Could not stop unanswerable approval turn", { providerId: owner.id, requestId: envelope.requestId, threadId: envelope.threadId });
      })));
      diag.end("approval", envelope.requestId, "ok", () => ({ status: "cancelled" }));
      this.effects().publishApprovalResolved({ requestId: envelope.requestId, threadId: envelope.threadId, outcome: { status: "cancelled", reason: "unanswerable" } });
      this.automatic.delete(envelope.requestId);
      return { status: "failed", message: "The approval could not be answered" };
    });
  }

  private dispose(): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      for (const owner of this.providers.resolveAll()) {
        for (const envelope of owner.listPendingApprovals?.() ?? []) {
          yield* this.failClosed(envelope, owner, "unreadable");
        }
      }
      for (const request of this.threadControl?.listPendingApprovals() ?? []) {
        yield* this.failClosed({ requestId: request.requestId, threadId: request.threadId, body: request }, {
          id: request.providerId,
          resolveApproval: (id, response) => this.respondToThreadApproval(id, response),
        }, "unreadable");
      }
    });
  }
}
