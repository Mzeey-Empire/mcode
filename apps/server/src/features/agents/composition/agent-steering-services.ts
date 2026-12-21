import { TurnSteerService } from "../steering/turn-steer-service.js";

/** Build steering from ready runtime ports and persistence. */
export function createAgentSteering(...inputs: ConstructorParameters<typeof TurnSteerService>): TurnSteerService {
  return new TurnSteerService(...inputs);
}
