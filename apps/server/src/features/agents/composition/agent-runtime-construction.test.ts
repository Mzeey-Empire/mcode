import { afterEach, expect, it, vi } from "vitest";
import { createAgentFacade, createAgentRuntime } from "./agent-runtime-services.js";
import * as runtimeComposition from "./agent-runtime-services.js";
import { ThreadControlMutationReservationService } from "../../thread-control/index.js";
import type { McodeSessionAuthority } from "../../mcode-mcp/index.js";
import { forbidConstructorMetadata, withAgentTestComposition } from "../__tests__/agent-composition-fixture.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("constructs the facade without metadata and keeps admission on the shared runtime", async () => {
  const build = vi.spyOn(runtimeComposition, "createAgentFacade");
  await withAgentTestComposition(async (composition) => {
    await composition.agents.workers.whenReady();
    const workspace = await composition.repositories.projects.workspaces.create("Runtime construction", composition.db.filename);
    const thread = await composition.repositories.threads.threads.create(workspace.id, "Admission", "direct", "main");
    const runtime = composition.runtime;
    const existing = composition.agentFacade;
    expect(existing).toBe(build.mock.results[0]?.value);
    forbidConstructorMetadata();
    const service = createAgentFacade(runtime);
    for (const facade of [service, existing]) {
      const access = facade.runtimeAccess();
      expect(access.activeThreadIds()).toEqual([]);
      expect(access.activeTurnThreadIds()).toEqual([]);
      expect(access.runtimeSnapshots()).toEqual([]);
    }
    expect(runtime.providerInterruptionEnding()).toEqual({ cause: "provider_exited" });
    service.beginShutdown();
    expect(runtime.providerInterruptionEnding()).toEqual({ cause: "app_closed" });
    await expect(existing.sendMessage({ threadId: thread.id, content: "Too late" }))
      .rejects.toMatchObject({ reason: "unavailable" });
  });
});

it("constructs the runtime without metadata or early authorities and shares relocation suppression", async () => {
  const build = vi.spyOn(runtimeComposition, "createAgentRuntime");
  const buildFacade = vi.spyOn(runtimeComposition, "createAgentFacade");
  await withAgentTestComposition(async (composition) => {
    const inputs = build.mock.calls[0];
    if (!inputs) throw new Error("Production runtime was not composed");
    let authority: McodeSessionAuthority;
    let reservations: ThreadControlMutationReservationService;
    forbidConstructorMetadata();
    const runtimeInputs: Parameters<typeof createAgentRuntime> = [...inputs];
    runtimeInputs[8] = { activate: directive => authority.activate(directive), revoke: id => authority.revoke(id) };
    runtimeInputs[9] = {
        get: id => reservations.get(id),
        reserve: (id, state, token) => reservations.reserve(id, state, token),
        owns: (id, token, state) => reservations.owns(id, token, state),
        release: (id, token) => reservations.release(id, token),
        runIfOwned: (id, token, state, dispatch) => reservations.runIfOwned(id, token, state, dispatch),
        transition: (id, token, from, to) => reservations.transition(id, token, from, to),
      };
    const runtime = createAgentRuntime(...runtimeInputs);
    const service = createAgentFacade(runtime);
    expect(composition.agentFacade).toBe(buildFacade.mock.results[0]?.value);
    const access = service.runtimeAccess();
    expect(access.activeThreadIds()).toEqual([]);
    expect(access.activeTurnThreadIds()).toEqual([]);
    expect(access.runtimeSnapshots()).toEqual([]);
    expect(composition.runtime).toBe(build.mock.results[0]?.value);
    authority = composition.authority;
    reservations = new ThreadControlMutationReservationService();
    expect(runtime.shouldSuppressTurnEnded("moving-thread")).toBe(false);
    reservations.reserve("moving-thread", "moving", "00000000-0000-4000-8000-000000000001");
    expect(runtime.shouldSuppressTurnEnded("moving-thread")).toBe(true);
    expect(runtime.shouldSuppressTurnComplete("moving-thread")).toBe(true);
    reservations.release("moving-thread", "00000000-0000-4000-8000-000000000001");
    expect(runtime.shouldSuppressTurnEnded("moving-thread")).toBe(false);
    expect(runtime.shouldSuppressTurnComplete("moving-thread")).toBe(false);
  });
});
