import { ApprovalService } from "../approvals/approval-service.js";

/** Build approvals from the feature's ready provider and resource owners. */
export function createAgentApprovalService(...inputs: ConstructorParameters<typeof ApprovalService>): ApprovalService {
  return new ApprovalService(...inputs);
}
