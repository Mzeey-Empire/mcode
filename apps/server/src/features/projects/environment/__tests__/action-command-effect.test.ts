import "reflect-metadata";
import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Exit, Scope } from "effect";
import { runBoundary } from "@mcode/shared/effect";
import type { WorkspaceEnvironmentActionRun } from "@mcode/contracts/models/workspace-environment";
import { TERMINAL_BACKEND_TOKEN } from "../../../terminal/backends/terminal-backend.js";
import type { PtyHostCreate } from "../../../terminal/host/pty-host-adapter.js";
import { InMemoryPtyHostAdapter } from "../../../terminal/testing/in-memory-pty-host-adapter.js";
import { actionTerminalTestFixture, ACTION_TEST_THREAD } from "../../../terminal/testing/action-terminal-test-fixture.js";
import { ProjectActionRunRepo } from "../persistence/project-action-run-repo.js";
import { ProjectActionService, PROJECT_ACTION_CLOCK_TOKEN, PROJECT_ACTION_RUN_ID_FACTORY_TOKEN } from "../project-action-service.js";
import { StartupActionRunner, type StartupProjectActions } from "../startup-action-runner.js";
import { WorkspaceEnvironmentService } from "../workspace-environment-service.js";
import { WorkspaceEnvironmentServiceError } from "../workspace-environment-errors.js";

class Runs {
  private readonly values = new Map<string, WorkspaceEnvironmentActionRun>();
  failure: Error | null = null;
  get(threadId: string, actionId: string) { return this.values.get(`${threadId}\0${actionId}`) ?? null; }
  async replace(run: WorkspaceEnvironmentActionRun) {
    if (this.failure) throw this.failure;
    this.values.set(`${run.threadId}\0${run.actionId}`, run);
    return run;
  }
  async updateIfCurrent(run: WorkspaceEnvironmentActionRun) {
    if (this.get(run.threadId, run.actionId)?.runId !== run.runId) return false;
    await this.replace(run);
    return true;
  }
}

class ActionHost extends InMemoryPtyHostAdapter {
  readonly commands: string[] = [];
  readonly interrupted: string[] = [];
  override async create(input: PtyHostCreate) {
    const result = await super.create(input);
    if (input.launch.arguments.length > 0) this.commands.push(input.sessionId);
    return result;
  }
  override async write(ptyId: string, data: string): Promise<void> {
    const sessionId = this.routes.get(ptyId)?.hostSessionId;
    await super.write(ptyId, data);
    if (data === "\u0003" && sessionId !== undefined && this.commands.includes(sessionId)) {
      this.interrupted.push(sessionId);
      this.emitExit(sessionId, 130);
    }
  }
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.useRealTimers();
});

async function fixture() {
  const fixtureRoot = NodePath.resolve("../..", ".dev/fixture-repo");
  await NodeFSPromises.mkdir(fixtureRoot, { recursive: true });
  const root = await NodeFSPromises.mkdtemp(NodePath.join(fixtureRoot, "action-effect-"));
  const host = new ActionHost("1");
  const terminal = actionTerminalTestFixture(host, root, {
    id: "certified:windows-powershell-7", name: "PowerShell 7", executable: "pwsh.exe",
    arguments: [], source: "certified", platform: "windows",
  });
  const environment = new WorkspaceEnvironmentService({
    mcodeDir: NodePath.join(root, "data"), platform: "windows", threads: terminal.threads,
    workspaces: terminal.workspaces, terminalCommands: terminal.commands,
  });
  const workspaceId = terminal.threads.findById(ACTION_TEST_THREAD)?.workspace_id;
  if (!workspaceId) throw new Error("Missing fixture workspace");
  await environment.save({ workspaceId, sourceRevision: null, document: {
    version: "0.0.1", actions: [{ id: "build", name: "Build", command: { default: "echo build" } }],
  } });
  const runs = new Runs();
  const owner = Scope.makeUnsafe();
  terminal.scope.registerInstance<unknown>(ProjectActionRunRepo, runs);
  terminal.scope.registerInstance(WorkspaceEnvironmentService, environment);
  terminal.scope.registerInstance(TERMINAL_BACKEND_TOKEN, terminal.backend);
  terminal.scope.registerInstance("ActionPortMonitors", owner);
  terminal.scope.registerInstance(PROJECT_ACTION_CLOCK_TOKEN, () => new Date("2026-12-09T00:00:00Z"));
  let id = 0;
  terminal.scope.registerInstance(PROJECT_ACTION_RUN_ID_FACTORY_TOKEN, () => `run-${++id}`);
  const actions = terminal.scope.resolve(ProjectActionService);
  cleanups.push(async () => {
    await actions.dispose();
    await runBoundary(Scope.close(owner, Exit.void));
    await terminal.terminals.shutdown();
    await NodeFSPromises.rm(root, { recursive: true, force: true });
  });
  return { actions, host, owner, runs, backend: terminal.backend };
}

function observeSubscriptions(actions: ProjectActionService) {
  const listeners = { updates: 0, outputs: 0 };
  const projectActions: StartupProjectActions = {
    launch: actions.launch.bind(actions), get: actions.get.bind(actions), stop: actions.stop.bind(actions),
    onUpdate(listener) {
      listeners.updates++;
      const unsubscribe = actions.onUpdate(listener);
      return () => { listeners.updates--; unsubscribe(); };
    },
    onCommandOutput(listener) {
      listeners.outputs++;
      const unsubscribe = actions.onCommandOutput(listener);
      return () => { listeners.outputs--; unsubscribe(); };
    },
  };
  return { projectActions, listeners };
}

describe("Effect action command ownership", () => {
  it("closing the action owner during startup interrupts its command and releases the timer and listeners", async () => {
    const f = await fixture();
    const observed = observeSubscriptions(f.actions);
    const output: string[][] = [];
    const errors: unknown[] = [];
    vi.useFakeTimers();
    const runner = new StartupActionRunner({
      threadId: ACTION_TEST_THREAD, attemptId: "attempt", projectActions: observed.projectActions,
      transition: async () => true, appendOutput: async (entries) => { output.push(entries); },
      passed: async () => undefined, onError: (error) => { errors.push(error); },
    });
    cleanups.unshift(() => runner.cancel());
    await runner.start([{ actionId: "build", script: "echo build" }], []);
    expect(f.host.commands).toHaveLength(1);
    expect(observed.listeners).toEqual({ updates: 1, outputs: 1 });
    expect(vi.getTimerCount()).toBe(1);

    await runBoundary(Scope.close(f.owner, Exit.void));
    await runner.cancel();
    await f.actions.dispose();
    expect(f.host.interrupted).toEqual([f.host.commands[0]]);
    expect(f.actions.get({ threadId: ACTION_TEST_THREAD, actionId: "build" })?.status).toBe("interrupted");
    expect(f.backend.listActiveSessions()).toEqual([]);
    expect(observed.listeners).toEqual({ updates: 0, outputs: 0 });
    expect(vi.getTimerCount()).toBe(0);
    const flushed = output.flat();
    expect(flushed).toEqual(["$ echo build\n"]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(output.flat()).toEqual(flushed);
    expect(errors).toEqual([]);
  });

  it("an action persistence failure rejects with its original error class, message and identity", async () => {
    const f = await fixture();
    const failure = new WorkspaceEnvironmentServiceError("WORKSPACE_ENVIRONMENT_STALE", "Action persistence rejected this revision");
    f.runs.failure = failure;
    await expect(f.actions.start({ threadId: ACTION_TEST_THREAD, actionId: "build" })).rejects.toBe(failure);
    expect(f.host.interrupted).toEqual([f.host.commands[0]]);
  });

  it("a startup persistence failure retains the original error and releases its subscriptions", async () => {
    const f = await fixture();
    const observed = observeSubscriptions(f.actions);
    const failure = new WorkspaceEnvironmentServiceError("WORKSPACE_ENVIRONMENT_STALE", "Startup attempt is no longer current");
    const errors: unknown[] = [];
    const runner = new StartupActionRunner({
      threadId: ACTION_TEST_THREAD, attemptId: "attempt", projectActions: observed.projectActions,
      transition: async () => { throw failure; }, appendOutput: async () => undefined,
      passed: async () => undefined, onError: (error) => { errors.push(error); },
    });
    cleanups.unshift(() => runner.cancel());
    await expect(runner.start([{ actionId: "build", script: "echo build" }], [])).rejects.toBe(failure);
    expect(errors).toEqual([failure]);
    expect(observed.listeners).toEqual({ updates: 0, outputs: 0 });
    expect(f.host.commands).toEqual([]);
  });
});
