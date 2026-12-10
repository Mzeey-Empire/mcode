import "reflect-metadata";
import { nativeProviderFixture } from "../../orchestration/__tests__/native-provider-fixture.js";
import * as NodeEvents from "node:events";
import { Cause, Context, Effect, Exit, Fiber, Layer, Scope } from "effect";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentEvent } from "@mcode/contracts/events/agent-event";
import type { ScriptedProvider, ScriptedProviderRegistry } from "../../orchestration/__tests__/scripted-provider.js";
import type { NativePlanQuestionBatch, PlanQuestionHandler } from "@mcode/contracts/models/plan-questions";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { ProviderOperationFailed } from "@mcode/providers";
import { openAgentStorageTestDatabase, agentStorageTestWriter, closeAgentStorageTestDatabases, registerAgentStorageTestProducer } from "../../__tests__/agent-storage-fixture.js";
import { AgentFeatureResources } from "../../composition/agent-feature-effects.js";
import { MessageRepo } from "../../conversation/persistence/message-repo.js";
import { AgentRuntimeCommandPort, AgentTurnCommandPort } from "../../orchestration/agent-turn-command-port.js";
import { WorkspaceRepo } from "../../../projects/persistence/workspace-repo.js";
import { ThreadRepo } from "../../../thread-control/persistence/thread-repo.js";
import { PersistenceScope } from "../../../../runtime/persistence/persistence-scope.js";
import { PersistenceOperationError } from "../../../../runtime/persistence/sqlite/database-writer.js";
import { PlanRepo } from "../persistence/plan-repo.js";
import { PlanQuestionAnswersRepo } from "../persistence/plan-question-answers-repo.js";
import { PlanQuestionService } from "../plan-question-service.js";
import { PlanTurnService } from "../plan-turn-service.js";

afterEach(closeAgentStorageTestDatabases);

async function fixture() {
  const db = openAgentStorageTestDatabase();
  const writer = agentStorageTestWriter(db);
  const persistence = new PersistenceScope();
  const scope = Scope.makeUnsafe();
  registerAgentStorageTestProducer(db, async () => {
    await runBoundary(Scope.close(scope, Exit.void));
    await persistence.close();
  });
  const context = await runBoundary(Layer.build(AgentFeatureResources.layer()).pipe(Scope.provide(scope)));
  const resources = Context.get(context, AgentFeatureResources);
  const threads = new ThreadRepo(db, writer);
  const workspace = await new WorkspaceRepo(db, writer).create("Questions", process.cwd());
  const thread = await threads.create(workspace.id, "Planning", "direct", "main", false, "codex");
  await threads.updateSettings(thread.id, { interaction_mode: "plan" });
  await threads.updatePlanPhase(thread.id, "planning");
  const messages = new MessageRepo(db, writer);
  const records = new PlanQuestionAnswersRepo(db, writer);
  const questions = new PlanQuestionService(messages, records, persistence);
  let handler: PlanQuestionHandler | undefined;
  const replies: string[] = [];
  const provider: ScriptedProvider = Object.assign(new NodeEvents.EventEmitter(), {
    id: "codex" as const, descriptor: { id: "codex" as const, capabilities: [] },
    supportsCompletion: false, maxInputCharactersPerTurn: 100_000,
    sendTurn: async () => {}, stopSession: () => {}, shutdown: () => {}, listModels: async () => [],
    bindPlanQuestions: (value: PlanQuestionHandler) => { handler = value; },
    respondToPlanQuestions: async (_threadId: string, requestId: string) => {
      replies.push(requestId);
      await callbacks().settled(batch, "answered");
      return true;
    },
  });
  const providers: ScriptedProviderRegistry = { resolve: () => provider, resolveAll: () => [provider], shutdown: async () => {} };
  const nativeProviders = nativeProviderFixture(providers);
  const turns = new PlanTurnService(threads, nativeProviders, questions, new PlanRepo(db, writer),
    new AgentTurnCommandPort(new AgentRuntimeCommandPort()), resources, { run: runBoundary, start: startBoundary });
  const published: AgentEvent[] = [];
  turns.bindNativeQuestions(event => published.push(event));
  const batch: NativePlanQuestionBatch = {
    requestId: "4ad86baf-7ada-4eca-a680-f57d416b12bb", threadId: thread.id,
    questions: [{ id: "4ad86baf-7ada-4eca-a680-f57d416b12bb:tone", category: "Tone", question: "Which greeting?",
      options: [{ id: "brief", title: "Brief", description: "One sentence" }, { id: "detailed", title: "Detailed", description: "A paragraph" }] }],
  };
  function callbacks(): PlanQuestionHandler {
    if (!handler) throw new Error("Native callbacks were not bound");
    return handler;
  }
  const close = () => runBoundary(Scope.close(scope, Exit.void));
  const answer = () => turns.answerQuestions(thread.id, [{ questionId: batch.questions[0]!.id, selectedOptionId: "brief", freeText: null }]);
  return { writer, persistence, scope, thread, threads, messages, records, questions, turns, nativeProviders, published, replies, batch, callbacks, close, answer };
}

it.each(["answer", "dismiss"])("expires a native question when its %s program fails and preserves the cause", async (command) => {
  const f = await fixture();
  await f.callbacks().requested(f.batch);
  const cause = new Error("Native question transport disconnected");
  const provider = f.nativeProviders.resolve("codex");
  vi.spyOn(f.nativeProviders, "resolve").mockReturnValue({
    ...provider,
    respondToPlanQuestions: () => Effect.gen(function* () {
      yield* Effect.promise(() => f.callbacks().settled(f.batch, "expired"));
      return yield* Effect.fail(new ProviderOperationFailed({ provider: "codex", operation: "respondToPlanQuestions", cause }));
    }),
  });
  await expect(command === "answer" ? f.answer() : f.turns.dismissQuestions(f.thread.id)).rejects.toBe(cause);
  expect(f.records.pendingNative(f.thread.id)).toEqual([]);
  expect(f.threads.findById(f.thread.id)?.plan_phase).toBe(null);
  expect(f.replies).toEqual([]);
});

it("commits an accepted answer on PersistenceScope when feature disposal interrupts its settlement", async () => {
  const f = await fixture();
  await f.callbacks().requested(f.batch);
  const accepted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const execute = f.writer.execute.bind(f.writer);
  vi.spyOn(f.writer, "execute").mockImplementation(async (operation, input) => {
    accepted.resolve();
    await release.promise;
    return execute(operation, input);
  });
  const response = f.questions.settleNative(f.batch, "answered");
  const waiter = await runBoundary(Effect.forkIn(Effect.promise(() => response), f.scope, { startImmediately: true }));
  await accepted.promise;
  await f.close();
  try {
    const exit = await runBoundary(Fiber.await(waiter));
    if (Exit.isSuccess(exit)) throw new Error("Disposal did not interrupt the settlement waiter");
    expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(f.persistence.isClosed).toBe(false);
    expect(f.published).toEqual([]);
    expect(f.records.pendingNative(f.thread.id)).toEqual([f.batch]);
  } finally {
    release.resolve();
  }
  await expect(response).resolves.toMatchObject({ thread_id: f.thread.id, content: "Answered 1 question" });
  expect(f.records.pendingNative(f.thread.id)).toEqual([]);
  expect(f.messages.listByThread(f.thread.id).messages.map(message => message.content)).toEqual(["Answered 1 question"]);
  expect(f.threads.findById(f.thread.id)?.plan_phase).toBe("planning");
});

it("exposes the original answers write cause as PersistenceFailure and preserves the Promise error", async () => {
  const f = await fixture();
  await f.callbacks().requested(f.batch);
  const cause = new Error("Answers write refused");
  vi.spyOn(f.writer, "execute").mockRejectedValue(cause);
  const failure = await runBoundary(f.records.settleNativeEffect(f.batch, "answered").pipe(
    Effect.match({ onSuccess: () => null, onFailure: error => error }),
  ));
  expect(failure).toBeInstanceOf(PersistenceOperationError);
  expect(failure?.cause).toBe(cause);
  await expect(f.questions.settleNative(f.batch, "answered")).rejects.toBe(cause);
  expect(f.records.pendingNative(f.thread.id)).toEqual([f.batch]);
  expect(f.messages.listByThread(f.thread.id).messages).toEqual([]);
});

it("ignores a native answer and callbacks after disposal without throwing past the facade", async () => {
  const f = await fixture();
  await f.callbacks().requested(f.batch);
  await f.close();
  await expect(f.answer()).resolves.toBeUndefined();
  await expect(f.callbacks().settled(f.batch, "answered")).resolves.toBeUndefined();
  await expect(f.callbacks().requested({ ...f.batch, requestId: "5ad86baf-7ada-4eca-a680-f57d416b12bb" })).resolves.toBeUndefined();
  expect(f.replies).toEqual([]);
  expect(f.published).toEqual([]);
  expect(f.records.pendingNative(f.thread.id)).toEqual([f.batch]);
  expect(f.messages.listByThread(f.thread.id).messages).toEqual([]);
  expect(f.threads.findById(f.thread.id)?.plan_phase).toBe("questions");
});

it("publishes a native settlement only after its receipt write acknowledges", async () => {
  const f = await fixture();
  await f.callbacks().requested(f.batch);
  const committed = Promise.withResolvers<void>();
  const acknowledge = Promise.withResolvers<void>();
  const execute = f.writer.execute.bind(f.writer);
  vi.spyOn(f.writer, "execute").mockImplementation(async (operation, input) => {
    const result = await execute(operation, input);
    committed.resolve();
    await acknowledge.promise;
    return result;
  });
  const settlement = f.callbacks().settled(f.batch, "answered");
  await committed.promise;
  try {
    expect(f.records.pendingNative(f.thread.id)).toEqual([]);
    expect(f.messages.listByThread(f.thread.id).messages.map(message => message.content)).toEqual(["Answered 1 question"]);
    expect(f.published).toEqual([]);
  } finally {
    acknowledge.resolve();
  }
  await settlement;
  expect(f.published).toEqual([expect.objectContaining({ type: "system", threadId: f.thread.id,
    subtype: "plan.questions.settled", message: "Answered 1 question", messageId: f.messages.listByThread(f.thread.id).messages[0]!.id })]);
});
