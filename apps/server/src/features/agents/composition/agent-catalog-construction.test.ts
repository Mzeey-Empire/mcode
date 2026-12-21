import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { Context, Exit, Layer, Scope } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getDefaultSettings } from "@mcode/contracts/models/settings";
import type { ScriptedProviderRegistry } from "../orchestration/__tests__/scripted-provider.js";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { hostRuntime } from "@mcode/shared/node/host-runtime";
import { UtilityCompletionService } from "../../../shared/completion/utility-completion-service.js";
import { nativeProviderFixture } from "../orchestration/__tests__/native-provider-fixture.js";
import { AgentFeatureResources } from "./agent-feature-effects.js";
import { createAgentPreGrants, createAgentRecap, createAgentSkills } from "./agent-catalog-services.js";
import * as catalog from "./agent-catalog-services.js";
import { forbidConstructorMetadata, withAgentTestComposition } from "../__tests__/agent-composition-fixture.js";

vi.mock("node:fs", async (importOriginal) => {
  const filesystem = await importOriginal<typeof import("node:fs")>();
  return { ...filesystem, watch: vi.fn(filesystem.watch) };
});

const runner = { run: runBoundary, start: startBoundary };
const scopes: Scope.Closeable[] = [];
const directories: string[] = [];

afterEach(async () => {
  for (const scope of scopes.splice(0)) await runBoundary(Scope.close(scope, Exit.void));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const directory of directories.splice(0)) NodeFS.rmSync(directory, { recursive: true, force: true });
});

async function catalogInputs() {
  const scope = Scope.makeUnsafe();
  scopes.push(scope);
  const context = await runBoundary(Layer.build(AgentFeatureResources.layer()).pipe(Scope.provide(scope)));
  const features = Context.get(context, AgentFeatureResources);
  const providers: ScriptedProviderRegistry = {
    resolve: () => { throw new Error("No provider in catalog construction tests"); },
    resolveAll: () => [], shutdown: async () => {},
  };
  const nativeProviders = nativeProviderFixture(providers);
  const utility = new UtilityCompletionService({ get: getDefaultSettings }, nativeProviders, { assertUsable: async () => {} }, runner);
  return { scope, features, utility };
}

describe("agent catalog construction", () => {
  it("serves the feature-owned catalog, recap and grant objects through the production composition", async () => {
    const skills = vi.spyOn(catalog, "createAgentSkills");
    const grants = vi.spyOn(catalog, "createAgentPreGrants");
    const recap = vi.spyOn(catalog, "createAgentRecap");
    await withAgentTestComposition(async (composition) => {
      expect(composition.agents.skills.skills).toBe(skills.mock.results[0]?.value.skills);
      expect(composition.agents.skills.watcher).toBe(skills.mock.results[0]?.value.watcher);
      expect(composition.grants).toBe(grants.mock.results[0]?.value);
      expect(grants).toHaveBeenCalledTimes(1);
      expect(composition.recap).toBe(recap.mock.results[0]?.value);
    });
  });

  it("constructs without metadata and consumes one-shot permissions only once", async () => {
    const { features, utility } = await catalogInputs();
    forbidConstructorMetadata();
    createAgentSkills(features, runner);
    const grants = createAgentPreGrants(hostRuntime);
    const recap = createAgentRecap(utility, runner);

    const grant = { threadId: "thread", toolName: "Read", path: NodePath.resolve("plan.md") };
    grants.issue(grant);
    const alias = grants;
    expect(alias.tryConsume({ ...grant, path: NodePath.resolve("other.md") })).toBe(false);
    expect(alias.tryConsume(grant)).toBe(true);
    expect(grants.tryConsume(grant)).toBe(false);

    await utility.dispose();
    await expect(recap.generate({
      threadId: "thread", messages: [{ role: "user", content: "Finish the release" }], previousRecap: null,
    })).rejects.toBeInstanceOf(Error);
  });

  it("starts no watcher during construction and releases an explicitly started watcher with its feature scope", async () => {
    const { scope, features } = await catalogInputs();
    const watch = vi.mocked(NodeFS.watch);
    watch.mockClear();
    const services = createAgentSkills(features, runner);
    expect(watch).toHaveBeenCalledTimes(0);

    const scratch = NodePath.resolve(import.meta.dirname, "../../../../../..", ".dev");
    NodeFS.mkdirSync(scratch, { recursive: true });
    const directory = NodeFS.mkdtempSync(NodePath.join(scratch, "catalog-construction-"));
    directories.push(directory);
    await services.watcher.watch(directory);
    expect(watch).toHaveBeenCalledTimes(1);
    const watcher = watch.mock.results[0]?.value;
    if (!watcher) throw new Error("File watcher was not acquired");
    const close = vi.spyOn(watcher, "close");
    expect(close).toHaveBeenCalledTimes(0);

    await runBoundary(Scope.close(scope, Exit.void));
    expect(close).toHaveBeenCalledTimes(1);
    await services.watcher.watch(directory);
    expect(watch).toHaveBeenCalledTimes(1);
  });
});
