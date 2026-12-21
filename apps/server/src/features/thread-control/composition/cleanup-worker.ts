import { CleanupWorker } from "../cleanup/cleanup-worker.js";

/** Build cleanup from ready feature owners. */
export function createCleanupWorker(inputs: {
  jobs: ConstructorParameters<typeof CleanupWorker>[0];
  threads: ConstructorParameters<typeof CleanupWorker>[1];
  claude: ConstructorParameters<typeof CleanupWorker>[2];
  worktrees: ConstructorParameters<typeof CleanupWorker>[3];
  policy: ConstructorParameters<typeof CleanupWorker>[4];
  mutationLock: ConstructorParameters<typeof CleanupWorker>[5];
  workspaces: ConstructorParameters<typeof CleanupWorker>[6];
  attachments: ConstructorParameters<typeof CleanupWorker>[7];
  handoff: ConstructorParameters<typeof CleanupWorker>[8];
  deletion: ConstructorParameters<typeof CleanupWorker>[9];
  actions: ConstructorParameters<typeof CleanupWorker>[10];
  delegatedChildren: ConstructorParameters<typeof CleanupWorker>[11];
  host: ConstructorParameters<typeof CleanupWorker>[12];
  reservations: ConstructorParameters<typeof CleanupWorker>[13];
  handleReleaseDelayMs: ConstructorParameters<typeof CleanupWorker>[14];
  sweep: ConstructorParameters<typeof CleanupWorker>[15];
}) {
  return new CleanupWorker(
    inputs.jobs,
    inputs.threads,
    inputs.claude,
    inputs.worktrees,
    inputs.policy,
    inputs.mutationLock,
    inputs.workspaces,
    inputs.attachments,
    inputs.handoff,
    inputs.deletion,
    inputs.actions,
    inputs.delegatedChildren,
    inputs.host,
    inputs.reservations,
    inputs.handleReleaseDelayMs,
    inputs.sweep,
  );
}
