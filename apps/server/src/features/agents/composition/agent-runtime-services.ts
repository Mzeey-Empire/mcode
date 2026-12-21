import { AgentService } from "../orchestration/agent-service.js";
import { TurnRuntimeController } from "../orchestration/turn-runtime-controller.js";

/** Build the turn controller from explicitly composed runtime inputs. */
export function createAgentRuntime(...inputs: ConstructorParameters<typeof TurnRuntimeController>): TurnRuntimeController {
  return new TurnRuntimeController(...inputs);
}

/** Build the public agent facade around the shared turn controller. */
export function createAgentFacade(runtime: TurnRuntimeController): AgentService {
  return new AgentService(runtime);
}
