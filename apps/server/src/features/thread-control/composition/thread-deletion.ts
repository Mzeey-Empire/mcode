import { ThreadDeletionTeardownService } from "../lifecycle/thread-deletion-teardown-service.js";

/** Build deletion teardown from explicit feature owners and late lifecycle callbacks. */
export function createThreadDeletionServices(inputs: {
  threads: ConstructorParameters<typeof ThreadDeletionTeardownService>[0];
  environment: ConstructorParameters<typeof ThreadDeletionTeardownService>[1];
  actions: ConstructorParameters<typeof ThreadDeletionTeardownService>[2];
  github: ConstructorParameters<typeof ThreadDeletionTeardownService>[3];
  ci: ConstructorParameters<typeof ThreadDeletionTeardownService>[4];
  teardown: ConstructorParameters<typeof ThreadDeletionTeardownService>[5];
  watcher: ConstructorParameters<typeof ThreadDeletionTeardownService>[6];
  resumes: ConstructorParameters<typeof ThreadDeletionTeardownService>[7];
  startups: ConstructorParameters<typeof ThreadDeletionTeardownService>[8];
  workspaces: ConstructorParameters<typeof ThreadDeletionTeardownService>[9];
  runner: ConstructorParameters<typeof ThreadDeletionTeardownService>[10];
}) {
  return new ThreadDeletionTeardownService(
    inputs.threads,
    inputs.environment,
    inputs.actions,
    inputs.github,
    inputs.ci,
    inputs.teardown,
    inputs.watcher,
    inputs.resumes,
    inputs.startups,
    inputs.workspaces,
    inputs.runner,
  );
}
