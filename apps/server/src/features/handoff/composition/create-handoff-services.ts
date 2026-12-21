import { HandoffCheckoutService } from "../checkout/handoff-checkout-service.js";
import { HandoffStorage } from "../persistence/handoff-storage.js";

type CheckoutDependencies = ConstructorParameters<typeof HandoffCheckoutService>;

/** Build passive handoff services without container lookup or decorator metadata. */
export function createHandoffServices(dependencies: {
  threads: CheckoutDependencies[0];
  workspaces: CheckoutDependencies[1];
  gitRepository: CheckoutDependencies[2];
  gitWorktrees: CheckoutDependencies[3];
  effectRunner: NonNullable<CheckoutDependencies[4]>;
}) {
  return {
    storage: new HandoffStorage(),
    checkout: new HandoffCheckoutService(
      dependencies.threads, dependencies.workspaces, dependencies.gitRepository,
      dependencies.gitWorktrees, dependencies.effectRunner,
    ),
  };
}
