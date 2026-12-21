import { UtilityCompletionService } from "../utility-completion-service.js";

/** Build utility completion with its shared provider registry and server runner. */
export function createUtilityCompletionService(inputs: {
  settings: ConstructorParameters<typeof UtilityCompletionService>[0];
  providers: ConstructorParameters<typeof UtilityCompletionService>[1];
  availability: ConstructorParameters<typeof UtilityCompletionService>[2];
  runner: NonNullable<ConstructorParameters<typeof UtilityCompletionService>[3]>;
}): UtilityCompletionService {
  return new UtilityCompletionService(inputs.settings, inputs.providers, inputs.availability, inputs.runner);
}
