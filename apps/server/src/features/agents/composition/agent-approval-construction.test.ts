import { Context, Effect, Exit, Layer, Scope } from "effect";
import * as NodePath from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runBoundary } from "@mcode/shared/effect";
import type { NativeProviderEvents } from "@mcode/providers";
import type { ApprovalRequest, ApprovalRequestBody, ApprovalRequestEnvelope, ApprovalRespondResult, ApprovalResponse } from "@mcode/contracts/models/approval";
import { nativeProviderFixture } from "../orchestration/__tests__/native-provider-fixture.js";
import { forbidConstructorMetadata, withAgentTestComposition } from "../__tests__/agent-composition-fixture.js";
import { AgentFeatureResources } from "./agent-feature-effects.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("constructs approvals without metadata at first use and retains the feature lifetime", async () => {
  await runBoundary(Effect.scoped(Effect.gen(function* () {
    const scope = yield* Scope.make();
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
    const context = yield* Layer.build(AgentFeatureResources.layer()).pipe(Scope.provide(scope));
    const body: ApprovalRequestBody = {
      requestedAt: "2026-10-10T10:00:00Z", subject: { kind: "command", command: "bun run lint" },
      choices: [{ id: "allow", intent: "allow_once", label: "Allow once" },
        { id: "deny", intent: "deny", label: "Reject once" }], origin: { kind: "agent" },
    };
    const pending: ApprovalRequestEnvelope = { requestId: "approval", threadId: "owner", body };
    const replies: ApprovalResponse[] = [];
    const provider = {
      id: "cursor" as const, descriptor: { id: "cursor" as const, capabilities: [] }, subagentReporting: null,
      supportsCompletion: false, maxInputCharactersPerTurn: 16_000,
      sendTurn: async () => { throw new Error("No provider turn expected"); },
      stopSession: async () => {}, shutdown: async () => {}, listModels: async () => [],
      on: <Event extends keyof NativeProviderEvents>(_event: Event, _handler: (payload: NativeProviderEvents[Event]) => void) => () => {},
      listPendingApprovals: (threadId?: string) => threadId === undefined || threadId === "owner" ? [pending] : [],
      resolveApproval: async (_requestId: string, response: ApprovalResponse): Promise<ApprovalRespondResult> => {
        replies.push(response);
        return { status: "resolved" };
      },
    };
    forbidConstructorMetadata();
    yield* Effect.promise(() => withAgentTestComposition(async (composition) => {
      Object.assign(composition.providerResources.nativeRegistry, nativeProviderFixture({
        resolve: () => provider, resolveAll: () => [provider], shutdown: async () => {},
      }));
      const approvals = composition.agents.approvals;
      const published: ApprovalRequest[] = [];
      approvals.start({ publishApprovalRequest: (request) => { published.push(request); }, publishApprovalResolved: () => {}, stopSession: async () => {} });
      const publish = vi.spyOn(approvals, "publish");
      const workspace = await composition.repositories.projects.workspaces.create("Approval sharing", NodePath.dirname(composition.db.filename));
      const thread = await composition.repositories.threads.threads.create(workspace.id, "Approval sharing", "direct", "main", false, "cursor");
      const approvalId = await composition.repositories.threads.approvals.createStop({
        threadId: thread.id, workspaceId: workspace.id, turnId: "turn", callerId: "fixture",
        execution: { providerId: "cursor", modelId: "fixture", permissionMode: "supervised", interactionMode: "build" },
      });
      composition.threadControl.control.publishThreadApproval(approvalId);
      expect(publish.mock.contexts[0]).toBe(approvals);
      expect(published).toMatchObject([{ requestId: approvalId, threadId: thread.id }]);
      expect(approvals.listPendingApprovals("owner")).toEqual([{
        ...body, requestId: "approval", threadId: "owner", providerId: "cursor",
      }]);
      expect(approvals.listPendingApprovals("other")).toEqual([]);
      await runBoundary(Scope.close(scope, Exit.void));
      expect(replies).toEqual([{ autoDeny: "unreadable" }]);
      expect(approvals.listPendingApprovals("owner")).toEqual([]);
      expect(await approvals.respondToApproval("approval", { autoDeny: "unreadable" })).toEqual({ status: "not_pending" });
    }, { agentFeatureResources: Context.get(context, AgentFeatureResources) }));
  })));
});
