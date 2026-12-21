import { ThreadService } from "../lifecycle/thread-service.js";

/** Build thread lifecycle from explicit feature owners. */
export function createThreadLifecycle(inputs: {
  threads: ConstructorParameters<typeof ThreadService>[0];
  worktrees: ConstructorParameters<typeof ThreadService>[1];
  attachments: ConstructorParameters<typeof ThreadService>[2];
  handoff: ConstructorParameters<typeof ThreadService>[3];
  deletion: ConstructorParameters<typeof ThreadService>[4];
  resumes: ConstructorParameters<typeof ThreadService>[5];
}) {
  return new ThreadService(
    inputs.threads,
    inputs.worktrees,
    inputs.attachments,
    inputs.handoff,
    inputs.deletion,
    inputs.resumes,
  );
}
