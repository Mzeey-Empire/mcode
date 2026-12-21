import { GoalLifecycleService } from "../goals/goal-lifecycle-service.js";

/** Build goal commands from ready feature owners and protected persistence. */
export function createAgentGoals(...inputs: ConstructorParameters<typeof GoalLifecycleService>): GoalLifecycleService {
  return new GoalLifecycleService(...inputs);
}
