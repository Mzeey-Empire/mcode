import { describe, expect, it } from "vitest";
import type { TerminalBackend } from "../../../terminal/backends/terminal-backend.js";
import { ProjectActionService } from "../../environment/project-action-service.js";
import { createProjectActions } from "../project-actions.js";
import { projectCompositionTestFixture } from "../project-composition-test-support.js";

describe("project service composition", () => {
  it("retains one stateful workspace environment lifecycle service", async () => {
    const { environment } = await projectCompositionTestFixture();
    const service = environment.environment;

    expect(environment.environment).toBe(service);
  });

  it("builds Project Actions with production clock and run-ID inputs", async () => {
    const { repositories, inputs, environment } = await projectCompositionTestFixture();
    const unexpectedTerminalCall = (): never => { throw new Error("Project Action construction must not use terminals"); };
    const terminal: TerminalBackend = {
      capabilities: unexpectedTerminalCall,
      setSender: unexpectedTerminalCall,
      create: unexpectedTerminalCall,
      pause: unexpectedTerminalCall,
      resume: unexpectedTerminalCall,
      onBufferedAmountTick: unexpectedTerminalCall,
      write: unexpectedTerminalCall,
      resize: unexpectedTerminalCall,
      kill: unexpectedTerminalCall,
      killByThread: unexpectedTerminalCall,
      shutdown: unexpectedTerminalCall,
      setGracefulKill: unexpectedTerminalCall,
      reattach: unexpectedTerminalCall,
      checkpoint: unexpectedTerminalCall,
      listActiveSessions: unexpectedTerminalCall,
      hasChildren: unexpectedTerminalCall,
      openActionTerminal: unexpectedTerminalCall,
      disconnectClient: unexpectedTerminalCall,
      cleanupDisconnectedCreate: unexpectedTerminalCall,
    };
    const actions = createProjectActions({
      runs: repositories.projects.actionRuns, environment: environment.environment,
      threads: repositories.threads.threads, terminal,
      now: environment.now, createRunId: environment.createRunId,
      monitors: undefined, runner: inputs.runner,
    });

    expect(actions).toBeInstanceOf(ProjectActionService);
  });
});
