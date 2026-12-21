import { disableReflectionMetadata, threadControlCompositionFixture } from "./thread-control-composition-test-support.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { createThreadControlValues } from "./register-thread-control.js";
import { agentStorageTestWriter, closeAgentStorageTestDatabases, openAgentStorageTestDatabase } from "../../agents/__tests__/agent-storage-fixture.js";

function dependencies() {
  const database = openAgentStorageTestDatabase();
  return { database, writer: agentStorageTestWriter(database), runner: { run: runBoundary, start: startBoundary } };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await closeAgentStorageTestDatabases();
});

describe("thread-control value composition", () => {
  it("shares mutation ownership and completion cancellation with legacy callers", async () => {
    const inputs = dependencies();
    const values = createThreadControlValues(inputs);
    const { mutationReservations, completionHolds } = values;

    const fixture = await threadControlCompositionFixture();
    try {
      expect(fixture.construction.completion.mock.calls[0]?.[0].reservations).toBe(fixture.values.mutationReservations);
      expect(fixture.construction.external.mock.calls[0]?.[0].pairings).toBe(fixture.values.pairings);
      expect(fixture.construction.completion.mock.calls[0]?.[0].holds).toBe(fixture.values.completionHolds);
    } finally { await fixture.close(); }
    expect(values.mutationReservations.reserve("thread", "completing", "00000000-0000-4000-8000-000000000001")).toBe("00000000-0000-4000-8000-000000000001");
    expect(mutationReservations.reserve("thread", "stopping", "00000000-0000-4000-8000-000000000002")).toBeNull();
    values.completionHolds.stop();
    let commits = 0;
    expect(await completionHolds.complete("thread", 0, async () => {
      commits++;
      return { ok: false, refusal: "cancelled" };
    })).toEqual({ ok: false, refusal: "cancelled" });
    expect(commits).toBe(0);
  });

  it("constructs without metadata and commits pairing creation and revocation through the supplied writer", async () => {
    const inputs = dependencies();
    disableReflectionMetadata();
    const values = createThreadControlValues(inputs);
    const pairing = await values.pairings.create({
      integrationId: "composition-test", workspaceIds: [], scopes: ["projects:read"], callsPerMinute: 10, maxActiveThreads: 1,
    });
    expect(values.pairings.findById(pairing.pairingId)?.status).toBe("active");
    await expect(values.pairings.create({
      integrationId: "composition-test", workspaceIds: [], scopes: ["projects:read"], callsPerMinute: 10, maxActiveThreads: 1,
    })).rejects.toMatchObject({ code: "conflict" });
    await values.pairings.revoke(pairing.pairingId);
    expect(values.pairings.findById(pairing.pairingId)?.status).toBe("revoked");
    values.completionHolds.stop();
  });
});
