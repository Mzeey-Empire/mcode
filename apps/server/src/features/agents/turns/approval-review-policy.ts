import type { ApprovalReviewMode, InteractionMode, PermissionMode } from "@mcode/contracts/models/enums";
import type { ApprovalReviewSupport } from "@mcode/contracts/providers/interfaces";
import type { NativeAgentProvider, NativeApprovalReviewCapable } from "@mcode/providers";
import { Effect } from "effect";

/** Provider fields needed to resolve a review decision before dispatch. */
export type ApprovalReviewProvider = Pick<NativeAgentProvider, "id" | "descriptor"> & Partial<Pick<NativeApprovalReviewCapable<{ readonly _tag: string; readonly cause: unknown }>, "getApprovalReviewSupport">>;

/** Frozen review choice for one provider dispatch attempt. */
export interface ApprovalReviewDecision {
  readonly mode: ApprovalReviewMode;
  readonly reason: string;
}

/** Resolves a provider-neutral approval-review choice without changing provider state. */
export class ApprovalReviewPolicy {
  resolve(input: {
    requestedMode: ApprovalReviewMode | undefined;
    permissionMode: PermissionMode;
    interactionMode: InteractionMode;
    model: string;
    provider: ApprovalReviewProvider;
  }): Effect.Effect<ApprovalReviewDecision, unknown> {
    return Effect.gen({ self: this }, function* () {
      if (!input.provider.getApprovalReviewSupport) {
        return { mode: "manual", reason: "provider-does-not-support-approval-review" };
      }
      const support = yield* input.provider.getApprovalReviewSupport({
        permissionMode: input.permissionMode,
        interactionMode: input.interactionMode,
        requestedMode: input.requestedMode ?? "manual",
        model: input.model,
      }).pipe(Effect.mapError((failure) => failure.cause));
      if (support.status === "required") return this.resolveRequired(input, support);
      return this.resolveOptional(input, support);
    });
  }

  private resolveRequired(
    input: { requestedMode: ApprovalReviewMode | undefined; permissionMode: PermissionMode },
    support: ApprovalReviewSupport,
  ): ApprovalReviewDecision {
    if (input.requestedMode !== "automatic"
      || input.permissionMode === "full"
      || !support.supportedModes.includes("automatic")) {
      throw new Error(support.reason);
    }
    return { mode: "automatic", reason: support.reason };
  }

  private resolveOptional(
    input: { requestedMode: ApprovalReviewMode | undefined; permissionMode: PermissionMode },
    support: ApprovalReviewSupport,
  ): ApprovalReviewDecision {
    if (input.permissionMode === "full") {
      return { mode: "manual", reason: "full-access-bypasses-approval-review" };
    }
    if (support.status === "available"
      && input.requestedMode === "automatic"
      && support.supportedModes.includes("automatic")) {
      return { mode: "automatic", reason: support.reason };
    }
    return { mode: "manual", reason: input.requestedMode === "automatic" ? support.reason : "manual-requested" };
  }
}
