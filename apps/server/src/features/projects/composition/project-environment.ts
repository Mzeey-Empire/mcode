import * as NodeCrypto from "node:crypto";
import type { HostRuntime } from "@mcode/shared/node/host-runtime";
import { WorkspaceEnvironmentService, type WorkspaceEnvironmentServiceOptions } from "../environment/workspace-environment-service.js";
import { ProjectIconService, type ProjectIconServiceOptions } from "../icons/project-icon-service.js";

/** Build the shared Project environment and icon services with their host inputs. */
export function createProjectEnvironment(inputs: {
  host: Pick<HostRuntime, "platform">;
  environment: Omit<WorkspaceEnvironmentServiceOptions, "platform">;
  icons: Omit<ProjectIconServiceOptions, "platform">;
}) {
  const platform = inputs.host.platform;
  const environmentPlatform = platform === "win32" ? "windows"
    : platform === "darwin" ? "macos"
    : platform === "linux" ? "linux"
    : undefined;
  if (!environmentPlatform) throw new Error(`Unsupported workspace environment platform: ${platform}`);

  return {
    environment: new WorkspaceEnvironmentService({ ...inputs.environment, platform: environmentPlatform }),
    icons: new ProjectIconService({ ...inputs.icons, platform }),
    now: () => new Date(),
    createRunId: NodeCrypto.randomUUID,
  };
}
