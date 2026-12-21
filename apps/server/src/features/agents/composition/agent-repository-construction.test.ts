import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentPlanningRepositories, createAgentRepositories } from "./register-agent-repositories.js";
import * as repositoryComposition from "./register-agent-repositories.js";
import { forbidConstructorMetadata, withAgentTestComposition } from "../__tests__/agent-composition-fixture.js";
import { agentStorageTestWriter, closeAgentStorageTestDatabases, openAgentStorageTestDatabase } from "../__tests__/agent-storage-fixture.js";

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await closeAgentStorageTestDatabases();
});

describe("agent repository construction", () => {
  it("serves the feature-owned repositories through the production composition", async () => {
    const agent = vi.spyOn(repositoryComposition, "createAgentRepositories");
    const plans = vi.spyOn(repositoryComposition, "createAgentPlanningRepositories");
    await withAgentTestComposition(async (composition) => {
      const repositories = agent.mock.results[0]?.value;
      const planning = plans.mock.results[0]?.value;
      if (!repositories || !planning) throw new Error("Production repositories were not composed");
      expect(composition.repositories.agents.messages).toBe(repositories.messages);
      expect(composition.repositories.agents.toolCalls).toBe(repositories.toolCalls);
      expect(composition.repositories.agents.snapshots).toBe(repositories.snapshots);
      expect(composition.repositories.agents.thoughts).toBe(repositories.thoughts);
      expect(composition.repositories.agents.hooks).toBe(repositories.hooks);
      expect(composition.repositories.agents.tasks).toBe(repositories.tasks);
      expect(composition.repositories.planning.answers).toBe(planning.answers);
      expect(composition.repositories.planning.plans).toBe(planning.plans);
    });
  });

  it("constructs working repositories without reading reflection metadata", () => {
    const db = openAgentStorageTestDatabase();
    const writer = agentStorageTestWriter(db);
    forbidConstructorMetadata();

    const repositories = createAgentRepositories({ db, writer });
    const planning = createAgentPlanningRepositories({ db, writer });

    expect(repositories.messages.listIncludingInternal("missing")).toEqual([]);
    expect(repositories.toolCalls.listByMessage("missing")).toEqual([]);
    expect(repositories.snapshots.listByThread("missing")).toEqual([]);
    expect(repositories.thoughts.listByMessage("missing")).toEqual([]);
    expect(repositories.hooks.listByMessage("missing")).toEqual([]);
    expect(repositories.tasks.get("missing")).toBeNull();
    expect(planning.answers.isAnswered("missing")).toBe(false);
    expect(planning.plans.listByThread("missing")).toEqual([]);
  });
});
