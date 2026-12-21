import { createAgentPlanningQuestions, createAgentPlanTurns } from "./agent-planning-services.js";
import * as planningComposition from "./agent-planning-services.js";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockMessage } from "@mcode/contracts/testing";
import { PersistenceScope } from "../../../runtime/persistence/persistence-scope.js";
import { MessageRepo } from "../conversation/persistence/message-repo.js";
import { PlanQuestionAnswersRepo } from "../planning/persistence/plan-question-answers-repo.js";
import { agentStorageTestWriter, closeAgentStorageTestDatabases, openAgentStorageTestDatabase } from "../__tests__/agent-storage-fixture.js";

import { AgentFeatureResources } from "./agent-feature-effects.js";
import { nativeProviderFixture } from "../orchestration/__tests__/native-provider-fixture.js";
import { forbidConstructorMetadata, withAgentTestComposition } from "../__tests__/agent-composition-fixture.js";
import { ThreadRepo } from "../../thread-control/persistence/thread-repo.js";
import { PlanRepo } from "../planning/persistence/plan-repo.js";
import { AgentRuntimeCommandPort, AgentTurnCommandPort } from "../orchestration/agent-turn-command-port.js";

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await closeAgentStorageTestDatabases();
});

describe("agent planning construction", () => {
  it("shares native plan admission state at first use and stops provider reads at feature disposal", async () => {
    await runBoundary(Effect.scoped(Effect.gen(function* () {
      const scope = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
      const context = yield* Layer.build(AgentFeatureResources.layer()).pipe(Scope.provide(scope));
      const db = openAgentStorageTestDatabase();
      const writer = agentStorageTestWriter(db);
      const threads = new ThreadRepo(db, writer);
      const messages = new MessageRepo(db, writer);
      const answers = new PlanQuestionAnswersRepo(db, writer);
      const planRepository = new PlanRepo(db, writer);
      const persistence = new PersistenceScope();
      const questions = createAgentPlanningQuestions(messages, answers, persistence);
      const commands = new AgentTurnCommandPort(new AgentRuntimeCommandPort());
      let enabled = true;
      const reads: string[] = [];
      const providers = nativeProviderFixture({
        resolve: (id) => {
          reads.push(id);
          return {
            id, descriptor: { id, capabilities: [] }, subagentReporting: null, supportsCompletion: false,
            maxInputCharactersPerTurn: 100_000, sendTurn: async () => { throw new Error("Unexpected provider turn"); },
            stopSession: async () => {}, shutdown: async () => {}, listModels: async () => [], on: () => {},
            supportsNativePlanQuestions: async () => enabled,
          };
        },
        resolveAll: () => [], shutdown: async () => {},
      });
      forbidConstructorMetadata();
      const plans = createAgentPlanTurns(
        threads, providers, questions, planRepository, commands,
        Context.get(context, AgentFeatureResources), { run: runBoundary, start: startBoundary },
      );
      yield* Effect.promise(() => plans.prepareNativeQuestions("thread", "codex"));
      expect(plans.usesNativeQuestions("thread")).toBe(true);
      enabled = false;
      yield* Effect.promise(() => plans.prepareNativeQuestions("thread", "codex"));
      expect(plans.usesNativeQuestions("thread")).toBe(false);
      yield* Scope.close(scope, Exit.void);
      enabled = true;
      yield* Effect.promise(() => plans.prepareNativeQuestions("closed-thread", "codex"));
      expect(plans.usesNativeQuestions("closed-thread")).toBe(false);
      expect(reads).toEqual(["codex", "codex"]);
    })));
  });

  it("shares accepted question context with plan turns without reading constructor metadata", async () => {
    const buildQuestions = vi.spyOn(planningComposition, "createAgentPlanningQuestions");
    const buildPlans = vi.spyOn(planningComposition, "createAgentPlanTurns");
    forbidConstructorMetadata();
    await withAgentTestComposition(async (composition) => {
      const questions = buildQuestions.mock.results[0]?.value;
      const alias = buildPlans.mock.calls[0]?.[2];
      if (!questions || !alias) throw new Error("Production planning services were not composed");
      expect(composition.agents.plans).toBe(buildPlans.mock.results[0]?.value);
      expect(alias.findLatestPlanQuestionsMessageId("thread")).toBeNull();
      const accepted = createMockMessage({
        id: "accepted-question", thread_id: "thread", role: "assistant",
        content: '```plan-questions\n[{"id":"storage","question":"Which storage?","options":[{"id":"sqlite","title":"SQLite"}]}]\n```',
      });
      questions.bindAcceptedProgress({
        latestAssistantMessage: () => accepted, markPlanAnswered: () => false,
      });

      expect(composition.agents.questions).toBe(questions);
      expect(alias).toBe(questions);
      const answer = alias.buildAnswerPayload("thread", [{ questionId: "storage", selectedOptionId: "sqlite", freeText: null }]);
      expect(answer.markPlanAnswerForMessageId).toBe("accepted-question");
      expect(answer.content).toContain("**Which storage?**: SQLite");
      expect(alias.findLatestPlanQuestionsMessageId("other-thread")).toBeNull();
    });
  });
});
