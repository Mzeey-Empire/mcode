import { threadControlCompositionFixture, disableReflectionMetadata, lateOwner } from "./thread-control-composition-test-support.js";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createThreadTeardown } from "./thread-teardown.js";

describe("thread teardown construction", () => {
  let fixture: Awaited<ReturnType<typeof threadControlCompositionFixture>>;
  beforeEach(async () => { fixture = await threadControlCompositionFixture(); });
  afterEach(async () => { vi.restoreAllMocks(); await fixture.close(); });

  it("shares the composed service and leaves resource owners idle without metadata", async () => {
    const threads = fixture.threads;
    const agents = fixture.agents;
    const terminals = fixture.terminals;
    const teardownSession = vi.spyOn(agents, "teardownSession");
    const killByThread = vi.spyOn(terminals, "killByThread");
    const run = vi.spyOn(fixture.runner, "run");
    const start = vi.spyOn(fixture.runner, "start");
    disableReflectionMetadata();

    const service = fixture.teardown;
    expect(fixture.construction.completion.mock.calls[0]?.[0].teardown).toBe(service);
    expect(fixture.construction.deletion.mock.calls[0]?.[0].teardown).toBe(service);
    createThreadTeardown({ threads, agents, terminals, runner: fixture.runner });
    expect(teardownSession).not.toHaveBeenCalled();
    expect(killByThread).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();

    await service.teardownThread("missing-thread");
    expect(run).toHaveBeenCalledTimes(1);
    expect(teardownSession).not.toHaveBeenCalled();
    expect(killByThread).not.toHaveBeenCalled();
  });

  it("fails before the agent owner is ready and forwards to that real owner afterward", async () => {
    const agents = fixture.agents;
    const terminals = fixture.terminals;
    const workspace = await fixture.workspaces.create("Teardown", NodePath.join(fixture.directory, "project"));
    const thread = await fixture.threads.create(workspace.id, "Teardown", "direct", "main");
    const teardownSession = vi.spyOn(agents, "teardownSession");
    const killByThread = vi.spyOn(terminals, "killByThread");
    const owner = lateOwner<typeof agents>("Agent owner is not ready");
    const service = createThreadTeardown({
      threads: fixture.threads,
      agents: { teardownSession: (threadId) => owner.get().teardownSession(threadId) },
      terminals,
      runner: fixture.runner,
    });

    await expect(service.teardownThread(thread.id)).rejects.toThrow();
    expect(teardownSession).not.toHaveBeenCalled();
    owner.bind(agents);
    await service.teardownThread(thread.id);
    expect(teardownSession).toHaveBeenCalledExactlyOnceWith(thread.id);
    expect(killByThread).toHaveBeenCalledExactlyOnceWith(thread.id, true);
    expect(fixture.threads.findById(thread.id)?.deleted_at).toBeNull();
  });
});
