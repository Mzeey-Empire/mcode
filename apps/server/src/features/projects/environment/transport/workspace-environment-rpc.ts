import type { WorkspaceEnvironmentActionListInput, WorkspaceEnvironmentActionSlotInput, WorkspaceEnvironmentActionStartInput, WorkspaceEnvironmentAutomaticSetupContinueInput, WorkspaceEnvironmentAutomaticSetupRetryInput, WorkspaceEnvironmentCommandForgetInput, WorkspaceEnvironmentCommandApproveInput, WorkspaceEnvironmentReadInput, WorkspaceEnvironmentSaveInput, WorkspaceEnvironmentStorageSetInput } from "@mcode/contracts/models/workspace-environment";
import type { WsMethodName } from "@mcode/contracts/ws/methods";
import type { WorkspaceEnvironmentActionRestartInput } from "@mcode/contracts/models/workspace-environment";
import type { WorkspaceService } from "../../lifecycle/workspace-service.js";
import type { ProjectActionService } from "../project-action-service.js";
import { WorkspaceEnvironmentServiceError } from "../workspace-environment-errors.js";
import type { WorkspaceEnvironmentService } from "../workspace-environment-service.js";

type WorkspaceEnvironmentRpcMethod = Extract<
  WsMethodName,
  `workspace.environment.${string}`
>;

type WorkspaceEnvironmentParamsByMethod = {
  "workspace.environment.read": WorkspaceEnvironmentReadInput;
  "workspace.environment.save": WorkspaceEnvironmentSaveInput;
  "workspace.environment.storage.set": WorkspaceEnvironmentStorageSetInput;
  "workspace.environment.command.approve": WorkspaceEnvironmentCommandApproveInput;
  "workspace.environment.command.forget": WorkspaceEnvironmentCommandForgetInput;
  "workspace.environment.automaticSetup.continue": WorkspaceEnvironmentAutomaticSetupContinueInput;
  "workspace.environment.automaticSetup.retry": WorkspaceEnvironmentAutomaticSetupRetryInput;
  "workspace.environment.action.list": WorkspaceEnvironmentActionListInput;
  "workspace.environment.action.get": WorkspaceEnvironmentActionSlotInput;
  "workspace.environment.action.start": WorkspaceEnvironmentActionStartInput;
  "workspace.environment.action.stop": WorkspaceEnvironmentActionSlotInput;
  "workspace.environment.action.restart": WorkspaceEnvironmentActionRestartInput;
};

/** Defines the services required to route validated Workspace Environment RPC calls. */
export interface WorkspaceEnvironmentRouterDeps {
  workspaceService: Pick<WorkspaceService, "findById">;
  workspaceEnvironmentService: WorkspaceEnvironmentService;
  projectActionService: ProjectActionService;
}

type WorkspaceEnvironmentHandlerMap = {
  [Method in WorkspaceEnvironmentRpcMethod]: (
    deps: WorkspaceEnvironmentRouterDeps,
    params: WorkspaceEnvironmentParamsByMethod[Method],
  ) => Promise<unknown> | unknown;
};

const workspaceEnvironmentHandlers: WorkspaceEnvironmentHandlerMap = {
  "workspace.environment.read": (deps, params) => {
    requireWorkspace(deps, params.workspaceId);
    return deps.workspaceEnvironmentService.read(params.workspaceId, params.threadId);
  },
  "workspace.environment.save": (deps, params) => {
    requireWorkspace(deps, params.workspaceId);
    return deps.workspaceEnvironmentService.save(params);
  },
  "workspace.environment.storage.set": (deps, params) => {
    requireWorkspace(deps, params.workspaceId);
    return deps.workspaceEnvironmentService.setStorageMode(params);
  },
  "workspace.environment.command.approve": (deps, params) =>
    deps.workspaceEnvironmentService.approveCommand(params),
  "workspace.environment.command.forget": async (deps, params) => {
    requireWorkspace(deps, params.workspaceId);
    await deps.workspaceEnvironmentService.forgetApproval(params.workspaceId, params.actionId);
  },
  "workspace.environment.automaticSetup.continue": (deps, params) =>
    deps.workspaceEnvironmentService.continueAutomaticSetup(params),
  "workspace.environment.automaticSetup.retry": (deps, params) =>
    deps.workspaceEnvironmentService.retryAutomaticSetup(params),
  "workspace.environment.action.list": (deps, params) => ({
    runs: deps.projectActionService.list(params.threadId),
  }),
  "workspace.environment.action.get": (deps, params) => ({
    run: deps.projectActionService.get(params),
  }),
  "workspace.environment.action.start": (deps, params) =>
    deps.projectActionService.start(params),
  "workspace.environment.action.stop": async (deps, params) => ({
    run: await deps.projectActionService.stop(params),
  }),
  "workspace.environment.action.restart": (deps, params) =>
    params.expectedRunId === undefined
      ? deps.projectActionService.restart(params)
      : deps.projectActionService.restart(params, { trigger: "manual", expectedPreviousRunId: params.expectedRunId }),
};

/** Checks whether a WebSocket method belongs to the Workspace Environment RPC family. */
export function isWorkspaceEnvironmentMethod(
  method: string,
): method is WorkspaceEnvironmentRpcMethod {
  return Object.hasOwn(workspaceEnvironmentHandlers, method);
}

/** Routes validated Workspace Environment parameters to their feature service method. */
export async function routeWorkspaceEnvironment<Method extends WorkspaceEnvironmentRpcMethod>(
  method: Method,
  params: WorkspaceEnvironmentParamsByMethod[Method],
  deps: WorkspaceEnvironmentRouterDeps,
): Promise<unknown> {
  return await workspaceEnvironmentHandlers[method](deps, params);
}

function requireWorkspace(
  deps: WorkspaceEnvironmentRouterDeps,
  workspaceId: string,
): void {
  if (deps.workspaceService.findById(workspaceId)) return;
  throw new WorkspaceEnvironmentServiceError(
    "WORKSPACE_ENVIRONMENT_NOT_FOUND",
    `Workspace not found: ${workspaceId}`,
  );
}
