import { Context, Effect, Exit, Layer, Scope } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { CanonicalAgentEventEnvelopeSchema } from "@mcode/contracts/compat/agent-model";
import { notifyCommittedCanonicalEvents } from "../canonical/committed-canonical-events.js";
import { AgentResources } from "./agent-resources.js";
import { createAgentTurnServices } from "./agent-turn-services.js";
import * as turnComposition from "./agent-turn-services.js";
import { createAgentRosterTestParent, forbidConstructorMetadata, withAgentTestComposition } from "../__tests__/agent-composition-fixture.js";

const runner = { run: runBoundary, start: startBoundary };

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function withTurnComposition(
  test: (composition: Parameters<Parameters<typeof withAgentTestComposition>[0]>[0], inputs: Parameters<typeof createAgentTurnServices>[0]) => Promise<void>,
) {
  const build = vi.spyOn(turnComposition, "createAgentTurnServices");
  await withAgentTestComposition(async (composition) => {
    const inputs = build.mock.calls[0]?.[0];
    if (!inputs) throw new Error("Production turn services were not composed");
    await test(composition, inputs);
  });
}

describe("agent turn construction", () => {
  it("serves the explicitly built facades without reading constructor metadata", async () => {
    const build = vi.spyOn(turnComposition, "createAgentTurnServices");
    forbidConstructorMetadata();
    await withAgentTestComposition(async (composition) => {
      const services = build.mock.results[0]?.value;
      expect(composition.turnServices.background).toBe(services?.background);
      expect(composition.turnServices.creation).toBe(services?.creation);
      expect(composition.turnServices.switches).toBe(services?.switches);
      expect(composition.turnServices.switches.open({ threadId: "thread", content: "Continue", provider: "claude" }, "codex"))
        .toMatchObject({ fromProvider: "codex", toProvider: "claude", plan: null, armed: null });
      expect(composition.turnServices.switches.open({ threadId: "thread", content: "Continue", provider: "codex" }, "codex")).toBeNull();
    });
  });

  it("shares the composed provider and progress owners and propagates their results and failures", async () => {
    await withTurnComposition(async (composition, inputs) => {
      const thread = await createAgentRosterTestParent(composition);
      await composition.repositories.agents.messages.create(thread.id, "user", "Continue the API", 40);
      const switches = composition.turnServices.switches;
      const ticket = switches.open({ threadId: thread.id, content: "Continue", provider: "claude" }, "codex");
      if (!ticket) throw new Error("Expected a provider switch");
      const unavailable = new Error("Target provider unavailable");
      const resolve = vi.spyOn(composition.providerResources.nativeRegistry, "resolve")
        .mockImplementationOnce(() => { throw unavailable; });
      const progressFailure = new Error("Progress unavailable");
      const reserve = vi.spyOn(composition.agents.progress, "reserveProviderSwitchMarker")
        .mockImplementationOnce(() => { throw progressFailure; }).mockImplementation((_id, sequence) => sequence + 1);
      expect(inputs.switches[5]).toBe(composition.providerResources.nativeRegistry);
      expect(inputs.switches[8]).toBe(composition.agents.progress);
      await expect(switches.plan(ticket, { thread, throughSequence: 40 })).rejects.toBe(unavailable);
      expect(resolve).toHaveBeenCalledExactlyOnceWith("claude");
      await switches.plan(ticket, { thread, throughSequence: 40 });
      expect(ticket.plan).toMatchObject({ refusal: null, resumeSessionId: null });
      const arm = { threadId: thread.id, turnId: "switch-turn", settings: { model: "fixture-model" } };
      expect(() => switches.arm(ticket, arm)).toThrow(progressFailure);
      reserve.mockClear();
      switches.arm(ticket, arm);
      expect(ticket.armed?.markerSequence).toBe(42);
      expect(reserve).toHaveBeenCalledExactlyOnceWith(thread.id, 41);
      switches.discard(ticket);
      expect(ticket.armed).toBeNull();
    });
  });

  it("defers both admission callbacks until composition completes and shares roster changes", async () => {
    await withAgentTestComposition(async (composition) => {
      const parent = await createAgentRosterTestParent(composition);
      const command = { workspaceId: parent.workspace_id, content: "Continue", mode: "direct" as const, branch: "main", provider: "codex" as const };
      const rejected = new Error("Admission refused");
      const admit = vi.spyOn(composition.admission, "admitInitialAutomaticTurn").mockRejectedValue(rejected);
      const attach = vi.spyOn(composition.admission, "createAttachedExistingWorktreeThread").mockRejectedValue(rejected);
      await expect(composition.turnServices.creation.createInitialTurn(command)).rejects.toBe(rejected);
      expect(admit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ content: "Continue", provider: "codex" }));
      const attached = { ...command, mode: "worktree" as const, existingWorktreePath: "/fixture", existingWorktreeBaseBranch: "main", title: "Attached" };
      await expect(composition.turnServices.creation.createInitialTurn(attached)).rejects.toBe(rejected);
      expect(attach).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        workspaceId: parent.workspace_id, title: "Attached", baseBranch: "main", existingWorktreePath: "/fixture", provider: "codex",
      }), undefined);
      const changed: string[] = [];
      const unsubscribe = composition.agents.roster.onChanged(threadId => { changed.push(threadId); });
      try {
        composition.agents.featureEffects.subagentToolChanged(parent.id, "agent");
        await vi.waitFor(() => expect(changed).toEqual([parent.id]));
      } finally {
        unsubscribe();
      }
    });
  });

  it("writes switch audits through the composed storage and keeps accepted switches when auditing fails", async () => {
    await withTurnComposition(async (composition, inputs) => {
      const unavailable = new Error("Audit sink unavailable");
      const write = vi.spyOn(composition.handoff.storage, "writeHandoffAudit").mockRejectedValue(unavailable);
      const thread = await createAgentRosterTestParent(composition);
      await composition.repositories.agents.messages.create(thread.id, "user", "Keep the selected API", 1);
      const switches = composition.turnServices.switches;
      const ticket = switches.open({ threadId: thread.id, content: "Continue", provider: "claude" }, "codex");
      if (!ticket) throw new Error("Expected a provider switch");
      expect(inputs.switches[4]).toBe(composition.handoff.storage);
      await switches.plan(ticket, { thread, throughSequence: 1 });
      switches.arm(ticket, { threadId: thread.id, turnId: "audit-turn", settings: { model: "fixture-model" } });
      notifyCommittedCanonicalEvents([CanonicalAgentEventEnvelopeSchema.parse({
        eventId: "switch-started", routing: { threadId: thread.id, turnId: "audit-turn", executionId: "00000000-0000-4000-8000-000000000001" },
        sourceProviderId: "claude", sourceIdentities: [], acceptedSequence: 1, durableRevision: 1,
        serverTimestamps: { acceptedAt: "2026-12-13T12:00:00.000Z" },
        payload: { type: "turn.provider-started", at: "2026-12-13T12:00:00.000Z" },
      })]);
      await expect(ticket.armed?.committing).resolves.toBeUndefined();
      expect(composition.repositories.threads.threads.findById(thread.id)).toMatchObject({ provider: "claude", model: "fixture-model" });
      const marker = composition.repositories.agents.messages.listIncludingInternal(thread.id).find(row => row.providerSwitch)?.providerSwitch;
      expect(marker).toMatchObject({ fromProvider: "codex", toProvider: "claude" });
      expect(write).toHaveBeenCalledExactlyOnceWith(thread.id, marker?.handoffId, expect.objectContaining({
        kind: "switch", fromProvider: "codex", toProvider: "claude", coveredSequences: [1], omittedSequences: [],
        droppedOptions: [], history: expect.stringContaining("Keep the selected API"),
      }));
      switches.discard(ticket);
      const build = vi.mocked(turnComposition.createAgentTurnServices);
      expect(composition.turnServices.switches).toBe(build.mock.results[0]?.value.switches);
    });
  });

  it("starts no stop, timer or save during construction and leaves shutdown work in the owning resource", async () => {
    await withTurnComposition(async (composition, inputs) => {
      const scope = Scope.makeUnsafe();
      try {
        const context = await runBoundary(Layer.buildWithScope(AgentResources.layer(null), scope));
        const resources = Context.get(context, AgentResources);
        const timeout = vi.spyOn(globalThis, "setTimeout");
        const interval = vi.spyOn(globalThis, "setInterval");
        const writes = vi.spyOn(composition.databaseWriter, "execute");
        const save = vi.fn(async () => {});
        const stop = vi.fn(() => Effect.succeed("stopped" as const));
        const changed: string[] = [];
        const switches: Parameters<typeof createAgentTurnServices>[0]["switches"] = [...inputs.switches];
        switches[9] = resources;
        switches[10] = runner;
        switches[11] = composition.persistenceScope;
        const services = createAgentTurnServices({
          ...inputs,
          switches,
          background: [composition.agents.projections.canonical, {
            subagentToolChanged: (threadId, toolCallId) => { changed.push(`${threadId}:${toolCallId}`); },
          }, runner],
        });
        expect(timeout).toHaveBeenCalledTimes(0);
        expect(interval).toHaveBeenCalledTimes(0);
        expect(writes).toHaveBeenCalledTimes(0);
        expect(save).toHaveBeenCalledTimes(0);
        expect(stop).toHaveBeenCalledTimes(0);
        const waits: string[] = [];
        const accepted = vi.fn();
        services.background.bindAcceptedProgress({ acceptLateToolResult: accepted, waitForSaved: async (id) => { waits.push(id); } });
        await resources.run(runner, Effect.sync(() => services.background.settle({
          threadId: "thread", executionId: "execution", toolCallId: "tool", status: "completed", output: "Finished",
        })));
        expect(accepted).toHaveBeenCalledExactlyOnceWith("thread", "execution", { toolCallId: "tool", status: "completed", output: "Finished" });
        expect(changed).toEqual(["thread:tool"]);
        await resources.run(runner, Effect.promise(() => services.background.stopCommand({
          runningLaunch: () => ({ taskId: "task", executionId: "execution", held: true }),
        }, "thread", "tool", stop)));
        expect(stop).toHaveBeenCalledExactlyOnceWith("mcode-thread", "task");
        services.background.beginShutdown();
        services.background.recordStoppedCommands("thread", ["tool"]);
        await resources.run(runner, Effect.promise(() => services.background.noteStoppedCommandsAtShutdown({ noteRestartOrphans: save })));
        expect(waits).toEqual(["thread"]);
        expect(save).toHaveBeenCalledExactlyOnceWith("thread", ["tool"]);
        await runBoundary(Scope.close(scope, Exit.void));
        expect(stop).toHaveBeenCalledTimes(1);
        expect(save).toHaveBeenCalledTimes(1);
      } finally {
        await runBoundary(Scope.close(scope, Exit.void));
      }
    });
  });
});
