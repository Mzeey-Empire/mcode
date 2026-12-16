import "reflect-metadata";
import { describe, expect, it } from "vitest";
import { Effect, Result } from "effect";
import { runBoundary } from "@mcode/shared/effect";
import { createThreadPersistenceTestRuntime } from "../../testing/thread-persistence-test-runtime.js";
import { ExternalThreadControlPairingError, ExternalThreadControlPairingService, pairingWriteEffect } from "../external-thread-control-pairing-service.js";
import { externalThreadControlPairingWriteOperations } from "../external-thread-control-pairing-write-operations.js";

describe("Pairing Effect errors", () => {
  it("preserves a rate reservation failure through the Effect and Promise boundaries", async () => {
    const runtime = createThreadPersistenceTestRuntime();
    const service = new ExternalThreadControlPairingService(runtime.reader, runtime.writer);
    const secret = await service.create({ integrationId: "rate-limit", workspaceIds: ["workspace-1"],
      scopes: ["threads:read-project"], callsPerMinute: 1, maxActiveThreads: 2 });
    const pairing = service.authenticate(secret.credential);
    expect(await service.beginDelivery(pairing, "first", "fingerprint")).toMatchObject({ status: "reserved" });
    const result = await runBoundary(Effect.result(pairingWriteEffect(runtime.writer,
      externalThreadControlPairingWriteOperations.beginDelivery, [pairing, "second", "fingerprint"])));
    if (Result.isSuccess(result)) throw new Error("Expected rate limit failure");
    expect(result.failure.cause).toBeInstanceOf(ExternalThreadControlPairingError);
    expect(result.failure.cause).toMatchObject({ code: "rate_limited", retryAfterSeconds: 60 });
    await expect(service.beginDelivery(pairing, "third", "fingerprint"))
      .rejects.toMatchObject({ name: "ExternalThreadControlPairingError", code: "rate_limited", retryAfterSeconds: 60 });
    expect(await service.beginDelivery(pairing, "first", "fingerprint")).toMatchObject({ status: "joined" });
  });
});
