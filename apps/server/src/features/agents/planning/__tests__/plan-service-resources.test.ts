import "reflect-metadata";
import * as NodeCrypto from "node:crypto";
import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { afterEach, expect, it, vi } from "vitest";
import { runBoundary } from "@mcode/shared/effect";
import { ProviderOperationFailed } from "@mcode/providers";
import { hostRuntime } from "@mcode/shared/node/host-runtime";
import { openAgentStorageTestDatabase, agentStorageTestWriter, closeAgentStorageTestDatabases, registerAgentStorageTestProducer } from "../../__tests__/agent-storage-fixture.js";
import { AgentFeatureResources } from "../../composition/agent-feature-effects.js";
import { MessageRepo } from "../../conversation/persistence/message-repo.js";
import { AgentRuntimeCommandPort, AgentTurnCommandPort } from "../../orchestration/agent-turn-command-port.js";
import { ScopedPreGrantService } from "../../permissions/scoped-pre-grant.js";
import { WorkspaceRepo } from "../../../projects/persistence/workspace-repo.js";
import { ThreadRepo } from "../../../thread-control/persistence/thread-repo.js";
import { ThreadControlMutationReservationService } from "../../../thread-control/authority/thread-control-mutation-reservation-service.js";
import { PersistenceScope } from "../../../../runtime/persistence/persistence-scope.js";
import { PersistenceOperationError } from "../../../../runtime/persistence/sqlite/database-writer.js";
import { PlanFileWriter } from "../plan-file-writer.js";
import { PlanService, PlanServiceError, type PlanImplementRuntime } from "../plan-service.js";
import { PlanRepo } from "../persistence/plan-repo.js";
import { PlanImplementStore } from "../persistence/plan-implement-store.js";
import { planImplementWriteOperations } from "../persistence/plan-implement-write-operations.js";

const pushes = vi.hoisted(() => ({ observe: (_channel: string, _payload: unknown): void => {} }));
vi.mock("../../../../application/transport/push.js", () => ({
  broadcast: (channel: string, payload: unknown) => pushes.observe(channel, payload),
}));
vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, writeFile: vi.fn(actual.writeFile) };
});

const actualFS = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");

afterEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(NodeFSPromises.writeFile).mockReset().mockImplementation(actualFS.writeFile);
  pushes.observe = () => {};
  await closeAgentStorageTestDatabases();
});

async function fixture() {
  const db = openAgentStorageTestDatabase();
  const writer = agentStorageTestWriter(db);
  const persistence = new PersistenceScope();
  const scope = Scope.makeUnsafe();
  const context = await runBoundary(Layer.build(AgentFeatureResources.layer()).pipe(Scope.provide(scope)));
  const lifetime = Context.get(context, AgentFeatureResources).persistence(persistence);
  const closeServer = () => runBoundary(Scope.close(scope, Exit.void));
  registerAgentStorageTestProducer(db, async () => {
    await closeServer();
    await persistence.close();
  });
  const threads = new ThreadRepo(db, writer);
  const workspace = await new WorkspaceRepo(db, writer).create("Plan resources", process.cwd());
  const thread = await threads.create(workspace.id, "Planning", "direct", "main", false, "codex");
  const plans = new PlanRepo(db, writer);
  db.prepare("INSERT INTO messages (id, thread_id, role, content, sequence) VALUES (?, ?, ?, ?, ?)")
    .run("assistant", thread.id, "assistant", "Summary", 1);
  const ready = await plans.create(thread.id, "assistant", { title: "Original", contentMd: "# Original", captureSource: "fence" }, "codex");
  const files = new PlanFileWriter(id => plans.listByThread(id), () => NodePath.dirname(db.filename));
  files.bindResources(lifetime.resources, lifetime.runner);
  const service = new PlanService(writer, undefined, files, undefined, lifetime.resources, lifetime.runner);
  const input = { requestId: NodeCrypto.randomUUID(), threadId: thread.id, versionId: ready.id,
    expectedRevision: 0, target: "thread" as const };
  const draft = { threadId: thread.id, versionId: NodeCrypto.randomUUID(), baseVersionId: ready.id,
    baseRevision: 0, contentMd: "# Edited" };
  return { db, writer, persistence, lifetime, closeServer, threads, thread, plans, ready, files, service, input, draft };
}

it("joins a repeated fingerprint and replays its admitted receipt without reserving or dispatching again", async () => {
  const f = await fixture();
  const fingerprint = NodeCrypto.createHash("sha256").update(JSON.stringify({ threadId: f.thread.id,
    versionId: f.ready.id, expectedRevision: 0, target: "thread" })).digest("hex");
  const prepared = await f.writer.execute(planImplementWriteOperations.prepare, {
    input: f.input, fingerprint, planFilePath: f.files.path(f.thread.id),
  });
  if (!prepared.ok) throw new Error(prepared.code);
  new PlanImplementStore(f.db).acceptPlanImplement({ requestId: f.input.requestId, threadId: f.thread.id,
    messageId: prepared.request.messageId, turnId: "implement-turn", executionId: NodeCrypto.randomUUID() });
  const first = f.service.implement(f.input);
  expect(f.service.implement(f.input)).toBe(first);
  const expected = { requestId: f.input.requestId, versionId: f.ready.id, version: 1,
    targetThreadId: f.thread.id, messageId: prepared.request.messageId, nativePlanFile: null, state: "admitted" };
  await expect(first).resolves.toEqual(expected);
  await expect(f.service.implement(f.input)).resolves.toEqual(expected);
  await expect(f.service.implement({ ...f.input, expectedRevision: 1 })).rejects.toMatchObject({ code: "implement_request_conflict" });
  expect(f.plans.listByThread(f.thread.id).map(plan => ({ id: plan.id, status: plan.status })))
    .toEqual([{ id: f.ready.id, status: "accepted" }]);
});

it("compensates a reserved Implement when its snapshot write fails and replays the durable failure", async () => {
  const f = await fixture();
  const reservations = new ThreadControlMutationReservationService();
  const grants = new ScopedPreGrantService(hostRuntime);
  grants.issue({ threadId: f.thread.id, toolName: "Read", path: f.files.path(f.thread.id) });
  const runtime: PlanImplementRuntime = {
    threads: f.threads, reservations, grants, messages: new MessageRepo(f.db, f.writer),
    commands: new AgentTurnCommandPort(new AgentRuntimeCommandPort()),
    startups: { get: () => null },
    providers: { resolve: () => { throw new Error("Snapshot must precede provider preparation"); } },
    threadService: { delete: async () => { throw new Error("Source thread must remain"); } },
    git: { resolveHeadCommit: async () => { throw new Error("Source thread needs no worktree"); } },
  };
  const service = new PlanService(f.writer, undefined, f.files, runtime, f.lifetime.resources, f.lifetime.runner);
  const cause = Object.assign(new Error("snapshot refused"), { code: "EACCES" });
  const reservationsAtWrite: Array<string | undefined> = [];
  vi.mocked(NodeFSPromises.writeFile).mockImplementation(async () => {
    reservationsAtWrite.push(reservations.get(f.thread.id)?.state);
    throw cause;
  });
  await expect(service.implement(f.input)).rejects.toMatchObject({ code: "implement_failed", latestVersion: f.ready });
  expect(reservationsAtWrite[0]).toBe("activeTurn");
  expect(reservations.get(f.thread.id)).toBeUndefined();
  expect(grants.tryConsume({ threadId: f.thread.id, toolName: "Read", path: f.files.path(f.thread.id) })).toBe(false);
  expect(await f.writer.execute(planImplementWriteOperations.read, f.input.requestId))
    .toMatchObject({ status: "failed", failureCode: "EACCES" });
  const priorWrites = [...reservationsAtWrite];
  await expect(service.implement(f.input)).rejects.toMatchObject({ code: "implement_failed", latestVersion: f.ready });
  expect(reservationsAtWrite).toEqual(priorWrites);
  expect(f.threads.findById(f.thread.id)?.deleted_at).toBeNull();
});

it.each(["failure", "interruption"] as const)("compensates native plan preparation on %s without holding the source", async outcome => {
  const f = await fixture();
  const entered = Promise.withResolvers<void>();
  const cause = Object.assign(new Error("Native preparation refused"), { code: "EACCES" });
  const prepare = Effect.sync(() => entered.resolve()).pipe(Effect.andThen(outcome === "failure"
    ? Effect.fail(new ProviderOperationFailed({ provider: "codex", operation: "prepareImplement", cause }))
    : Effect.never));
  const reservations = new ThreadControlMutationReservationService();
  const grants = new ScopedPreGrantService(hostRuntime);
  const runtime: PlanImplementRuntime = {
    threads: f.threads, reservations, grants, messages: new MessageRepo(f.db, f.writer),
    commands: new AgentTurnCommandPort(new AgentRuntimeCommandPort()), startups: { get: () => null },
    providers: { resolve: () => ({ prepareImplement: () => prepare }) },
    threadService: { delete: async () => { throw new Error("Source thread must remain"); } },
    git: { resolveHeadCommit: async () => { throw new Error("Source thread needs no worktree"); } },
  };
  const service = new PlanService(f.writer, undefined, f.files, runtime, f.lifetime.resources, f.lifetime.runner);
  const response = expect(service.implement(f.input)).rejects.toMatchObject({ code: "implement_failed", latestVersion: f.ready });
  await entered.promise;
  if (outcome === "interruption") await f.lifetime.close();
  await response;
  expect(reservations.get(f.thread.id)).toBeUndefined();
  expect(f.plans.getById(f.ready.id)?.status).toBe("ready");
  expect(f.threads.findById(f.thread.id)?.deleted_at).toBeNull();
  const failed = await f.writer.execute(planImplementWriteOperations.read, f.input.requestId);
  expect(failed).toMatchObject({ status: "failed" });
  if (outcome === "failure") expect(failed).toMatchObject({ failureCode: "EACCES" });
});

it.each(["version", "comment"] as const)("commits an accepted %s before publishing through server disposal", async kind => {
  const f = await fixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const execute = f.writer.execute.bind(f.writer);
  vi.spyOn(f.writer, "execute").mockImplementation(async (operation, input) => {
    if (operation.name === (kind === "version" ? "plan.saveVersion" : "plan.comment.create")) {
      entered.resolve();
      await release.promise;
    }
    return execute(operation, input);
  });
  const publications: unknown[] = [];
  pushes.observe = channel => {
    if (channel === (kind === "version" ? "plan.versionUpserted" : "plan.commentsChanged")) {
      publications.push(kind === "version" ? f.plans.getById(f.draft.versionId)?.contentMd
        : f.plans.listComments(f.thread.id).map(comment => comment.body));
    }
  };
  const response = kind === "version" ? f.service.saveVersion(f.draft) : f.service.createComment({
    commentId: NodeCrypto.randomUUID(), versionId: f.ready.id, body: "Use dependency order",
    anchor: { kind: "text", start: 2, end: 10, quote: "Original", prefix: "# ", suffix: "", section: "Original" },
  });
  let atDisposal: unknown[] = [];
  let draining: Promise<void> | undefined;
  try {
    await entered.promise;
    await f.closeServer();
    expect(f.persistence.isClosed).toBe(false);
    expect(f.plans.listByThread(f.thread.id)).toEqual([f.ready]);
    expect(f.plans.listComments(f.thread.id)).toEqual([]);
    expect(publications).toEqual([]);
    draining = f.persistence.close().then(() => { atDisposal = [...publications]; });
  } finally { release.resolve(); }
  await response;
  await draining;
  expect(publications).toEqual(kind === "version" ? ["# Edited"] : [["Use dependency order"]]);
  expect(atDisposal).toEqual(publications);
  const late = await Promise.allSettled([f.service.saveVersion({ ...f.draft, versionId: NodeCrypto.randomUUID() })]);
  expect(late.map(result => result.status)).toEqual(["rejected"]);
});

it("retains the writer's original cause in typed failures and the existing Promise error", async () => {
  const f = await fixture();
  const cause = new Error("writer refused");
  vi.spyOn(f.writer, "execute").mockRejectedValue(cause);
  const result = await runBoundary(Effect.result(f.service.saveVersionEffect(f.draft)));
  if (result._tag !== "Failure") throw new Error("Expected a typed persistence failure");
  expect(result.failure).toBeInstanceOf(PersistenceOperationError);
  if (!(result.failure instanceof PersistenceOperationError)) throw new Error("Wrong persistence failure");
  expect(result.failure.cause).toBe(cause);
  await expect(f.service.saveVersion(f.draft)).rejects.toBe(cause);
  expect(f.plans.listByThread(f.thread.id)).toEqual([f.ready]);
});

it("preserves the plan conflict code and latest version at the Promise boundary", async () => {
  const f = await fixture();
  const response = f.service.saveVersion({ ...f.draft, baseRevision: 1 });
  await expect(response).rejects.toBeInstanceOf(PlanServiceError);
  await expect(response).rejects.toMatchObject({ code: "plan_conflict", latestVersion: f.ready });
});
