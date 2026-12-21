import { BackgroundToolSettlementEffect } from "../turns/background-tool-settlement-effect.js";
import { ProviderSwitchService } from "../turns/provider-switch-service.js";
import { ThreadCreationCoordinator } from "../turns/thread-creation-coordinator.js";

/** Build turn facades with the narrow late callbacks supplied by the root. */
export function createAgentTurnServices(input: {
  switches: ConstructorParameters<typeof ProviderSwitchService>;
  background: ConstructorParameters<typeof BackgroundToolSettlementEffect>;
  creation: ConstructorParameters<typeof ThreadCreationCoordinator>;
}) {
  return {
    switches: new ProviderSwitchService(...input.switches),
    background: new BackgroundToolSettlementEffect(...input.background),
    creation: new ThreadCreationCoordinator(...input.creation),
  };
}
