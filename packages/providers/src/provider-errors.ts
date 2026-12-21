import type { ProviderId } from "@mcode/contracts/providers/interfaces";
import { Data } from "effect";

/** Context retained when an operation has no existing adapter-specific error contract. */
export interface ProviderErrorContext {
  readonly cause: unknown;
  readonly provider: ProviderId;
  readonly operation: string;
}

/** The provider cannot currently accept the operation. */
export class ProviderUnavailable extends Data.TaggedError("ProviderUnavailable")<ProviderErrorContext> {}

/** An expected provider operation failed. */
export class ProviderOperationFailed extends Data.TaggedError("ProviderOperationFailed")<ProviderErrorContext> {}

/** A provider operation exceeded its deadline. */
export class ProviderDeadlineExceeded extends Data.TaggedError("ProviderDeadlineExceeded")<ProviderErrorContext> {}

/** Accepted provider output could not be delivered to its host. */
export class ProviderDeliveryFailed extends Data.TaggedError("ProviderDeliveryFailed")<ProviderErrorContext> {}

/** Common failures for operations without an existing adapter-specific tagged error. */
export type ProviderFailure = ProviderUnavailable | ProviderOperationFailed | ProviderDeadlineExceeded | ProviderDeliveryFailed;
