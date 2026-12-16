import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { routeMessage, type RouterDeps } from "../../../../application/transport/ws-router.js";
import { AgentService } from "../../../agents/index.js";
import { HandoffCheckoutService } from "../../../handoff/index.js";
import { GitWatcherService, WorkspaceService } from "../../../projects/index.js";
import { type TerminalBackend } from "../../backends/terminal-backend.js";
import { createTerminalDiagnostics } from "../../composition/terminal-host.js";

import { createAgentTestComposition, closeAgentTestComposition } from "../../../agents/__tests__/agent-composition-fixture.js";

const LEGACY_CAPABILITIES = {
  contractVersion: 0,
  backend: "legacy",
  publicFrameVersion: 0,
  recovery: { replay: true, checkpoint: true, gap: true },
};

describe("Terminal diagnostics composition", () => {
  let root: Awaited<ReturnType<typeof createAgentTestComposition>>;
  let temporaryDirectory: string | undefined;
  const previousDatabasePath = process.env.MCODE_DB_PATH;

  beforeEach(async () => {
    temporaryDirectory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-terminal-diagnostics-"));
    process.env.MCODE_DB_PATH = NodePath.join(temporaryDirectory, "mcode.db");
    root = await createAgentTestComposition(temporaryDirectory);

    const host = root.terminals.host;
    vi.spyOn(host, "health").mockReturnValue({ state: "healthy", hostGeneration: "7" });
    vi.spyOn(host, "diagnostics").mockReturnValue({
      lastHeartbeatMsAgo: 11, queueBytes: 43, eventLoopLagMs: 5, hostRssBytes: "2048",
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await root.threadCompletion.shutdown();
    await root.threadControl.delegatedTasks.dispose();
    await closeAgentTestComposition(root);
    root.jobObject.close();
    if (previousDatabasePath === undefined) delete process.env.MCODE_DB_PATH;
    else process.env.MCODE_DB_PATH = previousDatabasePath;
    if (temporaryDirectory) NodeFS.rmSync(temporaryDirectory, { recursive: true, force: true });
    temporaryDirectory = undefined;
  });

  it("routes host health measurements through diagnostics RPC", async () => {
    const diagnostics = root.terminals.diagnostics;
    const response = await routeMessage(JSON.stringify({
      id: "legacy_bundle",
      method: "terminal.diagnostics.getBundle",
      params: {},
    }), { terminalDiagnosticsService: diagnostics } as unknown as RouterDeps);

    expect(response).toMatchObject({
      id: "legacy_bundle",
      result: {
        backend: "legacy",
        health: {
          lastHeartbeatMsAgo: 11,
          queueBytes: 43,
          eventLoopLagMs: 5,
          hostRssBytes: "2048",
        },
      },
    });
    expect(await root.terminals.backend.capabilities()).toMatchObject(
      LEGACY_CAPABILITIES,
    );
  });

  it("exposes workspace, agent, Git watcher, and Handoff lifecycles through their owning composition", () => {
    expect(root.workspaceService).toBeInstanceOf(WorkspaceService);
    expect(root.agentFacade).toBeInstanceOf(AgentService);
    expect(root.gitWorkflows.watcher).toBeInstanceOf(GitWatcherService);
    expect(root.handoff.checkout).toBeInstanceOf(HandoffCheckoutService);
  });

  it("caps legacy active sessions at the diagnostics schema limit", async () => {
    const terminal = {
        capabilities: () => ({
          contractVersion: 0,
          backend: "legacy",
          publicFrameVersion: 0,
          recovery: { replay: true, checkpoint: true, gap: true },
        }),
        listActiveSessions: () => Array.from(
          { length: 25 },
          (_, index) => ({ ptyId: `pty-${index}`, threadId: "thread" }),
        ),
    } as unknown as TerminalBackend;

    const diagnostics = createTerminalDiagnostics({
      terminal,
      host: root.terminals.host,
    });
    const response = await routeMessage(JSON.stringify({
      id: "legacy_bundle",
      method: "terminal.diagnostics.getBundle",
      params: {},
    }), { terminalDiagnosticsService: diagnostics } as unknown as RouterDeps);

    expect(response).toMatchObject({
      id: "legacy_bundle",
      result: { backend: "legacy", health: { activeSessions: 20 } },
    });
  });
});
