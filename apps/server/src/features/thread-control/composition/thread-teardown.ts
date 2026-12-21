import type { BoundaryRunner } from "@mcode/shared/effect";
import type { AgentService } from "../../agents/orchestration/agent-service.js";
import type { TerminalBackend } from "../../terminal/backends/terminal-backend.js";
import type { ThreadRepo } from "../persistence/thread-repo.js";
import { ThreadTeardownService } from "../lifecycle/thread-teardown-service.js";

/** Build thread resource teardown without starting or releasing its owners. */
export function createThreadTeardown(inputs: {
  threads: ThreadRepo;
  agents: Pick<AgentService, "teardownSession">;
  terminals: Pick<TerminalBackend, "killByThread">;
  runner: BoundaryRunner<never>;
}): ThreadTeardownService {
  return new ThreadTeardownService(inputs.threads, inputs.agents, inputs.terminals, inputs.runner);
}
