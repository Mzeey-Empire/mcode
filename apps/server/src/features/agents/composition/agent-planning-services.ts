import { PlanQuestionService } from "../planning/plan-question-service.js";
import { PlanTurnService } from "../planning/plan-turn-service.js";

/** Build plan questions from ready conversation persistence. */
export function createAgentPlanningQuestions(...inputs: ConstructorParameters<typeof PlanQuestionService>): PlanQuestionService {
  return new PlanQuestionService(...inputs);
}

/** Build plan turns from ready runtime and provider ports. */
export function createAgentPlanTurns(...inputs: ConstructorParameters<typeof PlanTurnService>): PlanTurnService {
  return new PlanTurnService(...inputs);
}
