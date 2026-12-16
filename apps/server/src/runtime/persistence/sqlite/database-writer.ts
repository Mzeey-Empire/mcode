import { Context, Data, type Effect } from "effect";
import type { DatabaseWriteOperation } from "./database-write-operation.js";
import type { CanonicalAgentEventEnvelope } from "@mcode/contracts/compat/agent-model";
import type { CanonicalWriterRequest, CanonicalWriterResponse } from "../../../features/agents/canonical/canonical-agent-writer-protocol.js";

interface PersistenceFailureContext {
  readonly operation: string;
  readonly operationId: string;
  readonly phase: "input" | "admission" | "acknowledgement" | "output" | "readiness" | "barrier" | "close";
  readonly cause: unknown;
}

/** A command or lifecycle operation failed with its original boundary cause. */
export class PersistenceOperationError extends Data.TaggedError("PersistenceOperationError")<PersistenceFailureContext> {}

/** The bounded writer refused a command before enqueueing it. */
export class PersistenceAdmissionFull extends Data.TaggedError("PersistenceAdmissionFull")<PersistenceFailureContext> {}

/** A dispatched ordinary command cannot safely be replayed. */
export class PersistenceOutcomeUnknown extends Data.TaggedError("PersistenceOutcomeUnknown")<PersistenceFailureContext> {}

/** The writer worker disappeared before a known result was available. */
export class PersistenceWorkerLost extends Data.TaggedError("PersistenceWorkerLost")<PersistenceFailureContext> {}

/** Expected failures of an admitted command or writer lifecycle operation. */
export type PersistenceFailure = PersistenceOperationError | PersistenceAdmissionFull
  | PersistenceOutcomeUnknown | PersistenceWorkerLost;

/** Native write capability backed by the application's existing bounded writer. */
export class DatabaseWriter extends Context.Service<DatabaseWriter, {
  readonly execute: <Input, Output>(operation: DatabaseWriteOperation<Input, Output>, input: Input) => Effect.Effect<Output, PersistenceFailure>;
  readonly sendCanonical: (request: CanonicalWriterRequest,
    onPublication?: (events: readonly CanonicalAgentEventEnvelope[]) => void) => Effect.Effect<CanonicalWriterResponse, PersistenceFailure>;
  readonly whenReady: () => Effect.Effect<void, PersistenceFailure>;
  readonly barrier: () => Effect.Effect<void, PersistenceFailure>;
  readonly close: () => Effect.Effect<void, PersistenceFailure>;
}>()("@mcode/server/DatabaseWriter") {}
