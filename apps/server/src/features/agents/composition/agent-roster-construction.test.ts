import { Context, Exit, Layer, Scope } from "effect";
import { runBoundary } from "@mcode/shared/effect";
import { afterEach, expect, it, vi } from "vitest";
import { nativeProviderFixture } from "../orchestration/__tests__/native-provider-fixture.js";
import { createAgentRosterTestParent, forbidConstructorMetadata, withAgentTestComposition } from "../__tests__/agent-composition-fixture.js";
import { AgentFeatureResources } from "./agent-feature-effects.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("constructs one roster without metadata and retains observers until protected persistence closes", async () => {
  const scope = Scope.makeUnsafe();
  const context = await runBoundary(Layer.build(AgentFeatureResources.layer()).pipe(Scope.provide(scope)));
  try {
    forbidConstructorMetadata();
    await withAgentTestComposition(async (composition) => {
      Object.assign(composition.providerResources.nativeRegistry, nativeProviderFixture({
        resolve: () => { throw new Error("No provider operation expected"); },
        resolveAll: () => [], shutdown: async () => {},
      }));
      const roster = composition.agents.roster;
      const parent = await createAgentRosterTestParent(composition);
      const request = { owningParentThreadId: parent.id };
      expect(roster.loadRoster(request).revision).toBe(0);
      composition.agents.featureEffects.subagentToolChanged(parent.id, "unrelated");
      expect(roster.loadRoster(request).revision).toBe(0);
      composition.agents.featureEffects.subagentToolChanged(parent.id, "agent");
      expect(roster.loadRoster(request).revision).toBe(1);
      let observers = 0;
      roster.observeCommittedEvents(() => {
        observers++;
        return () => { observers--; };
      });
      expect(observers).toBe(1);
      await runBoundary(Scope.close(scope, Exit.void));
      expect(observers).toBe(1);
      await composition.canonicalWriter.close();
      await composition.persistenceScope.close();
      expect(observers).toBe(0);
      roster.observeCommittedEvents(() => {
        observers++;
        return () => { observers--; };
      });
      expect(observers).toBe(0);
    }, { agentFeatureResources: Context.get(context, AgentFeatureResources) });
  } finally {
    await runBoundary(Scope.close(scope, Exit.void));
  }
});
