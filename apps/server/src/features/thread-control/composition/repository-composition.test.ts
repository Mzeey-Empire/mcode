import { disableReflectionMetadata, threadControlCompositionFixture } from "./thread-control-composition-test-support.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createThreadRepositories } from "./register-thread-repositories.js";

import { createPullRequestRepositories } from "../../pull-requests/composition/register-pull-request-repositories.js";
import { agentStorageTestWriter, closeAgentStorageTestDatabases, openAgentStorageTestDatabase } from "../../agents/__tests__/agent-storage-fixture.js";

afterEach(async () => {
  vi.restoreAllMocks();
  await closeAgentStorageTestDatabases();
});

describe("feature repository composition", () => {
  it("supplies the owned repositories to independent production consumers", async () => {
    const fixture = await threadControlCompositionFixture();
    try {
      const { root, construction } = fixture;
      const control = construction.control.mock.calls[0]?.[0];
      if (!control) throw new Error("Thread control was not composed");
      expect(control.repositories.threads).toBe(root.repositories.threads.threads);
      expect(construction.completion.mock.calls[0]?.[0].threads).toBe(root.repositories.threads.threads);
      expect(control.repositories.providerSessions).toBe(root.repositories.threads.providerSessions);
      expect(construction.cleanup.mock.calls[0]?.[0].jobs).toBe(root.repositories.threads.cleanup);
      expect(construction.completion.mock.calls[0]?.[0].cleanup).toBe(root.repositories.threads.cleanup);
      expect(control.repositories.delegatedTasks).toBe(root.repositories.threads.delegatedTasks);
      expect(control.repositories.approvals).toBe(root.repositories.threads.approvals);
      expect(control.repositories.audit).toBe(root.repositories.threads.audit);
      expect(construction.pullRequests.mock.calls[0]?.[0].reviewLinks).toBe(root.repositories.pullRequests.reviewLinks);
    } finally { await fixture.close(); }
  });

  it("credits only completed turns to the sessions shared with provider-switch consumers", async () => {
    const fixture = await threadControlCompositionFixture();
    try {
      const { root, construction } = fixture;
      expect(construction.execution.mock.calls[0]?.[0].providerSessions).toBe(root.repositories.threads.providerSessions);
      expect(construction.execution.mock.results[0]?.value.completedTurns).toBe(root.agents.completedTurns);
      const workspace = await fixture.workspaces.create("Session sharing", fixture.directory);
      const thread = await fixture.threads.create(workspace.id, "Session sharing", "direct", "main", false, "codex");
      await root.repositories.threads.providerSessions.upsert({
        threadId: thread.id, providerId: "claude", sessionId: "shared-session", lastSeenSequence: 0,
      });
      await root.agents.completedTurns.record({
        threadId: thread.id, providerId: "claude", sessionId: "shared-session", outcome: "completed", sequence: 9,
      });
      expect(root.repositories.threads.providerSessions.find(thread.id, "claude")?.lastSeenSequence).toBe(9);
      await root.agents.completedTurns.record({
        threadId: thread.id, providerId: "claude", sessionId: "shared-session", outcome: "errored", sequence: 20,
      });
      expect(root.repositories.threads.providerSessions.find(thread.id, "claude")?.lastSeenSequence).toBe(9);
    } finally { await fixture.close(); }
  });

  it("constructs working repositories when reflection metadata is unavailable", () => {
    const db = openAgentStorageTestDatabase();
    const writer = agentStorageTestWriter(db);
    disableReflectionMetadata();
    const threads = createThreadRepositories({ db, writer });
    const pullRequests = createPullRequestRepositories({ db, writer });

    expect(threads.threads.listAll()).toEqual([]);
    expect(threads.providerSessions.find("missing", "codex")).toBeNull();
    expect(threads.delegatedTasks.find("missing", "coordinator")).toBeNull();
    expect(pullRequests.reviewLinks.findByPrimaryThreadId("missing")).toBeNull();
  });
});
