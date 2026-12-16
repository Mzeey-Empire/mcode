import { nativeProviderFixture } from "../../orchestration/__tests__/native-provider-fixture.js";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderId } from "@mcode/contracts/providers/interfaces";
import type { ScriptedProvider, ScriptedProviderRegistry } from "../../orchestration/__tests__/scripted-provider.js";
import { hostRuntime } from "@mcode/shared/node/host-runtime";
import { openAgentStorageTestDatabase, agentStorageTestWriter, closeAgentStorageTestDatabases, createTestParentStartOwner } from "../../__tests__/agent-storage-fixture.js";
import { CanonicalAgentBoundary } from "../../canonical/canonical-agent-boundary.js";
import { CanonicalAgentWriterClient } from "../../canonical/canonical-agent-writer-client.js";
import { ThreadRepo } from "../../../thread-control/persistence/thread-repo.js";
import { WorkspaceRepo } from "../../../projects/persistence/workspace-repo.js";
import { MessageRepo } from "../../conversation/persistence/message-repo.js";
import { AttachmentService } from "../../../attachments/storage/attachment-service.js";
import { SettingsService } from "../../../settings/settings-service.js";
import { ProviderAvailabilityService } from "../../../providers/availability/provider-availability-service.js";
import { GitWorktreeService } from "../../../projects/git/git-worktree-service.js";
import { FakeGitExecutor } from "../../../projects/git/execution/fake-git-executor.js";
import { PlanTurnService } from "../../planning/plan-turn-service.js";
import { PlanQuestionService } from "../../planning/plan-question-service.js";
import { PlanRepo } from "../../planning/persistence/plan-repo.js";
import { PlanQuestionAnswersRepo } from "../../planning/persistence/plan-question-answers-repo.js";
import { GoalLifecycleService } from "../../goals/goal-lifecycle-service.js";
import { AgentRuntimeCommandPort, AgentTurnCommandPort } from "../../orchestration/agent-turn-command-port.js";
import { TurnRevertStore } from "../persistence/turn-revert-store.js";
import { TurnAdmissionDispatchCoordinator, type TurnRuntimeAdmissionAuthority } from "../turn-admission-dispatch-coordinator.js";

let directory: string;
let settings: SettingsService;

beforeEach(async () => {
  directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-admission-cwd-"));
  vi.stubEnv("MCODE_DATA_DIR", directory);
  settings = new SettingsService();
  await settings.load();
});
afterEach(async () => {
  await settings.dispose();
  await closeAgentStorageTestDatabases();
  vi.unstubAllEnvs();
  NodeFS.rmSync(directory, { recursive: true, force: true });
});

async function admitIn(workspacePath: string) {
  const db = openAgentStorageTestDatabase();
  const writer = agentStorageTestWriter(db);
  const threads = new ThreadRepo(db, writer);
  const workspaces = new WorkspaceRepo(db, writer);
  const messages = new MessageRepo(db, writer);
  const workspace = await workspaces.create("Cwd fixture", workspacePath, false);
  const thread = await threads.create(workspace.id, "Cwd", "direct", "main", false, "codex");
  const sendTurn = vi.fn(async () => {});
  const provider: ScriptedProvider = Object.assign(new NodeEvents.EventEmitter(), {
    id: "codex" as ProviderId, descriptor: { id: "codex" as ProviderId, capabilities: [] }, supportsCompletion: false,
    maxInputCharactersPerTurn: 100_000,
    sendTurn, stopSession: () => {}, shutdown: () => {}, listModels: async () => [],
  });
  const providers: ScriptedProviderRegistry = { resolve: () => provider, resolveAll: () => [provider], shutdown: async () => {} };
  const nativeProviders = nativeProviderFixture(providers);
  const worktrees = new GitWorktreeService(workspaces, new FakeGitExecutor(), hostRuntime);
  const client = new CanonicalAgentWriterClient(writer);
  const canonical = new CanonicalAgentBoundary(db, writer, client, () => {});
  const commands = new AgentRuntimeCommandPort();
  const plans = new PlanTurnService(threads, nativeProviders, new PlanQuestionService(messages, new PlanQuestionAnswersRepo(db, writer)), new PlanRepo(db, writer), new AgentTurnCommandPort(commands));
  const admission = new TurnAdmissionDispatchCoordinator(
    threads, workspaces, messages, new TurnRevertStore(db), worktrees, new AttachmentService(), nativeProviders,
    new ProviderAvailabilityService(settings, nativeProviders), canonical, settings, plans,
    new GoalLifecycleService(threads, nativeProviders, writer, commands, canonical), undefined, undefined,
    hostRuntime.platform, { listModels: async () => [] }, createTestParentStartOwner(db),
  );
  const reserve = vi.fn(() => ({ threadId: thread.id, turnExecutionId: NodeCrypto.randomUUID(), mutationReservationToken: NodeCrypto.randomUUID(), generation: 1 }));
  const activate = vi.fn();
  const runtime: TurnRuntimeAdmissionAuthority = {
    reserve, activate, abort: async () => {}, release: () => {}, owns: () => true,
  };
  const outcome = admission.admit({ threadId: thread.id, content: "Go", model: "gpt-5.4", messageId: NodeCrypto.randomUUID() }, runtime);
  return { outcome, activate, sendTurn };
}

describe("turn admission working directory", () => {
  it("admits a turn whose workspace is an existing directory", async () => {
    const { outcome } = await admitIn(directory);
    expect((await outcome).kind).toBe("dispatch");
  });

  it("refuses a workspace directory that does not exist", async () => {
    const missing = NodePath.join(directory, "gone");
    const { outcome, activate, sendTurn } = await admitIn(missing);
    await expect(outcome).rejects.toThrow(`cwd is not a valid absolute directory: ${missing}`);
    expect(activate).not.toHaveBeenCalled();
    expect(sendTurn).not.toHaveBeenCalled();
  });

  it("refuses a workspace path that is a regular file", async () => {
    const regular = NodePath.join(directory, "file.txt");
    NodeFS.writeFileSync(regular, "not a directory");
    const { outcome, activate, sendTurn } = await admitIn(regular);
    await expect(outcome).rejects.toThrow(`cwd is not a valid absolute directory: ${regular}`);
    expect(activate).not.toHaveBeenCalled();
    expect(sendTurn).not.toHaveBeenCalled();
  });

  it("refuses a path beneath a regular file with the same message", async () => {
    const regular = NodePath.join(directory, "file.txt");
    NodeFS.writeFileSync(regular, "not a directory");
    const beneath = NodePath.join(regular, "child");
    const { outcome, activate, sendTurn } = await admitIn(beneath);
    await expect(outcome).rejects.toThrow(`cwd is not a valid absolute directory: ${beneath}`);
    expect(activate).not.toHaveBeenCalled();
    expect(sendTurn).not.toHaveBeenCalled();
  });

  it("refuses a relative workspace path", async () => {
    const { outcome, activate, sendTurn } = await admitIn("relative/dir");
    await expect(outcome).rejects.toThrow("cwd is not a valid absolute directory: relative/dir");
    expect(activate).not.toHaveBeenCalled();
    expect(sendTurn).not.toHaveBeenCalled();
  });
});
