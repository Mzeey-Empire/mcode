import { threadControlCompositionFixture, disableReflectionMetadata } from "./thread-control-composition-test-support.js";
import * as NodeHTTP from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";


describe("external thread-control runtime construction", () => {
  let fixture: Awaited<ReturnType<typeof threadControlCompositionFixture>>;
  afterEach(async () => { vi.restoreAllMocks(); await fixture.close(); });

  it("shares the built runtime without metadata or opening a listener", async () => {
    const listen = vi.spyOn(NodeHTTP.Server.prototype, "listen");
    disableReflectionMetadata();
    fixture = await threadControlCompositionFixture();
    const runtime = fixture.root.externalThreadControl;
    expect(runtime).toBe(fixture.construction.external.mock.results[0]?.value);
    expect(fixture.construction.external.mock.calls[0]?.[0].control).toBe(fixture.root.threadControl.control);
    expect(fixture.construction.external.mock.calls[0]?.[0].pairings).toBe(fixture.root.threadControlValues.pairings);
    expect(listen).toHaveBeenCalledTimes(0);
    await runtime.close();
  });

  it("reconciles the supplied pairing service's pending deliveries only on startup", async () => {
    fixture = await threadControlCompositionFixture();
    const pairings = fixture.values.pairings;
    const secret = await pairings.create({
      integrationId: "external-runtime-construction", workspaceIds: [], scopes: ["projects:read"], callsPerMinute: 10, maxActiveThreads: 1,
    });
    const pairing = pairings.authenticate(secret.credential);
    expect(await pairings.beginDelivery(pairing, "pending-delivery", "fingerprint")).toMatchObject({ status: "reserved" });

    const runtime = fixture.root.externalThreadControl;
    expect(runtime).toBe(fixture.construction.external.mock.results[0]?.value);

    await expect(runtime.reconcileOnStartup()).resolves.toBe(1);
    await expect(runtime.reconcileOnStartup()).resolves.toBe(0);
    await runtime.close();
  });
});
