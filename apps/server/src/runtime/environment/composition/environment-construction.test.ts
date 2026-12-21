import { afterEach, describe, expect, it, vi } from "vitest";
import { Context, Exit, Layer, Scope } from "effect";
import { runBoundary } from "@mcode/shared/effect";
import { EnvironmentLive } from "../../../application/bootstrap/server-services.js";
import { EnvironmentEffects } from "../env-service.js";
import { ProtectedEnvStore } from "../protected-env-store.js";
import { ShellEnvResolver } from "../shell-env-resolver.js";
import type { ProcessStartRunner } from "../../process/process-start.js";
import { createEnvironmentService } from "./environment-services.js";
import { forbidConstructorMetadata, withAgentTestComposition } from "../../../features/agents/__tests__/agent-composition-fixture.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function withEnvironmentComposition(...[test, options]: Parameters<typeof withAgentTestComposition>) {
  await withAgentTestComposition(async (composition) => {
    try {
      await test(composition);
    } finally {
      await composition.threadCompletion.shutdown();
      await composition.threadControl.delegatedTasks.dispose();
      composition.jobObject.close();
    }
  }, options);
}

describe("environment construction", () => {
  it("shares the same facade without metadata or process work, then protects server values during refresh", async () => {
    vi.stubEnv("MCODE_ENV_COMPOSITION_TEST", "server");
    const run = vi.fn<ProcessStartRunner>().mockResolvedValue({
      stdout: "MCODE_ENV_COMPOSITION_TEST=shell\0ENV_COMPOSITION_PATH=/shell/bin\0", stderr: "",
    });
    forbidConstructorMetadata();
    const protectedEnv = new ProtectedEnvStore();
    const resolver = new ShellEnvResolver({ platform: "linux" }, run);
    await withEnvironmentComposition(async (composition) => {
      const service = composition.environment;
      await withEnvironmentComposition(async (owned) => {
        expect(owned.environment).toBe(service);
        expect(run).not.toHaveBeenCalled();
        try {
          await resolver.resolveFreshAsync();
          const snapshot = composition.environment.getEnv();
          expect(snapshot.MCODE_ENV_COMPOSITION_TEST).toBe("server");
          expect(snapshot.ENV_COMPOSITION_PATH).toBe("/shell/bin");
          expect(composition.providerHost.environment.snapshot()).toEqual(snapshot);
          snapshot.MCODE_ENV_COMPOSITION_TEST = "caller";
          expect(service.getEnv().MCODE_ENV_COMPOSITION_TEST).toBe("server");
        } finally {
          await service.dispose();
        }
      }, { resolveEffectServices: async () => ({
        settingsService: composition.settingsService, memoryPressureService: composition.memoryPressure,
        envService: service, mcodeSessionAuthority: composition.authority,
      }) });
    }, { shellEnvResolver: resolver, protectedEnvStore: protectedEnv });
  });

  it("waits for a fallback refresh during facade disposal and prevents late cache updates", async () => {
    let finishRefresh: () => void = () => { throw new Error("Refresh has not started"); };
    const run = vi.fn<ProcessStartRunner>(() => new Promise((resolve) => {
      finishRefresh = () => { resolve({ stdout: "ENV_COMPOSITION_PATH=/late-shell/bin\0", stderr: "" }); };
    }));
    const service = createEnvironmentService({
      resolver: new ShellEnvResolver({ platform: "linux" }, run),
      protectedEnv: new ProtectedEnvStore(),
    });
    const initial = service.getEnv();
    await vi.waitFor(() => { expect(run).toHaveBeenCalledTimes(1); });

    const events: string[] = [];
    const teardown = service.dispose().then(() => { events.push("disposed"); });
    try {
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      expect(events).toEqual([]);
    } finally {
      finishRefresh();
      await teardown;
    }
    expect(events).toEqual(["disposed"]);
    expect(service.getEnv()).toEqual(initial);
  });

  it("leaves a supplied facade usable after its composition is disposed", async () => {
    const run = vi.fn<ProcessStartRunner>().mockResolvedValue({
      stdout: "ENV_COMPOSITION_PATH=/owned-shell/bin\0", stderr: "",
    });
    const inputs = {
      resolver: new ShellEnvResolver({ platform: "linux" }, run),
      protectedEnv: new ProtectedEnvStore(),
    };
    const service = createEnvironmentService(inputs);
    try {
      await withEnvironmentComposition(async (composition) => {
        await withEnvironmentComposition(async () => {}, { resolveEffectServices: async () => ({
          settingsService: composition.settingsService, memoryPressureService: composition.memoryPressure,
          envService: service, mcodeSessionAuthority: composition.authority,
        }) });
        await vi.waitFor(() => {
          expect(service.getEnv().ENV_COMPOSITION_PATH).toBe("/owned-shell/bin");
        });
      });
    } finally {
      await service.dispose();
    }
  });

  it("waits for the environment refresh when its production scope closes", async () => {
    let finishRefresh: () => void = () => { throw new Error("Refresh has not started"); };
    const run = vi.fn<ProcessStartRunner>(() => new Promise((resolve) => {
      finishRefresh = () => { resolve({ stdout: "ENV_COMPOSITION_PATH=/late-root-shell/bin\0", stderr: "" }); };
    }));
    const scope = Scope.makeUnsafe();
    const context = await runBoundary(Layer.buildWithScope(EnvironmentLive(
      new ShellEnvResolver({ platform: "linux" }, run), new ProtectedEnvStore(),
    ), scope));
    const service = Context.get(context, EnvironmentEffects);
    const initial = service.getEnv();
    await vi.waitFor(() => { expect(run).toHaveBeenCalledTimes(1); });
    const events: string[] = [];
    const teardown = runBoundary(Scope.close(scope, Exit.void))
      .then(() => { events.push("disposed"); });
    try {
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      expect(events).toEqual([]);
    } finally {
      finishRefresh();
      await teardown;
      await service.dispose();
    }
    expect(events).toEqual(["disposed"]);
    expect(service.getEnv()).toEqual(initial);
  });
});
