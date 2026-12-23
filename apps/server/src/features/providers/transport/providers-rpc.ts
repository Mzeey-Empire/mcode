import { Effect, Result } from "effect";
import type { BoundaryRunner } from "@mcode/shared/effect";
import type { NativeProviderRegistry } from "../composition/provider-resources.js";
import type { ProviderCapabilityKind, ProviderCatalogContext, ProviderCatalogFreshness, ProviderCatalogRequest, ProviderCatalogSourceDiagnostic, ProviderPluginCapability, SelectableProviderAgent } from "@mcode/contracts/providers/capability-catalog";
import type { ProviderUsageInfo } from "@mcode/contracts/providers/usage";
import type { SkillInfo } from "@mcode/contracts/skills";
import type { WsMethodName } from "@mcode/contracts/ws/methods";
import { logger } from "@mcode/shared";
import type { HostRuntime } from "@mcode/shared/node/host-runtime";
import type { ProviderAvailabilityService } from "../availability/provider-availability-service.js";
import type {
  CodexCatalogRefreshResult,
  CodexCatalogService,
} from "../catalog/codex-catalog-service.js";
import type { DevinCatalogService } from "../catalog/devin-catalog-service.js";
import type { ProviderCatalogService } from "../catalog/provider-catalog-service.js";
import type { ConfigService } from "../configuration/config-service.js";
import type { ModelCacheService } from "../models/model-cache-service.js";
import type { ProviderStatusService } from "../status/provider-status-service.js";
import type { SkillService } from "../../agents/skills/catalog/skill-service.js";
import type { GitWorktreeService } from "../../projects/git/git-worktree-service.js";
import type { WorkspaceService } from "../../projects/lifecycle/workspace-service.js";
import type { ThreadRepo } from "../../thread-control/persistence/thread-repo.js";
import { buildProviderCatalogSnapshot } from "./provider-catalog.js";
import { providerReplayMode } from "../../replay/provider-replay-runtime.js";

type ProviderRpcMethod = Extract<
  WsMethodName,
  | "config.discover"
  | "provider.catalog"
  | "provider.listModels"
  | "provider.listModes"
  | "provider.getUsage"
  | "providers.listAvailability"
  | "providers.listStatus"
  | "providers.updateCli"
  | "providers.acknowledgeModels"
>;

type ProviderIdParams = {
  providerId: ProviderCatalogRequest["providerId"];
};

type ProviderRpcParamsByMethod = {
  "config.discover": { workspacePath: string };
  "provider.catalog": ProviderCatalogRequest;
  "provider.listModels": ProviderIdParams;
  "provider.listModes": ProviderIdParams;
  "provider.getUsage": ProviderIdParams;
  "providers.listAvailability": Record<never, never>;
  "providers.listStatus": { force?: boolean };
  "providers.updateCli": ProviderIdParams;
  "providers.acknowledgeModels": ProviderIdParams;
};

/** Defines the dependencies required by provider transport routes. */
export interface ProviderRouterDeps {
  runtime: Pick<HostRuntime, "platform">;
  configService: Pick<ConfigService, "discover">;
  workspaceService: Pick<WorkspaceService, "findById">;
  threadRepo: Pick<ThreadRepo, "findById">;
  gitWorktrees: Pick<GitWorktreeService, "resolveWorkingDir">;
  skillService: Pick<SkillService, "list">;
  codexCatalogService: Pick<CodexCatalogService, "currentSnapshot" | "refresh">;
  devinCatalogService: Pick<DevinCatalogService, "refresh">;
  providerCatalogService: Pick<ProviderCatalogService, "request">;
  providerAvailability: Pick<
    ProviderAvailabilityService,
    "assertEnabled" | "assertUsable" | "refreshAvailability"
  >;
  modelCacheService: Pick<ModelCacheService, "listModels">;
  nativeProviderRegistry: Pick<typeof NativeProviderRegistry.Service, "resolve">;
  effectRunner: BoundaryRunner<never>;
  providerStatus: Pick<ProviderStatusService, "listStatus" | "updateCli" | "acknowledgeModels">;
}

type ProviderRpcHandlerMap = {
  [Method in ProviderRpcMethod]: (
    deps: ProviderRouterDeps,
    params: ProviderRpcParamsByMethod[Method],
  ) => Promise<unknown> | unknown;
};

const providerRpcHandlers: ProviderRpcHandlerMap = {
  "config.discover": async (deps, params) => await deps.configService.discover(params.workspacePath),
  "provider.catalog": (deps, params) => routeProviderCatalog(deps, params),
  "provider.listModels": (deps, params) => {
    deps.providerAvailability.assertEnabled(params.providerId);
    return deps.modelCacheService.listModels(params.providerId);
  },
  "provider.listModes": async (deps, params) => {
    deps.providerAvailability.assertEnabled(params.providerId);
    const provider = deps.nativeProviderRegistry.resolve(params.providerId);
    if (!provider.listModes) return null;
    const command: Effect.Effect<string[] | null, Effect.Error<ReturnType<typeof provider.listModes>>> = provider.listModes();
    const result = await deps.effectRunner.run(Effect.result(command));
    return Result.getOrThrowWith(result, (failure) => failure.cause);
  },
  "provider.getUsage": (deps, params) => routeProviderUsage(deps, params.providerId),
  "providers.listAvailability": (deps) => deps.providerAvailability.refreshAvailability(),
  // Status refreshes and CLI updates are where a user expects a fresh install or upgrade to show, so recheck
  // availability too. It runs in the background: a change is broadcast, and awaiting it would let a slow probe
  // delay this reply past newer status pushes, which the reply would then overwrite.
  "providers.listStatus": (deps, params) => {
    refreshAvailabilityInBackground(deps);
    return deps.providerStatus.listStatus(params);
  },
  "providers.updateCli": async (deps, params) => {
    const status = await deps.providerStatus.updateCli(params.providerId);
    refreshAvailabilityInBackground(deps);
    return status;
  },
  "providers.acknowledgeModels": (deps, params) => deps.providerStatus.acknowledgeModels(params.providerId),
};

/** Checks whether a method belongs to the Provider transport route family. */
export function isProviderRpcMethod(method: string): method is ProviderRpcMethod {
  return Object.hasOwn(providerRpcHandlers, method);
}

/** Routes validated Provider RPC parameters to the Provider feature. */
export async function routeProviderRpc<Method extends ProviderRpcMethod>(
  method: Method,
  params: ProviderRpcParamsByMethod[Method],
  deps: ProviderRouterDeps,
): Promise<unknown> {
  return await providerRpcHandlers[method](deps, params);
}

function routeProviderCatalog(
  deps: ProviderRouterDeps,
  params: ProviderCatalogRequest,
) {
  const { cwd, context } = resolveProviderCatalogContext(deps, params);
  if (providerReplayMode === "replay" && params.providerId !== "claude" && params.providerId !== "codex") {
    return buildProviderCatalogSnapshot({ providerId: params.providerId, context, skills: [] });
  }
  const workspaceRoot = params.workspaceId
    ? deps.workspaceService.findById(params.workspaceId)?.path
    : undefined;
  const buildSnapshot = (catalog?: ProviderCatalogRefreshData) => buildCatalogSnapshot(
    deps,
    params,
    context,
    cwd,
    catalog,
  );
  return deps.providerCatalogService.request({
    request: params,
    context,
    cwd,
    ...(params.threadId && workspaceRoot ? { fallbackCwd: workspaceRoot } : {}),
    refresh: async () => refreshProviderCatalog(deps, params, cwd, buildSnapshot),
    ...(params.providerId === "codex" ? {
      refreshFromCache: async () => buildSnapshot(deps.codexCatalogService.currentSnapshot(cwd)),
    } : {}),
  });
}

/** Minimal refresh shape native catalog services expose to the snapshot builder. */
interface ProviderCatalogRefreshData {
  readonly skills: readonly SkillInfo[];
  readonly prompts?: readonly SkillInfo[];
  readonly plugins?: readonly ProviderPluginCapability[];
  readonly agents?: readonly SelectableProviderAgent[];
  readonly diagnostics?: readonly ProviderCatalogSourceDiagnostic[];
  readonly freshness?: ProviderCatalogFreshness;
}

async function buildCatalogSnapshot(
  deps: ProviderRouterDeps,
  params: ProviderCatalogRequest,
  context: ProviderCatalogContext,
  cwd: string | undefined,
  catalog?: ProviderCatalogRefreshData,
) {
  return buildProviderCatalogSnapshot({
    providerId: params.providerId,
    context,
    skills: await catalogSkills(deps, params, cwd, catalog),
    entries: catalog?.plugins,
    agents: catalog?.agents,
    diagnostics: catalog?.diagnostics,
    freshness: catalog?.freshness,
  });
}

async function catalogSkills(
  deps: ProviderRouterDeps,
  params: ProviderCatalogRequest,
  cwd: string | undefined,
  catalog?: ProviderCatalogRefreshData,
): Promise<SkillInfo[]> {
  return catalog
    ? [...catalog.skills, ...(catalog.prompts ?? [])]
    : await deps.skillService.list(cwd, params.providerId);
}

async function refreshProviderCatalog(
  deps: ProviderRouterDeps,
  params: ProviderCatalogRequest,
  cwd: string | undefined,
  buildSnapshot: (catalog?: ProviderCatalogRefreshData) => Promise<ReturnType<typeof buildProviderCatalogSnapshot>>,
) {
  if (params.providerId === "devin") {
    const catalog = await deps.devinCatalogService.refresh(cwd);
    return {
      snapshot: await buildSnapshot(catalog),
      confirmedEntryKinds: catalog.skillsAvailable ? ["skill"] as const : [],
    };
  }
  if (params.providerId !== "codex") return buildSnapshot();
  const catalog = await deps.codexCatalogService.refresh(cwd);
  return {
    snapshot: await buildSnapshot(catalog),
    confirmedEntryKinds: confirmedCodexEntryKinds(catalog),
  };
}

function confirmedCodexEntryKinds(
  catalog: CodexCatalogRefreshResult,
): ProviderCapabilityKind[] {
  return [
    ...(catalog.skillsAvailable
      ? ["skill", "plugin", "providerCommand"] as const
      : []),
    ...(catalog.promptsAvailable ? ["customPrompt"] as const : []),
  ];
}

function resolveProviderCatalogContext(
  deps: ProviderRouterDeps,
  params: ProviderCatalogRequest,
): { cwd: string | undefined; context: ProviderCatalogContext } {
  if (params.workspaceId) {
    return {
      cwd: resolveWorkspaceRepoPath(deps, params.workspaceId, params.threadId),
      context: {
        scope: "workspace",
        workspaceId: params.workspaceId,
        ...(params.threadId ? { threadId: params.threadId } : {}),
      },
    };
  }
  if (params.cwd) {
    return { cwd: params.cwd, context: { scope: "path", cwd: params.cwd } };
  }
  return { cwd: undefined, context: { scope: "user" } };
}

function resolveWorkspaceRepoPath(
  deps: ProviderRouterDeps,
  workspaceId: string,
  threadId?: string,
): string {
  const workspace = deps.workspaceService.findById(workspaceId);
  if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`);
  if (!threadId) return workspace.path;

  const thread = deps.threadRepo.findById(threadId);
  if (!thread) throw new Error(`Thread not found: ${threadId}`);
  if (thread.workspace_id !== workspaceId) {
    throw new Error(`Thread ${threadId} does not belong to workspace ${workspaceId}`);
  }
  return deps.gitWorktrees.resolveWorkingDir(
    workspace.path,
    thread.mode,
    thread.worktree_path,
  );
}

async function routeProviderUsage(
  deps: ProviderRouterDeps,
  providerId: ProviderCatalogRequest["providerId"],
): Promise<ProviderUsageInfo> {
  await deps.providerAvailability.assertUsable(providerId);
  const provider = deps.nativeProviderRegistry.resolve(providerId);
  if (!provider.getUsage) return unsupportedUsageSnapshot(provider.id);
  const command: Effect.Effect<ProviderUsageInfo, Effect.Error<ReturnType<typeof provider.getUsage>>> = provider.getUsage();
  const result = await deps.effectRunner.run(Effect.result(command));
  return Result.isFailure(result)
    ? unavailableUsageSnapshot(provider.id, result.failure.cause)
    : readyUsageSnapshot(result.success);
}

function unsupportedUsageSnapshot(providerId: string): ProviderUsageInfo {
  return {
    providerId,
    quotaCategories: [],
    usageStatus: "unsupported",
    failedAt: new Date().toISOString(),
    diagnostic: "Provider usage is not supported",
  };
}

function unavailableUsageSnapshot(providerId: string, error: unknown): ProviderUsageInfo {
  const diagnostic = redactedUsageDiagnostic(error);
  logger.warn("Provider usage refresh failed", {
    providerId,
    sourceKind: "getUsage",
    lastRefreshTime: new Date().toISOString(),
    reason: diagnostic,
  });
  return {
    providerId,
    quotaCategories: [],
    usageStatus: "unavailable",
    failedAt: new Date().toISOString(),
    diagnostic,
  };
}

function readyUsageSnapshot(usage: ProviderUsageInfo): ProviderUsageInfo {
  return {
    ...usage,
    usageStatus: usage.quotaCategories.length > 0 ? "ready" : "ready-empty",
    fetchedAt: new Date().toISOString(),
    diagnostic: undefined,
    failedAt: undefined,
  };
}

function redactedUsageDiagnostic(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/(token|api[_-]?key|authorization|password|secret)=\S+/gi, "$1=[redacted]")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[redacted-email]")
    .slice(0, 240);
}

function refreshAvailabilityInBackground(deps: ProviderRouterDeps): void {
  deps.providerAvailability.refreshAvailability().catch((error: unknown) => {
    logger.warn("Provider availability refresh failed", { error: error instanceof Error ? error.message : String(error) });
  });
}
