import { afterEach, describe, expect, it, vi } from "vitest";
import { ThreadControlService } from "../thread-control-service.js";
import { threadControlCompositionFixture } from "../../composition/thread-control-composition-test-support.js";
import type { InternalThreadControlAuthority } from "@mcode/thread-orchestration";

function buildControl(fixture: Awaited<ReturnType<typeof threadControlCompositionFixture>>) {
  const deps = fixture.deps;
  return new ThreadControlService(deps.approvals, deps.workspaces, deps.worktrees, deps.gitWorktrees, deps.gitRepository,
    deps.repositories.threads, deps.projectWorktrees, deps.agents, deps.settings, deps.providers, deps.models,
    deps.repositories.approvals, deps.repositories.audit);
}

afterEach(() => vi.restoreAllMocks());

describe("thread-control construction", () => {
  it("constructs with explicit repository and Git dependencies", async () => {
    const fixture = await threadControlCompositionFixture();
    try { expect(() => buildControl(fixture)).not.toThrow(); } finally { await fixture.close(); }
  });

  it("leaves delegation target discovery idle until a caller requests it", async () => {
    const fixture = await threadControlCompositionFixture();
    const resolverFactory = vi.spyOn(fixture.deps.providers, "resolveAll");
    const authority: InternalThreadControlAuthority = { type: "internal", userId: "local-user",
      sourceThreadId: "thread", sourceTurnId: "turn", sourceToolCallId: "call", sourceProviderId: "codex", permissionMode: "full" };
    try {
      expect(() => buildControl(fixture)).not.toThrow();
      expect(resolverFactory).not.toHaveBeenCalled();
      await buildControl(fixture).threadTargetList(authority);
      expect(resolverFactory).toHaveBeenCalledTimes(1);
    } finally { await fixture.close(); }
  });
});
