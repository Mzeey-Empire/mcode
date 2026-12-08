import { createMockThreadPullRequest, createMockThread, createMockWorkspace } from "@mcode/contracts/testing";
import "reflect-metadata";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeFSPromises from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { diag, parseDiagLine, threadRecordingFileId } from "@mcode/shared/diagnostics";
import type { WebSocket } from "ws";
import { hostRuntime } from "@mcode/shared/node/host-runtime";
import { logger } from "@mcode/shared";
import { runBoundary } from "@mcode/shared/effect";
import { TurnAdmissionError } from "@mcode/shared/turn-admission";
import { mapRouteError, routeMessage, type RouterDeps } from "../ws-router.js";
import { GitPushError } from "../../../features/projects/git/git-push-service.js";
import { ProviderDisabledError } from "../../../features/providers/availability/provider-availability-errors.js";
import { DraftImageMissingError } from "../../../features/attachments/storage/draft-image-missing-error.js";
import { ThreadSaveBlockedError } from "../../../features/agents/canonical/accepted-save-failure.js";
import { executionWriterFailure, restoreExecutionWriterFailure } from "../../../features/agents/execution/execution-writer-failure.js";
import { CodexCatalogService } from "../../../features/providers/catalog/codex-catalog-service.js";
import { ProviderCatalogService } from "../../../features/providers/catalog/provider-catalog-service.js";
import { ProviderCatalogSnapshotRepo } from "../../../features/providers/catalog/persistence/provider-catalog-snapshot-repo.js";
import { openReadOnlyDatabase } from "../../../runtime/persistence/sqlite/read-only-database.js";
import { createOwnedTestDatabase } from "../../../features/projects/testing/owned-test-database.js";
import { ThreadRepo } from "../../../features/thread-control/persistence/thread-repo.js";
import { WorkspaceRepo } from "../../../features/projects/persistence/workspace-repo.js";
import type { ProjectActionService } from "../../../features/projects/environment/project-action-service.js";
import { WorkspaceEnvironmentService } from "../../../features/projects/environment/workspace-environment-service.js";
import { _resetForTest, addClient } from "../push.js";
import { RECAP_MAX_MESSAGE_CONTENT_CHARS, RECAP_MAX_MESSAGES, RECAP_MAX_PREVIOUS_RECAP_CHARS } from "@mcode/contracts/ws/methods";
import {
  resetTransportPayloadValidatorForTest,
  setTransportPayloadValidatorForTest,
  type TransportPayloadValidator,
} from "../payload-validation.js";

function fakeOpenSocket(received: Array<{ buf: Buffer; binary: boolean }>): WebSocket {
  const ws: Partial<WebSocket> = {
    readyState: 1,
    OPEN: 1,
    bufferedAmount: 0,
    terminate: vi.fn(),
    send: ((data: unknown, opts?: { binary?: boolean }) => {
      const buf = Buffer.isBuffer(data)
        ? data
        : Buffer.from(data as Uint8Array);
      received.push({ buf, binary: !!opts?.binary });
    }) as WebSocket["send"],
  };
  return ws as WebSocket;
}

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void; readonly reject: (reason: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });
  return { promise, resolve, reject };
}

function createIdempotentRelease(): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
  };
}

function createProjectActionServiceMock() {
  const beginWorkspaceTeardown = vi.fn(async () => createIdempotentRelease());
  const beginThreadTeardown = vi.fn(async () => createIdempotentRelease());
  const stopForThread = vi.fn(async () => undefined);
  const service = {
    onUpdate: vi.fn(() => () => undefined),
    list: vi.fn(() => []),
    get: vi.fn(() => null),
    start: vi.fn(async () => { throw new Error("Project Action start was not configured for this router test"); }),
    stop: vi.fn(async () => null),
    restart: vi.fn(async () => { throw new Error("Project Action restart was not configured for this router test"); }),
    stopForThread,
    beginThreadTeardown,
    beginWorkspaceTeardown,
    reopenThread: vi.fn(),
    dispose: vi.fn(async () => undefined),
    recoverStaleRuns: vi.fn(async () => []),
  } satisfies Pick<
    ProjectActionService,
    | "onUpdate"
    | "list"
    | "get"
    | "start"
    | "stop"
    | "restart"
    | "stopForThread"
    | "beginThreadTeardown"
    | "beginWorkspaceTeardown"
    | "reopenThread"
    | "dispose"
    | "recoverStaleRuns"
  >;
  return { service, beginWorkspaceTeardown, beginThreadTeardown, stopForThread };
}

const databaseCleanups: Array<() => Promise<void>> = [];
const catalogServices: ProviderCatalogService[] = [];

function routerStorageFixture() {
  const fixture = createOwnedTestDatabase();
  const reader = openReadOnlyDatabase(fixture.db.filename);
  databaseCleanups.push(async () => { reader.close(true); await fixture.close(); });
  return { reader, seed: fixture.db, writer: fixture.writer };
}

function catalogService(snapshots: ProviderCatalogSnapshotRepo): ProviderCatalogService {
  const service = new ProviderCatalogService(snapshots);
  catalogServices.push(service);
  return service;
}

afterEach(async () => {
  const catalogResults = await Promise.allSettled(catalogServices.splice(0).map((service) => service.close()));
  const databaseResults = await Promise.allSettled(databaseCleanups.splice(0).map((close) => close()));
  const failures = [...catalogResults, ...databaseResults].filter((result) => result.status === "rejected");
  if (failures.length) throw new AggregateError(failures.map((result) => result.reason), "Router fixture cleanup failed");
});

describe("routeMessage result validation seam", () => {
  afterEach(() => {
    resetTransportPayloadValidatorForTest();
  });

  it("delegates RPC result validation to the configured adapter", async () => {
    const validateRpcResult = vi.fn();
    const validator: TransportPayloadValidator = {
      validatePush: (_channel, data) => ({ ok: true, data }),
      validateRpcResult,
    };
    setTransportPayloadValidatorForTest(validator);

    const response = await routeMessage(
      JSON.stringify({ id: "req-1", method: "app.version", params: {} }),
      {} as RouterDeps,
    );

    expect(response.id).toBe("req-1");
    expect(typeof response.result).toBe("string");
    expect(validateRpcResult).toHaveBeenCalledWith(
      "app.version",
      response.result,
      expect.anything(),
    );
  });
});

describe("routeMessage wire errors", () => {
  const deps = { effectRunner: { run: runBoundary } } as RouterDeps;

  it("maps malformed JSON to PARSE_ERROR", async () => {
    expect(await routeMessage("{", deps)).toEqual({
      id: "unknown", error: { code: "PARSE_ERROR", message: "Invalid JSON" },
    });
  });

  it("maps an invalid envelope to INVALID_REQUEST with its request id", async () => {
    expect(await routeMessage(JSON.stringify({ id: "envelope", method: 7, params: {} }), deps)).toEqual({
      id: "envelope",
      error: {
        code: "INVALID_REQUEST",
        message: JSON.stringify([{
          code: "invalid_type", expected: "string", received: "number",
          path: ["method"], message: "Expected string, received number",
        }], null, 2),
      },
    });
  });

  it("maps an unknown method to METHOD_NOT_FOUND", async () => {
    expect(await routeMessage(JSON.stringify({ id: "method", method: "missing.method", params: {} }), deps)).toEqual({
      id: "method", error: { code: "METHOD_NOT_FOUND", message: "Unknown method: missing.method" },
    });
  });

  it("maps invalid params to INVALID_PARAMS", async () => {
    expect(await routeMessage(JSON.stringify({
      id: "params", method: "push.subscribeThread", params: { threadId: 7 },
    }), deps)).toEqual({
      id: "params",
      error: {
        code: "INVALID_PARAMS",
        message: JSON.stringify([{
          code: "invalid_type", expected: "string", received: "number",
          path: ["threadId"], message: "Expected string, received number",
        }], null, 2),
      },
    });
  });

  it("retains workspace environment validation issue data", async () => {
    expect(await routeMessage(JSON.stringify({
      id: "environment", method: "workspace.environment.read", params: { workspaceId: 7 },
    }), deps)).toEqual({
      id: "environment",
      error: {
        code: "WORKSPACE_ENVIRONMENT_VALIDATION",
        message: "Workspace environment request failed validation",
        data: { issues: [{
          path: ["workspaceId"], code: "INVALID_TYPE", reason: "invalid_value",
          message: "Expected string, received number",
        }] },
      },
    });
  });

  it("retains unsupported workspace environment version issue data", async () => {
    expect(await routeMessage(JSON.stringify({
      id: "version", method: "workspace.environment.save",
      params: { workspaceId: "workspace-1", sourceRevision: null, document: { version: "0.2.0", actions: [] } },
    }), deps)).toEqual({
      id: "version",
      error: {
        code: "WORKSPACE_ENVIRONMENT_UNSUPPORTED_VERSION",
        message: "Workspace environment version is not supported",
        data: { issues: [{
          path: ["document", "version"], code: "UNSUPPORTED_VERSION", reason: "unsupported_version",
          message: "Unsupported workspace environment version: 0.2.0",
        }] },
      },
    });
  });

  it("rejects an invalid terminal diagnostics result with INTERNAL_ERROR", async () => {
    const invalidDiagnostics = {
      ...deps, terminalDiagnosticsService: { getBundle: () => ({}) },
    } as RouterDeps;
    expect(await routeMessage(JSON.stringify({
      id: "diagnostics", method: "terminal.diagnostics.getBundle", params: {},
    }), invalidDiagnostics)).toEqual({
      id: "diagnostics",
      error: { code: "INTERNAL_ERROR", message: "Terminal diagnostics result violated its contract" },
    });
  });
});

describe("routeMessage agent.child.stop", () => {
  it("routes the distinct child-stop action to the sub-agent lifecycle service", async () => {
    const stop = vi.fn().mockResolvedValue({
      childThreadId: "child-thread",
      status: "interrupted",
    });

    const response = await routeMessage(JSON.stringify({
      id: "child-stop-1",
      method: "agent.child.stop",
      params: {
        owningParentThreadId: "parent-thread",
        childThreadId: "child-thread",
      },
    }), {
      subagentRosterService: { stop },
    } as unknown as RouterDeps);

    expect(response).toEqual({
      id: "child-stop-1",
      result: { childThreadId: "child-thread", status: "interrupted" },
    });
    expect(stop).toHaveBeenCalledWith({
      owningParentThreadId: "parent-thread",
      childThreadId: "child-thread",
    });
  });
});

describe("routeMessage provider.catalog", () => {
  it("merges scoped standalone agents and non-colliding config registrations", async () => {
    const root = await NodeFSPromises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "mcode-provider-catalog-ws-"));
    const codexHome = NodePath.join(root, "codex-home");
    const cwd = NodePath.join(root, "workspace");
    await NodeFSPromises.mkdir(NodePath.join(codexHome, "agents"), { recursive: true });
    await NodeFSPromises.mkdir(NodePath.join(cwd, ".codex", "agents"), { recursive: true });
    await Promise.all([
      NodeFSPromises.writeFile(
        NodePath.join(codexHome, "agents", "reviewer.toml"),
        'name = "reviewer"\ndescription = "Global review"\n',
      ),
      NodeFSPromises.writeFile(
        NodePath.join(codexHome, "agents", "global-only.toml"),
        'name = "global-only"\n',
      ),
      NodeFSPromises.writeFile(
        NodePath.join(cwd, ".codex", "agents", "reviewer.toml"),
        'name = "reviewer"\ndescription = "Project review"\n',
      ),
      NodeFSPromises.writeFile(NodePath.join(cwd, ".codex", "agents", "broken.toml"), 'name = "broken\n'),
    ]);
    const client = Object.assign(new NodeEvents.EventEmitter(), {
      isAlive: true,
      start: vi.fn(async () => undefined),
      kill: vi.fn(async () => undefined),
      listSkills: vi.fn(async (cwds?: string[]) => ({
        data: [{ cwd: cwds?.[0] ?? "", errors: [], skills: [] }],
      })),
      listPlugins: vi.fn(async () => ({
        marketplaces: [],
        marketplaceLoadErrors: [],
      })),
      readPlugin: vi.fn(async () => ({ plugin: {} })),
      readConfig: vi.fn(async (configCwd?: string) => ({
        config: {
          agents: {
            reviewer: {
              description: "Configured review",
              config_file: "C:/config/reviewer.toml",
            },
            configured_only: {
              description: `Configured for ${configCwd}`,
              config_file: "C:/config/configured-only.toml",
            },
          },
        },
      })),
    });
    const codexCatalogService = new CodexCatalogService(
      { get: () => ({ provider: { cli: { codex: "codex" } } }) } as never,
      { isWindowsJob: false } as never,
      { getEnv: () => ({ CODEX_HOME: codexHome }) } as never,
      { create: () => client } as never,
      {
        refresh: vi.fn(async () => ({ prompts: [], diagnostics: [], available: true })),
        currentPrompts: vi.fn(() => []),
      } as never,
      hostRuntime,
    );
    const fixture = routerStorageFixture();
    const db = fixture.reader;
    const providerCatalogService = catalogService(
      new ProviderCatalogSnapshotRepo(db, fixture.writer),
    );
    const deps = {
      codexCatalogService,
      providerCatalogService,
      skillService: { list: vi.fn(async () => []) },
    } as unknown as RouterDeps;

    try {
      const changed = new Promise<import("@mcode/contracts/providers/capability-catalog").ProviderCatalogChange>((resolve) => {
        providerCatalogService.onChanged(resolve);
      });
      const response = await routeMessage(JSON.stringify({
        id: "catalog-agents",
        method: "provider.catalog",
        params: { providerId: "codex", cwd },
      }), deps);

      expect(response.result).toMatchObject({
        freshness: { status: "stale" },
        selectableAgents: [],
      });
      await expect(changed).resolves.toMatchObject({
        selectableAgents: {
          additions: expect.arrayContaining([
            expect.objectContaining({ name: "global-only" }),
            expect.objectContaining({ name: "reviewer", description: "Project review" }),
            expect.objectContaining({ name: "configured_only" }),
          ]),
        },
        diagnostics: [expect.objectContaining({
          code: "discovery-error",
          rejectedSource: "broken.toml",
        })],
      });
      expect(client.readConfig).toHaveBeenCalledWith(cwd);
    } finally {
      await codexCatalogService.shutdown();
      await NodeFSPromises.rm(root, { recursive: true, force: true });
    }
  });

  it("publishes standalone agents when the app-server catalog fails on first load", async () => {
    const root = await NodeFSPromises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "mcode-provider-catalog-offline-ws-"));
    const codexHome = NodePath.join(root, "codex-home");
    const cwd = NodePath.join(root, "workspace");
    await NodeFSPromises.mkdir(NodePath.join(codexHome, "agents"), { recursive: true });
    await NodeFSPromises.mkdir(cwd, { recursive: true });
    await NodeFSPromises.writeFile(
      NodePath.join(codexHome, "agents", "offline-review.toml"),
      'name = "offline-review"\ndescription = "Standalone review"\n',
    );
    const client = Object.assign(new NodeEvents.EventEmitter(), {
      isAlive: true,
      start: vi.fn(async () => undefined),
      kill: vi.fn(async () => undefined),
      listSkills: vi.fn(async () => {
        throw new Error("unavailable");
      }),
      listPlugins: vi.fn(async () => ({
        marketplaces: [],
        marketplaceLoadErrors: [],
      })),
      readPlugin: vi.fn(async () => ({ plugin: {} })),
      readConfig: vi.fn(async () => ({ config: {} })),
    });
    const codexCatalogService = new CodexCatalogService(
      { get: () => ({ provider: { cli: { codex: "codex" } } }) } as never,
      { isWindowsJob: false } as never,
      { getEnv: () => ({ CODEX_HOME: codexHome }) } as never,
      { create: () => client } as never,
      {
        refresh: vi.fn(async () => ({ prompts: [], diagnostics: [], available: true })),
        currentPrompts: vi.fn(() => []),
      } as never,
      hostRuntime,
    );
    const fixture = routerStorageFixture();
    const db = fixture.reader;
    const providerCatalogService = catalogService(
      new ProviderCatalogSnapshotRepo(db, fixture.writer),
    );
    const deps = {
      codexCatalogService,
      providerCatalogService,
      skillService: { list: vi.fn(async () => []) },
    } as unknown as RouterDeps;

    try {
      const changed = new Promise<import("@mcode/contracts/providers/capability-catalog").ProviderCatalogChange>((resolve) => {
        providerCatalogService.onChanged(resolve);
      });
      const response = await routeMessage(JSON.stringify({
        id: "catalog-offline-agents",
        method: "provider.catalog",
        params: { providerId: "codex", cwd },
      }), deps);

      expect(response.result).toMatchObject({
        freshness: { status: "stale" },
        selectableAgents: [],
      });
      await expect(changed).resolves.toMatchObject({
        freshness: { status: "fresh" },
        selectableAgents: {
          additions: [expect.objectContaining({
            name: "offline-review",
            description: "Standalone review",
          })],
        },
        diagnostics: [expect.objectContaining({
          code: "source-unavailable",
          message: expect.stringContaining("agent registrations"),
        })],
      });
    } finally {
      await codexCatalogService.shutdown();
      await NodeFSPromises.rm(root, { recursive: true, force: true });
    }
  });

  it("returns persisted Codex Skills immediately and reconciles refreshes in the background", async () => {
    let catalogVersion = 1;
    const client = Object.assign(new NodeEvents.EventEmitter(), {
      isAlive: true,
      start: vi.fn(async () => undefined),
      kill: vi.fn(async () => undefined),
      readConfig: vi.fn(async (cwd?: string) => ({
        config: {
          agents: {
            configured_reviewer: {
              description: `Configured reviewer for ${cwd ?? "user"}`,
              config_file: "C:/users/test/.codex/agents/configured-reviewer.toml",
            },
          },
        },
      })),
      listSkills: vi.fn(async (cwds?: string[]) => {
        const cwd = cwds?.[0] ?? "";
        const projectSkill = catalogVersion === 1 ? "review" : "ship";
        return {
        data: [{
          cwd,
          errors: [],
          skills: [
            {
              name: "review",
              description: "Review global changes",
              enabled: true,
              scope: "user",
              path: "C:/users/test/.codex/skills/review/SKILL.md",
            },
            {
              name: "prompts:release",
              description: "A Skill with the same name as a custom prompt",
              enabled: true,
              scope: "user",
              path: "C:/users/test/.codex/skills/prompts-release/SKILL.md",
            },
            {
              name: projectSkill,
              description: `${projectSkill} project changes`,
              enabled: true,
              scope: "repo",
              path: `${cwd}/.codex/skills/${projectSkill}/SKILL.md`,
            },
          ],
        }],
        };
      }),
      listPlugins: vi.fn(async (cwds?: string[]) => ({
        marketplaces: [{
          name: "personal",
          path: "C:/marketplaces/personal",
          interface: null,
          plugins: catalogVersion === 1
            ? [
                {
                  id: "review@personal",
                  name: "review",
                  installed: true,
                  enabled: true,
                  interface: {
                    displayName: "review",
                    shortDescription: `Review plugin for ${cwds?.[0] ?? "user"}`,
                    capabilities: ["mcp"],
                  },
                },
                {
                  id: "disabled@personal",
                  name: "disabled",
                  installed: true,
                  enabled: false,
                  interface: { shortDescription: "Disabled" },
                },
              ]
            : [{
                id: "browser@personal",
                name: "browser",
                installed: true,
                enabled: true,
                interface: { shortDescription: "Browse pages", capabilities: ["mcp"] },
              }],
        }],
        marketplaceLoadErrors: catalogVersion === 1
          ? [{
              marketplacePath: "C:/marketplaces/broken.json",
              message: "invalid metadata",
            }]
          : [],
      })),
      readPlugin: vi.fn(async () => ({ plugin: { description: "Plugin details" } })),
    });
    const create = vi.fn(() => client);
    const customPrompt = {
      name: "prompts:release",
      description: "Prepare a release",
      kind: "command" as const,
      source: "user" as const,
      providers: ["codex"],
      nativeName: "release",
      path: "C:/users/test/.codex/prompts/release.md",
    };
    const customPromptService = {
      refresh: vi.fn(async () => ({
        prompts: [customPrompt],
        diagnostics: [],
        available: true,
      })),
      currentPrompts: vi.fn(() => [customPrompt]),
    };
    const codexCatalogService = new CodexCatalogService(
      { get: () => ({ provider: { cli: { codex: "codex" } } }) } as never,
      { isWindowsJob: false } as never,
      { getEnv: () => ({}) } as never,
      { create } as never,
      customPromptService as never,
      hostRuntime,
    );
    const refresh = vi.spyOn(codexCatalogService, "refresh");
    const fixture = routerStorageFixture();
    const db = fixture.reader;
    const insertWorkspace = fixture.seed.prepare(
      "INSERT INTO workspaces (id, name, path) VALUES (?, ?, ?)",
    );
    insertWorkspace.run("workspace-1", "Workspace 1", "C:/repo");
    insertWorkspace.run("workspace-2", "Workspace 2", "C:/other");
    const snapshotRepo = new ProviderCatalogSnapshotRepo(db, fixture.writer);
    const providerCatalogService = catalogService(snapshotRepo);
    const list = vi.fn().mockImplementation(async (_cwd, _providerId, discoveredSkills = []) => (
      discoveredSkills
    ));
    const threadLookup = vi.fn();
    const deps = {
      workspaceService: {
        findById: vi.fn((workspaceId: string) => ({
          id: workspaceId,
          path: workspaceId === "workspace-2" ? "C:/other" : "C:/repo",
        })),
      },
      threadRepo: { findById: threadLookup },
      codexCatalogService,
      providerCatalogService,
      skillService: { list },
    } as unknown as RouterDeps;

    const firstChange = new Promise<import("@mcode/contracts/providers/capability-catalog").ProviderCatalogChange>((resolve) => {
      providerCatalogService.onChanged(resolve);
    });

    const response = await routeMessage(JSON.stringify({
      id: "catalog-1",
      method: "provider.catalog",
      params: { providerId: "codex", workspaceId: "workspace-1" },
    }), deps);

    expect(response.error).toBeUndefined();
    expect(response.result).toMatchObject({
      providerId: "codex",
      context: { scope: "workspace", workspaceId: "workspace-1" },
      freshness: { status: "stale" },
      diagnostics: [],
      entries: [],
    });
    await expect(firstChange).resolves.toMatchObject({
      request: { providerId: "codex", workspaceId: "workspace-1" },
      additions: expect.arrayContaining([
        expect.objectContaining({ name: "review", kind: "skill" }),
        expect.objectContaining({
          name: "review",
          kind: "plugin",
          mentionPath: "plugin://review@personal",
        }),
        expect.objectContaining({ name: "prompts:release", kind: "skill" }),
        expect.objectContaining({ name: "prompts:release", kind: "customPrompt" }),
      ]),
      diagnostics: [expect.objectContaining({
        code: "discovery-error",
        sourceKind: "appServerPlugins",
        rejectedSource: "broken.json",
      })],
      freshness: { status: "fresh" },
      selectableAgents: {
        additions: [expect.objectContaining({ name: "configured_reviewer" })],
      },
    });
    expect(refresh).toHaveBeenCalledWith("C:/repo");
    expect(threadLookup).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(1);
    expect(client.start).toHaveBeenCalledTimes(1);
    expect(client.listSkills).toHaveBeenCalledWith(["C:/repo"], false);
    expect(client.listPlugins).toHaveBeenCalledWith(["C:/repo"]);
    expect(client.readPlugin).not.toHaveBeenCalled();
    expect(client.readConfig).toHaveBeenCalledWith("C:/repo");
    expect(list).not.toHaveBeenCalled();
    expect((response.result as {
      selectableAgents: Array<{ providerId: string; nativeId: string }>;
    }).selectableAgents.every((agent) => agent.providerId === "codex" && agent.nativeId.length > 0))
      .toBe(true);

    const restartedCatalogService = catalogService(snapshotRepo);
    (deps as { providerCatalogService: ProviderCatalogService }).providerCatalogService = restartedCatalogService;
    const restartedChange = new Promise<import("@mcode/contracts/providers/capability-catalog").ProviderCatalogChange>((resolve) => {
      restartedCatalogService.onChanged((change) => {
        if (change.request.workspaceId === "workspace-1") resolve(change);
      });
    });
    const restartedResponse = await routeMessage(JSON.stringify({
      id: "catalog-restarted",
      method: "provider.catalog",
      params: { providerId: "codex", workspaceId: "workspace-1" },
    }), deps);
    expect(restartedResponse.result).toMatchObject({
      freshness: { status: "stale" },
      entries: expect.arrayContaining([
        expect.objectContaining({ name: "review" }),
        expect.objectContaining({ name: "prompts:release" }),
      ]),
    });
    await restartedChange;

    const otherWorkspaceChange = new Promise<import("@mcode/contracts/providers/capability-catalog").ProviderCatalogChange>((resolve) => {
      restartedCatalogService.onChanged((change) => {
        if (change.request.workspaceId === "workspace-2") resolve(change);
      });
    });
    const otherWorkspaceResponse = await routeMessage(JSON.stringify({
      id: "catalog-2",
      method: "provider.catalog",
      params: { providerId: "codex", workspaceId: "workspace-2" },
    }), deps);
    expect(otherWorkspaceResponse.error).toBeUndefined();
    expect((otherWorkspaceResponse.result as { entries: unknown[] }).entries).toEqual([]);
    await otherWorkspaceChange;
    expect(client.listSkills).toHaveBeenLastCalledWith(["C:/other"], false);

    catalogVersion = 2;
    const refreshed = new Promise<string | undefined>((resolve) => {
      codexCatalogService.onSkillsChanged(resolve);
    });
    codexCatalogService.onSkillsChanged((cwd) => {
      restartedCatalogService.refreshKnownContexts("codex", cwd);
    });
    const reconciled = new Promise<import("@mcode/contracts/providers/capability-catalog").ProviderCatalogChange>((resolve) => {
      restartedCatalogService.onChanged((change) => {
        if (change.request.workspaceId === "workspace-1") resolve(change);
      });
    });
    client.emit("notification", { method: "skills/changed", params: { cwd: "C:/repo" } });
    await expect(refreshed).resolves.toBe("C:/repo");
    expect(client.listSkills).toHaveBeenCalledWith(["C:/repo"], true);
    await expect(reconciled).resolves.toMatchObject({
      additions: expect.arrayContaining([
        expect.objectContaining({ kind: "skill", name: "ship" }),
        expect.objectContaining({ kind: "plugin", name: "browser" }),
      ]),
      removals: expect.arrayContaining([
        expect.objectContaining({ nativeId: "C:/repo/.codex/skills/review/SKILL.md" }),
        expect.objectContaining({ nativeId: "review@personal", kind: "plugin" }),
      ]),
    });
    expect(create).toHaveBeenCalledTimes(1);

    refresh.mockRejectedValueOnce(new Error("provider unavailable"));
    const failedRefresh = new Promise<import("@mcode/contracts/providers/capability-catalog").ProviderCatalogChange>((resolve) => {
      restartedCatalogService.onChanged((change) => {
        if (change.request.workspaceId === "workspace-1") resolve(change);
      });
    });
    const failureResponse = await routeMessage(JSON.stringify({
      id: "catalog-failure",
      method: "provider.catalog",
      params: { providerId: "codex", workspaceId: "workspace-1" },
    }), deps);
    expect(failureResponse.result).toMatchObject({
      freshness: { status: "stale" },
      entries: expect.arrayContaining([expect.objectContaining({ name: "ship" })]),
    });
    await expect(failedRefresh).resolves.toMatchObject({
      additions: [],
      updates: [],
      removals: [],
      diagnostics: [expect.objectContaining({ code: "source-unavailable" })],
      freshness: { status: "stale" },
    });
    await codexCatalogService.shutdown();
  });

  it("rejects unknown providers and oversized contexts before dispatch", async () => {
    const deps = { skillService: { list: vi.fn() } } as unknown as RouterDeps;
    const unknownProvider = await routeMessage(JSON.stringify({
      id: "catalog-unknown",
      method: "provider.catalog",
      params: { providerId: "unknown" },
    }), deps);
    const oversizedContext = await routeMessage(JSON.stringify({
      id: "catalog-oversized",
      method: "provider.catalog",
      params: { providerId: "codex", cwd: "x".repeat(4_097) },
    }), deps);

    expect(unknownProvider.error?.code).toBe("INVALID_PARAMS");
    expect(oversizedContext.error?.code).toBe("INVALID_PARAMS");
    expect(deps.skillService.list).not.toHaveBeenCalled();
  });

  it("rejects a thread owned by another workspace", async () => {
    const deps = {
      workspaceService: { findById: vi.fn().mockReturnValue({ id: "workspace-1", path: "C:/repo" }) },
      threadRepo: {
        findById: vi.fn().mockReturnValue({
          id: "thread-1",
          workspace_id: "workspace-2",
          mode: "direct",
          worktree_path: null,
        }),
      },
    } as unknown as RouterDeps;

    const response = await routeMessage(JSON.stringify({
      id: "catalog-owner",
      method: "provider.catalog",
      params: { providerId: "claude", workspaceId: "workspace-1", threadId: "thread-1" },
    }), deps);

    expect(response.error?.code).toBe("INTERNAL_ERROR");
    expect(response.error?.message).toContain("does not belong to workspace");
  });
});

describe("routeMessage agent commands", () => {
  const capture = {
    schemaVersion: 2,
    pageUrl: "http://localhost:5173/products/1",
    pageTitle: "Product",
    capturedAt: "2026-07-01T00:00:00.000Z",
    captureKind: "element",
    selectorHint: "button.buy",
    bounds: { x: 10, y: 20, width: 100, height: 40 },
    visibleTextExcerpt: "Buy now",
    layoutViewport: { width: 1200, height: 800 },
  };
  const previewAnnotations = {
    schemaVersion: 1,
    annotations: [
      {
        id: "00000000-0000-4000-8000-000000000001",
        displayNumber: 1,
        pageIdentity: "http://localhost:5173/products/1",
        pageContext: capture,
        targetContext: {
          label: "button.buy",
          selectorHint: "button.buy",
          bounds: { x: 10, y: 20, width: 100, height: 40 },
        },
        note: "Make the button clearer.",
        snapshot: {
          id: "snap-1",
          name: "preview.png",
          mimeType: "image/png",
          sizeBytes: 123,
          sourcePath: "C:/tmp/preview.png",
          capture,
        },
      },
      {
        kind: "diff",
        id: "00000000-0000-4000-8000-000000000002",
        displayNumber: 2,
        filePath: "src/main.ts",
        side: "right",
        line: 5,
        lineContent: "return true;",
        note: "@main.ts " + "x".repeat(4991),
        mentions: [{ id: "file-1", label: "main.ts", range: { start: 0, end: 8 }, kind: "file", path: "src/main.ts" }],
      },
    ],
  };

  const legacyNote = previewAnnotations.annotations[0]!;
  const { snapshot, ...browserNote } = legacyNote;
  const v2Annotations = {
    schemaVersion: 2,
    pages: [{ pageIdentity: capture.pageUrl, url: capture.pageUrl, title: "Product", faviconUrl: null,
      snapshot: { ...snapshot, scroll: { x: 0, y: 0 } } }],
    annotations: [browserNote, previewAnnotations.annotations[1]],
  };
  const { sourcePath: _sourcePath, name: _name, ...promptSnapshot } = v2Annotations.pages[0]!.snapshot;
  const promptAnnotations = { ...v2Annotations, pages: [{ ...v2Annotations.pages[0], snapshot: promptSnapshot }] };

  it.each([previewAnnotations, v2Annotations])("augments existing-thread commands with v2 JSON while accepting either input version", async (inputBundle) => {
    const sendMessage = vi.fn().mockResolvedValue(undefined);
    const deps = { agentService: { sendMessage } } as unknown as RouterDeps;

    const response = await routeMessage(
      JSON.stringify({
        id: "req-send",
        method: "agent.send",
        params: {
          threadId: "thread-1",
          content: "Inspect this change",
          displayContent: "Inspect the highlighted button",
          model: "gpt-5",
          provider: "codex",
          interactionMode: "build",
          permissionMode: "full",
          thinking: false,
          previewAnnotations: inputBundle,
        },
      }),
      deps,
    );

    expect(response.error).toBeUndefined();
    expect(sendMessage).toHaveBeenCalledWith({
      threadId: "thread-1",
      content: expect.stringMatching(/^Inspect this change\n\n<!-- mcode-preview-annotations:v2\n/),
      displayContent: "Inspect the highlighted button",
      model: "gpt-5",
      provider: "codex",
      interactionMode: "build",
      permissionMode: "full",
      thinking: false,
      previewAnnotations: v2Annotations,
      onAdmissionComplete: expect.any(Function),
    });
    const promptLines = sendMessage.mock.calls[0]?.[0].content.split("\n");
    expect(JSON.parse(promptLines[3])).toEqual(promptAnnotations);
    expect(promptLines[4]).toBe("mcode-preview-annotations:end -->");
    const stagingId = "00000000-0000-4000-8000-000000000003";
    sendMessage.mockRejectedValueOnce(new DraftImageMissingError(stagingId));
    const failure = await routeMessage(JSON.stringify({
      id: "missing-image", method: "agent.send",
      params: { threadId: "thread-1", content: "", stagedDraftImageIds: [stagingId] },
    }), deps);
    expect(failure).toMatchObject({
      id: "missing-image",
      error: { code: "draft_image_missing", data: { stagingId } },
    });
  });

  it.each([previewAnnotations, v2Annotations])("augments new-thread commands with v2 JSON while accepting either input version", async (inputBundle) => {
    const createAndSend = vi.fn().mockResolvedValue({
      id: "thread-2",
      mode: "direct",
      worktree_path: null,
    });
    const deps = { agentService: { createAndSend } } as unknown as RouterDeps;

    const response = await routeMessage(
      JSON.stringify({
        id: "req-create-send",
        method: "agent.createAndSend",
        params: {
          workspaceId: "workspace-1",
          content: "Start here",
          model: "gpt-5",
          provider: "codex",
          mode: "direct",
          previewAnnotations: inputBundle,
        },
      }),
      deps,
    );

    expect(response.error).toBeUndefined();
    expect(createAndSend).toHaveBeenCalledWith({
      workspaceId: "workspace-1",
      content: expect.stringMatching(/^Start here\n\n<!-- mcode-preview-annotations:v2\n/),
      displayContent: "Start here",
      model: "gpt-5",
      provider: "codex",
      mode: "direct",
      previewAnnotations: v2Annotations,
    });
    const promptLines = createAndSend.mock.calls[0]?.[0].content.split("\n");
    expect(JSON.parse(promptLines[3])).toEqual(promptAnnotations);
    expect(promptLines[4]).toBe("mcode-preview-annotations:end -->");
  });
});

describe("routeMessage git.getRemoteUrl", () => {
  it("resolves the git path from a workspace thread before calling GitRepositoryService", async () => {
    const getRemoteUrl = vi.fn().mockResolvedValue({
      webUrl: "https://github.com/Mzeey-Empire/mcode",
      label: "Mzeey-Empire/mcode",
    });
    // The resolver requires the checkout to exist on disk.
    const worktreePath = process.cwd();
    const resolveWorkingDir = vi.fn().mockReturnValue(worktreePath);
    const deps = {
      workspaceService: {
        findById: vi.fn().mockReturnValue({ id: "ws-1", path: "C:/repo" }),
      },
      threadRepo: {
        findById: vi.fn().mockReturnValue({
          id: "thread-1",
          workspace_id: "ws-1",
          mode: "worktree",
          worktree_path: worktreePath,
        }),
      },
      gitRepository: { getRemoteUrl },
      gitWorktrees: { resolveWorkingDir },
    } as unknown as RouterDeps;

    const response = await routeMessage(
      JSON.stringify({
        id: "req-remote",
        method: "git.getRemoteUrl",
        params: { workspaceId: "ws-1", threadId: "thread-1" },
      }),
      deps,
    );

    expect(response.result).toEqual({
      webUrl: "https://github.com/Mzeey-Empire/mcode",
      label: "Mzeey-Empire/mcode",
    });
    expect(resolveWorkingDir).toHaveBeenCalledWith(
      "C:/repo",
      "worktree",
      worktreePath,
    );
    expect(getRemoteUrl).toHaveBeenCalledWith(worktreePath);
  });

  it("rejects a thread from another workspace before running git", async () => {
    const getRemoteUrl = vi.fn();
    const deps = {
      workspaceService: {
        findById: vi.fn().mockReturnValue({ id: "ws-1", path: "C:/repo" }),
      },
      threadRepo: {
        findById: vi.fn().mockReturnValue({
          id: "thread-1",
          workspace_id: "ws-2",
          mode: "worktree",
          worktree_path: "C:/repo-worktree",
        }),
      },
      gitRepository: { getRemoteUrl },
      gitWorktrees: { resolveWorkingDir: vi.fn() },
    } as unknown as RouterDeps;

    const response = await routeMessage(
      JSON.stringify({
        id: "req-remote",
        method: "git.getRemoteUrl",
        params: { workspaceId: "ws-1", threadId: "thread-1" },
      }),
      deps,
    );

    expect(response.error?.message).toContain(
      "Thread thread-1 does not belong to workspace ws-1",
    );
    expect(getRemoteUrl).not.toHaveBeenCalled();
  });
});

describe("routeMessage recap.generate", () => {
  it("delegates valid caller-supplied recap material without resolving thread state", async () => {
    const generate = vi.fn().mockResolvedValue({ text: "Implementing recap.generate." });
    const deps = {
      recapService: { generate },
      threadRepo: { findById: vi.fn() },
      workspaceRepo: { findById: vi.fn() },
      messageRepo: { listByThread: vi.fn() },
    } as unknown as RouterDeps;

    const response = await routeMessage(
      JSON.stringify({
        id: "req-recap",
        method: "recap.generate",
        params: {
          threadId: "thread-1",
          messages: [
            { role: "user", content: "Build recap.generate." },
            { role: "assistant", content: "Adding the RPC and tests." },
          ],
          previousRecap: null,
        },
      }),
      deps,
    );

    expect(response.result).toEqual({ text: "Implementing recap.generate." });
    expect(generate).toHaveBeenCalledWith({
      threadId: "thread-1",
      messages: [
        { role: "user", content: "Build recap.generate." },
        { role: "assistant", content: "Adding the RPC and tests." },
      ],
      previousRecap: null,
    });
    expect(deps.threadRepo.findById).not.toHaveBeenCalled();
    expect(deps.workspaceRepo.findById).not.toHaveBeenCalled();
    expect(deps.messageRepo.listByThread).not.toHaveBeenCalled();
  });

  it("rejects invalid message roles before dispatch", async () => {
    const generate = vi.fn();
    const deps = {
      recapService: { generate },
    } as unknown as RouterDeps;

    const response = await routeMessage(
      JSON.stringify({
        id: "req-recap-role",
        method: "recap.generate",
        params: {
          threadId: "thread-1",
          messages: [{ role: "system", content: "hidden context" }],
          previousRecap: null,
        },
      }),
      deps,
    );

    expect(response.error?.code).toBe("INVALID_PARAMS");
    expect(generate).not.toHaveBeenCalled();
  });

  it("rejects oversized recap payloads before prompt assembly", async () => {
    const generate = vi.fn();
    const deps = {
      recapService: { generate },
    } as unknown as RouterDeps;

    const tooManyMessages = Array.from(
      { length: RECAP_MAX_MESSAGES + 1 },
      () => ({ role: "user", content: "hello" }),
    );

    for (const params of [
      {
        threadId: "thread-1",
        messages: [{ role: "user", content: "x".repeat(RECAP_MAX_MESSAGE_CONTENT_CHARS + 1) }],
        previousRecap: null,
      },
      {
        threadId: "thread-1",
        messages: tooManyMessages,
        previousRecap: null,
      },
      {
        threadId: "thread-1",
        messages: [{ role: "user", content: "hello" }],
        previousRecap: "x".repeat(RECAP_MAX_PREVIOUS_RECAP_CHARS + 1),
      },
    ]) {
      const response = await routeMessage(
        JSON.stringify({
          id: "req-recap-oversized",
          method: "recap.generate",
          params,
        }),
        deps,
      );

      expect(response.error?.code).toBe("INVALID_PARAMS");
    }
    expect(generate).not.toHaveBeenCalled();
  });

  it("rejects omitted previousRecap before dispatch", async () => {
    const generate = vi.fn();
    const deps = {
      recapService: { generate },
    } as unknown as RouterDeps;

    const response = await routeMessage(
      JSON.stringify({
        id: "req-recap-previous-missing",
        method: "recap.generate",
        params: {
          threadId: "thread-1",
          messages: [{ role: "user", content: "Build recap.generate." }],
        },
      }),
      deps,
    );

    expect(response.error?.code).toBe("INVALID_PARAMS");
    expect(generate).not.toHaveBeenCalled();
  });
});

describe("routeMessage git.createBranch", () => {
  afterEach(() => {
    _resetForTest();
  });

  it("delegates branch creation, then broadcasts the persisted checkout state", async () => {
    const received: Array<{ buf: Buffer; binary: boolean }> = [];
    addClient(fakeOpenSocket(received));
    const createBranchForThread = vi.fn().mockResolvedValue("feat/from-thread");
    const findById = vi.fn().mockReturnValue({
      id: "thread-1",
      workspace_id: "ws-1",
      branch: "feat/from-thread",
      checkout_state: "named",
      base_branch: null,
      head_sha: null,
      pull_requests: [],
    });
    const deps = {
      threadService: {
        findById,
      },
      handoffCheckoutService: {
        createBranchForThread,
      },
    } as unknown as RouterDeps;

    const response = await routeMessage(
      JSON.stringify({
        id: "req-create",
        method: "git.createBranch",
        params: { workspaceId: "ws-1", threadId: "thread-1", name: "feat/from-thread" },
      }),
      deps,
    );

    expect(response.result).toEqual({ branch: "feat/from-thread" });
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(createBranchForThread).toHaveBeenCalledWith(
      "ws-1",
      "thread-1",
      "feat/from-thread",
    );
    expect(findById).toHaveBeenCalledWith("thread-1");
    expect(JSON.parse(received[0].buf.toString("utf-8"))).toMatchObject({
      channel: "thread.checkoutChanged",
      data: {
        threadId: "thread-1",
        workspaceId: "ws-1",
        branch: "feat/from-thread",
        checkoutState: "named",
        baseBranch: null,
        headSha: null,
      },
    });
  });

  it("returns an error when the new branch cannot be attached to the thread", async () => {
    const createBranchForThread = vi
      .fn()
      .mockRejectedValue(new Error("Failed to update checkout state for thread thread-1"));
    const deps = {
      handoffCheckoutService: {
        createBranchForThread,
      },
    } as unknown as RouterDeps;

    const response = await routeMessage(
      JSON.stringify({
        id: "req-create",
        method: "git.createBranch",
        params: { workspaceId: "ws-1", threadId: "thread-1", name: "feat/from-thread" },
      }),
      deps,
    );

    expect(response.error?.message).toContain(
      "Failed to update checkout state for thread thread-1",
    );
    expect(createBranchForThread).toHaveBeenCalledWith(
      "ws-1",
      "thread-1",
      "feat/from-thread",
    );
  });

  it("surfaces service rejection before returning a branch", async () => {
    const createBranchForThread = vi
      .fn()
      .mockRejectedValue(new Error("Thread thread-1 does not belong to workspace ws-1"));
    const deps = {
      handoffCheckoutService: {
        createBranchForThread,
      },
    } as unknown as RouterDeps;

    const response = await routeMessage(
      JSON.stringify({
        id: "req-create",
        method: "git.createBranch",
        params: { workspaceId: "ws-1", threadId: "thread-1", name: "feat/from-thread" },
      }),
      deps,
    );

    expect(response.error?.message).toContain(
      "Thread thread-1 does not belong to workspace ws-1",
    );
    expect(createBranchForThread).toHaveBeenCalledWith(
      "ws-1",
      "thread-1",
      "feat/from-thread",
    );
  });

  it("rejects invalid branch names before dispatch", async () => {
    const createBranchForThread = vi.fn();
    const deps = {
      handoffCheckoutService: {
        createBranchForThread,
      },
    } as unknown as RouterDeps;

    const response = await routeMessage(
      JSON.stringify({
        id: "req-create",
        method: "git.createBranch",
        params: { workspaceId: "ws-1", name: "bad;name" },
      }),
      deps,
    );

    expect(response.error?.code).toBe("INVALID_PARAMS");
    expect(createBranchForThread).not.toHaveBeenCalled();
  });
});

describe("routeMessage thread.create", () => {
  it("creates new worktree threads as branchless", async () => {
    const create = vi.fn().mockReturnValue(createMockThread({
      id: "thread-1",
      workspace_id: "ws-1",
      title: "New thread",
      status: "active",
      mode: "worktree",
      worktree_path: "C:/repo-worktree",
      branch: "main",
      checkout_state: "branchless",
      base_branch: "main",
      worktree_managed: true,
      pull_requests: [],
      model: null,
      provider: "claude",
      created_at: "2026-06-23T00:00:00.000Z",
      updated_at: "2026-06-23T00:00:00.000Z",
      thinking: null,
    }));
    const deps = {
      threadService: { create },
    } as unknown as RouterDeps;

    const response = await routeMessage(
      JSON.stringify({
        id: "req-thread-create",
        method: "thread.create",
        params: {
          workspaceId: "ws-1",
          title: "New thread",
          mode: "worktree",
          branch: "main",
        },
      }),
      deps,
    );

    expect(response.result).toMatchObject({
      id: "thread-1",
      checkout_state: "branchless",
      base_branch: "main",
    });
    expect(create).toHaveBeenCalledWith(
      "ws-1",
      "New thread",
      "worktree",
      "main",
      { branchless: true },
    );
  });
});

describe("routeMessage workspace.create", () => {
  it("initializes the workspace environment before starting its branch watcher", async () => {
    const workspace = createMockWorkspace({
      id: "ws-1",
      name: "Project",
      path: "C:/repo",
      is_git_repo: true,
      created_at: "2026-08-30T00:00:00.000Z",
      updated_at: "2026-08-30T00:00:00.000Z",
    });
    const environmentReadStarted = deferred<void>();
    const environmentRead = deferred<void>();
    const read = vi.fn(() => {
      environmentReadStarted.resolve();
      return environmentRead.promise;
    });
    const watchWorkspace = vi.fn();
    const create = vi.fn().mockResolvedValue({ ok: true, workspace, reused: false });
    const deps = {
      workspaceService: { create },
      workspaceEnvironmentService: { read },
      gitWatcherService: { watchWorkspace },
    } as unknown as RouterDeps;

    const responsePromise = routeMessage(JSON.stringify({
      id: "workspace-create",
      method: "workspace.create",
      params: { name: workspace.name, path: workspace.path },
    }), deps);

    await environmentReadStarted.promise;
    expect(watchWorkspace).not.toHaveBeenCalled();

    environmentRead.resolve();

    await expect(responsePromise).resolves.toEqual({
      id: "workspace-create",
      result: { ok: true, workspace, reused: false },
    });
    expect(read).toHaveBeenCalledWith(workspace.id);
    expect(watchWorkspace).toHaveBeenCalledWith(workspace.id, workspace.path);

    const failure = { ok: false, error: { code: "path_not_found", message: "This folder doesn't exist." } };
    create.mockResolvedValue(failure);
    await expect(routeMessage(JSON.stringify({
      id: "workspace-rejected",
      method: "workspace.create",
      params: { path: " C:/missing " },
    }), deps)).resolves.toEqual({ id: "workspace-rejected", result: failure });
    expect(create).toHaveBeenLastCalledWith(undefined, "C:/missing");
    expect(read).toHaveBeenCalledTimes(1);
    expect(watchWorkspace).toHaveBeenCalledTimes(1);
  });
});

describe("routeMessage workspace.delete watcher teardown", () => {
  it("keeps thread worktree watchers when any workspace thread teardown fails", async () => {
    const unwatchThreadWorktree = vi.fn();
    const deleteWorkspace = vi.fn();
    const projectActions = createProjectActionServiceMock();
    const deps = {
      threadRepo: {
        listAllByWorkspace: vi.fn().mockReturnValue([
          { id: "thread-1", worktree_path: null },
          { id: "thread-2", worktree_path: null },
        ]),
      },
      githubService: {
        cancelForRepoPath: vi.fn().mockResolvedValue(undefined),
      },
      ciWatcherService: {
        teardownThread: vi.fn().mockResolvedValue(undefined),
      },
      threadDeletionTeardownService: {
        beginDeletion: () => ({ ready: Promise.resolve(), release: () => {} }),
        teardownThread: vi
          .fn()
          .mockResolvedValueOnce(undefined)
          .mockRejectedValueOnce(new Error("teardown failed")),
      },
      gitWatcherService: {
        unwatchThreadWorktree,
      },
      workspaceService: {
        delete: deleteWorkspace,
      },
      workspaceMoveService: { withDeletion: async (_id: string, remove: () => Promise<boolean>) => remove() },
      workspaceEnvironmentService: {
        cancelSetupForWorkspace: vi.fn().mockResolvedValue(undefined),
        beginWorkspaceDeletion: vi.fn(() => () => undefined),
      },
      projectActionService: projectActions.service,
    } as unknown as RouterDeps;

    const response = await routeMessage(
      JSON.stringify({
        id: "req-workspace-delete",
        method: "workspace.delete",
        params: { id: "ws-1" },
      }),
      deps,
    );

    expect(response.error?.message).toContain("Workspace teardown failed for ws-1");
    expect(unwatchThreadWorktree).not.toHaveBeenCalled();
    expect(deleteWorkspace).not.toHaveBeenCalled();
  });

  it("lets each thread teardown unwatch its own worktree once", async () => {
    const unwatchThreadWorktree = vi.fn();
    const teardownThread = vi.fn(async (threadId: string) => {
      unwatchThreadWorktree(threadId);
    });
    const cancelSetupForWorkspace = vi.fn().mockResolvedValue(undefined);
    const projectActions = createProjectActionServiceMock();
    const deps = {
      threadRepo: {
        listAllByWorkspace: vi.fn().mockReturnValue([
          { id: "thread-1", worktree_path: null },
          { id: "thread-2", worktree_path: null },
        ]),
      },
      githubService: {
        cancelForRepoPath: vi.fn().mockResolvedValue(undefined),
      },
      ciWatcherService: {
        teardownThread: vi.fn().mockResolvedValue(undefined),
      },
      threadDeletionTeardownService: {
        beginDeletion: () => ({ ready: Promise.resolve(), release: () => {} }),
        teardownThread,
      },
      gitWatcherService: {
        unwatchThreadWorktree,
        unwatchWorkspace: vi.fn(),
      },
      workspaceService: {
        delete: vi.fn().mockReturnValue(true),
      },
      workspaceMoveService: { withDeletion: async (_id: string, remove: () => Promise<boolean>) => remove() },
      workspaceEnvironmentService: {
        cancelSetupForWorkspace,
        beginWorkspaceDeletion: vi.fn(() => () => undefined),
        removeWorkspaceApprovals: vi.fn(),
      },
      projectActionService: projectActions.service,
    } as unknown as RouterDeps;

    const response = await routeMessage(
      JSON.stringify({
        id: "req-workspace-delete",
        method: "workspace.delete",
        params: { id: "ws-1" },
      }),
      deps,
    );

    expect(response.result).toBe(true);
    expect(unwatchThreadWorktree).toHaveBeenCalledTimes(2);
    expect(unwatchThreadWorktree).toHaveBeenNthCalledWith(1, "thread-1");
    expect(unwatchThreadWorktree).toHaveBeenNthCalledWith(2, "thread-2");
    expect(cancelSetupForWorkspace.mock.invocationCallOrder[0]).toBeLessThan(
      teardownThread.mock.invocationCallOrder[0],
    );
    expect(projectActions.beginWorkspaceTeardown).toHaveBeenCalledWith("ws-1");
  });
});

describe("routeMessage thread completion lifecycle", () => {
  afterEach(() => {
    _resetForTest();
  });

  it("broadcasts persisted completion to every client", async () => {
    const firstClient: Array<{ buf: Buffer; binary: boolean }> = [];
    const secondClient: Array<{ buf: Buffer; binary: boolean }> = [];
    const fixture = routerStorageFixture();
    const db = fixture.reader;
    const workspaceRepo = new WorkspaceRepo(db, fixture.writer);
    const threadRepo = new ThreadRepo(db, fixture.writer);
    const workspace = await workspaceRepo.create("Project", "C:/repo", true);
    const thread = await threadRepo.create(
      workspace.id,
      "Complete me",
      "direct",
      "main",
    );
    addClient(fakeOpenSocket(firstClient));
    addClient(fakeOpenSocket(secondClient));
    const complete = async () => ({ ok: true, thread: await threadRepo.complete(
      thread.id,
      "2026-08-12T08:00:00.000Z",
      "2026-08-15T08:00:00.000Z",
    ) });
    const deps = {
      threadCompletionService: { complete },
      threadRepo,
    } as unknown as RouterDeps;

    const response = await routeMessage(JSON.stringify({
      id: "req-complete",
      method: "thread.complete",
      params: { threadId: thread.id },
    }), deps);

    const completed = threadRepo.findById(thread.id);
    expect(response.result).toEqual({ ok: true, thread: completed });
    await vi.waitFor(() => {
      expect(firstClient).toHaveLength(1);
      expect(secondClient).toHaveLength(1);
    });
    for (const received of [firstClient, secondClient]) {
      expect(JSON.parse(received[0].buf.toString("utf-8"))).toMatchObject({
        channel: "thread.lifecycleChanged",
        data: { thread: completed },
      });
    }
  });
});

describe("routeMessage thread.delete teardown", () => {
  function createThreadDeleteDeps(options: {
    deleteThread?: () => Promise<boolean>;
  } = {}) {
    const deleteThread = vi
      .fn()
      .mockImplementation(options.deleteThread ?? (() => Promise.resolve(true)));
    const deps = {
      threadService: {
        delete: deleteThread,
      },
    } as unknown as RouterDeps;
    return {
      deps,
      deleteThread,
    };
  }

  describe("request diagnostics", () => {
    let dir: string;

    afterEach(() => {
      diag.configure({ enabled: false });
      diag.flushSync();
      if (dir) NodeFS.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    });

    function fixture() {
      dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-request-diag-"));
      diag.configure({ dir, enabled: true });
      const sendMessage = vi.fn(async () => undefined);
      const { deps } = createThreadDeleteDeps();
      Object.assign(deps, { agentService: { sendMessage } });
      const context = { connection: { conn: "conn-1", client: "browser" } };
      const request = JSON.stringify({ id: "request-1", method: "agent.send", params: { threadId: "thread-1", content: "private prompt" } });
      const rows = () => {
        diag.flushSync();
        const file = NodePath.join(dir, "t", threadRecordingFileId("thread-1", diag.runId) + ".jsonl");
        return NodeFS.existsSync(file)
          ? NodeFS.readFileSync(file, "utf8").split("\n").flatMap((line) => parseDiagLine(line) ?? []).filter((row) => row.ch === "rpc.request")
          : [];
      };
      return { deps, sendMessage, context, request, rows };
    }

    it("records the arrival and connection of a successful user request", async () => {
      const f = fixture();
      const before = Date.now();
      expect(await routeMessage(f.request, f.deps, f.context)).toEqual({ id: "request-1", result: undefined });
      const rows = f.rows();
      expect(rows).toHaveLength(1);
      const row = rows[0];
      expect(row).toMatchObject({ th: "thread-1", k: "ev", d: {
        method: "agent.send", req: "request-1", conn: "conn-1", client: "browser", outcome: "ok",
      } });
      if (!row || row.k !== "ev" || typeof row.d !== "object" || row.d === null || !("receivedAt" in row.d) || typeof row.d.receivedAt !== "number") {
        throw new Error("Expected request arrival timestamp");
      }
      expect(row.d.receivedAt).toBeGreaterThanOrEqual(before);
      expect(row.d.receivedAt).toBeLessThanOrEqual(row.t);
      expect(row.d).not.toHaveProperty("content");
      expect(row.d).not.toHaveProperty("params");
    });

    it("records the mapped code when a user request fails", async () => {
      const f = fixture();
      f.sendMessage.mockRejectedValueOnce(new ProviderDisabledError("codex"));
      const response = await routeMessage(f.request, f.deps, f.context);
      expect(response.error?.code).toBe("PROVIDER_DISABLED");
      expect(f.rows()).toMatchObject([{ th: "thread-1", d: { outcome: "error", error: "PROVIDER_DISABLED" } }]);
      expect(f.rows()[0]?.d).not.toHaveProperty("message");
    });

    it("does not record an unrecorded method", async () => {
      const f = fixture();
      await routeMessage(JSON.stringify({ id: "version", method: "app.version", params: {} }), f.deps, f.context);
      diag.flushSync();
      const files = NodeFS.readdirSync(dir, { recursive: true }).filter((file) => typeof file === "string" && file.endsWith(".jsonl"));
      const rows = files.flatMap((file) => NodeFS.readFileSync(NodePath.join(dir, file), "utf8").split("\n").flatMap((line) => parseDiagLine(line) ?? []));
      expect(rows.filter((row) => row.ch === "rpc.request")).toEqual([]);
    });
  });

  it("returns a lifecycle deletion failure", async () => {
    const { deps, deleteThread } = createThreadDeleteDeps({
      deleteThread: () => Promise.reject(new Error("teardown failed")),
    });

    const response = await routeMessage(
      JSON.stringify({
        id: "req-thread-delete",
        method: "thread.delete",
        params: { threadId: "thread-1", cleanupWorktree: true },
      }),
      deps,
    );

    expect(response.error?.message).toContain("teardown failed");
    expect(deleteThread).toHaveBeenCalledExactlyOnceWith("thread-1", true);
  });

  it("returns false when lifecycle deletion declines", async () => {
    const { deps, deleteThread } = createThreadDeleteDeps({
      deleteThread: () => Promise.resolve(false),
    });

    const response = await routeMessage(
      JSON.stringify({
        id: "req-thread-delete",
        method: "thread.delete",
        params: { threadId: "thread-1", cleanupWorktree: true },
      }),
      deps,
    );

    expect(response.result).toBe(false);
    expect(deleteThread).toHaveBeenCalledExactlyOnceWith("thread-1", true);
  });

  it("delegates deletion once with the requested cleanup behavior", async () => {
    const { deps, deleteThread } = createThreadDeleteDeps();

    const response = await routeMessage(
      JSON.stringify({
        id: "req-thread-delete",
        method: "thread.delete",
        params: { threadId: "thread-1", cleanupWorktree: true },
      }),
      deps,
    );

    expect(response.result).toBe(true);
    expect(deleteThread).toHaveBeenCalledExactlyOnceWith("thread-1", true);
  });
});

describe("routeMessage command approval deletion barriers", () => {
  it("rejects action approval during a workspace deletion and falls back to not found after deletion", async () => {
    const root = await NodeFSPromises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "mcode-setup-workspace-delete-"));
    const thread = { id: "thread-1", workspace_id: "ws-1", mode: "direct", worktree_managed: true };
    let deleted = false;
    const environment = new WorkspaceEnvironmentService({
      mcodeDir: root,
      threads: { findById: (threadId) => !deleted && threadId === thread.id ? thread : null },
      platform: hostRuntime.platform === "win32" ? "windows" : hostRuntime.platform === "darwin" ? "macos" : "linux",
    });
    const teardownEntered = deferred<void>();
    const teardown = deferred<void>();
    const projectActions = createProjectActionServiceMock();
    const deps = {
      threadRepo: { listAllByWorkspace: vi.fn().mockReturnValue([{ ...thread, worktree_path: null }]) },
      githubService: { cancelForRepoPath: vi.fn().mockResolvedValue(undefined) },
      ciWatcherService: { teardownThread: vi.fn().mockResolvedValue(undefined) },
      threadDeletionTeardownService: {
        beginDeletion: () => ({ ready: Promise.resolve(), release: () => {} }),
        teardownThread: vi.fn(() => {
          teardownEntered.resolve();
          return teardown.promise;
        }),
      },
      gitWatcherService: { unwatchThreadWorktree: vi.fn(), unwatchWorkspace: vi.fn() },
      workspaceService: {
        delete: vi.fn(() => {
          deleted = true;
          return true;
        }),
      },
      workspaceMoveService: { withDeletion: async (_id: string, remove: () => Promise<boolean>) => remove() },
      workspaceEnvironmentService: environment,
      projectActionService: projectActions.service,
    } as unknown as RouterDeps;

    try {
      const deletion = routeMessage(JSON.stringify({
        id: "workspace-delete-barrier",
        method: "workspace.delete",
        params: { id: "ws-1" },
      }), deps);
      await teardownEntered.promise;

      await expect(environment.approveCommand({ threadId: thread.id, target: { kind: "action", actionId: "install" }, fingerprint: "a".repeat(64) })).rejects.toMatchObject({
        code: "WORKSPACE_ENVIRONMENT_SETUP_UNAVAILABLE",
      });

      teardown.resolve();
      await expect(deletion).resolves.toMatchObject({ result: true });
      await expect(environment.approveCommand({ threadId: thread.id, target: { kind: "action", actionId: "install" }, fingerprint: "a".repeat(64) })).rejects.toMatchObject({
        code: "WORKSPACE_ENVIRONMENT_NOT_FOUND",
      });
    } finally {
      await NodeFSPromises.rm(root, { recursive: true, force: true });
    }
  });
});

describe("routeMessage github.createPr", () => {
  const namedThread = {
    id: "thread-1",
    workspace_id: "ws-1",
    mode: "worktree",
    worktree_path: "C:/repo-worktree",
    branch: "feat/from-thread",
    checkout_state: "named",
  };

  function createGithubPrDeps(thread: typeof namedThread, currentBranch: string | null) {
    const push = vi.fn().mockResolvedValue(undefined);
    const getCurrentBranchAt = vi.fn().mockResolvedValue(currentBranch);
    const resolveWorkingDir = vi.fn().mockReturnValue("C:/repo-worktree");
    const createPr = vi.fn().mockResolvedValue({
      number: 42,
      url: "https://github.com/Mzeey-Empire/mcode/pull/42",
    });
    const deps = {
      workspaceService: {
        findById: vi.fn().mockReturnValue({
          id: "ws-1",
          path: "C:/repo",
          is_git_repo: true,
        }),
      },
      threadService: {
        findById: vi.fn().mockReturnValue(thread),
      },
      gitRepository: { getCurrentBranchAt, push },
      gitWorktrees: { resolveWorkingDir },
      pullRequestLinkFunnel: { link: vi.fn().mockResolvedValue(undefined) },
      githubService: {
        createPr,
      },
      ciWatcherService: {
        unwatch: vi.fn(),
        watch: vi.fn(),
        scheduleBumpAfterPush: vi.fn(),
      },
    } as unknown as RouterDeps;
    return { deps, push, createPr, getCurrentBranchAt, resolveWorkingDir };
  }

  const createPrRequest = {
    id: "req-pr",
    method: "github.createPr",
    params: {
      workspaceId: "ws-1",
      threadId: "thread-1",
      title: "Add branchless worktrees",
      body: "Body",
      baseBranch: "main",
      isDraft: false,
    },
  };

  it("rejects branchless worktree threads without pushing or creating a PR", async () => {
    const { deps, push, createPr } = createGithubPrDeps(
      {
        ...namedThread,
        branch: "main",
        checkout_state: "branchless",
      },
      "HEAD",
    );

    const response = await routeMessage(JSON.stringify(createPrRequest), deps);

    expect(response.error?.message).toContain(
      "must be a named worktree checkout before creating a PR",
    );
    expect(push).not.toHaveBeenCalled();
    expect(createPr).not.toHaveBeenCalled();
  });

  it("rejects mismatched current branch without pushing or creating a PR", async () => {
    const { deps, push, createPr } = createGithubPrDeps(namedThread, "feat/other");

    const response = await routeMessage(JSON.stringify(createPrRequest), deps);

    expect(response.error?.message).toContain(
      "checkout is on feat/other, expected feat/from-thread",
    );
    expect(push).not.toHaveBeenCalled();
    expect(createPr).not.toHaveBeenCalled();
  });

  it("pushes and creates a PR only when thread state and current branch match", async () => {
    const { deps, push, createPr, getCurrentBranchAt, resolveWorkingDir } = createGithubPrDeps(
      namedThread,
      "feat/from-thread",
    );

    const response = await routeMessage(JSON.stringify(createPrRequest), deps);

    expect(response.result).toEqual({
      number: 42,
      url: "https://github.com/Mzeey-Empire/mcode/pull/42",
    });
    expect(resolveWorkingDir).toHaveBeenCalledWith("C:/repo", "worktree", "C:/repo-worktree");
    expect(getCurrentBranchAt).toHaveBeenCalledWith("C:/repo-worktree");
    expect(push).toHaveBeenCalledWith("C:/repo-worktree", "feat/from-thread");
    expect(createPr).toHaveBeenCalledWith({
      cwd: "C:/repo-worktree",
      title: "Add branchless worktrees",
      body: "Body",
      baseBranch: "main",
      isDraft: false,
    });
    expect(deps.pullRequestLinkFunnel.link).toHaveBeenCalledWith("thread-1", {
      number: 42, state: "open", title: "Add branchless worktrees", url: "https://github.com/Mzeey-Empire/mcode/pull/42",
      headBranch: "feat/from-thread", baseBranch: "main",
    }, "created");
  });
});

describe("routeMessage github.checkStatus", () => {
  const passing = { aggregate: "passing", runs: [], fetchedAt: 1 } as const;
  const failing = { aggregate: "failing", runs: [], fetchedAt: 2 } as const;

  function link(number: number, overrides: Parameters<typeof createMockThreadPullRequest>[0] = {}) {
    return createMockThreadPullRequest({ number, state: "open", repository: "acme/app", linkVersion: `g${number}`, ...overrides });
  }

  function makeDeps(links: ReturnType<typeof link>[], cached: Record<number, typeof passing | typeof failing> = {}) {
    const getPullRequestWatchSnapshots = vi.fn().mockImplementation(async (targets: Array<{ threadId: string; prNumber: number }>) =>
      targets.map((target) => ({ ...target, state: "open", title: "T", url: `https://github.com/acme/app/pull/${target.prNumber}`, checks: failing })));
    const funnelRefresh = vi.fn().mockResolvedValue(true);
    const watcherRefresh = vi.fn();
    const getFreshCache = vi.fn().mockImplementation((_thread: string, number: number) => cached[number] ?? null);
    const deps = {
      threadRepo: { findById: vi.fn().mockReturnValue({ id: "t1", workspace_id: "ws-1", branch: "feat/anything", pull_requests: links }) },
      workspaceRepo: { findById: vi.fn().mockReturnValue({ id: "ws-1", path: "C:/repo" }) },
      ciWatcherService: { getFreshCache, refresh: watcherRefresh },
      githubService: { getPullRequestWatchSnapshots },
      pullRequestLinkFunnel: { refresh: funnelRefresh },
    } as unknown as RouterDeps;
    return { deps, getPullRequestWatchSnapshots, funnelRefresh, watcherRefresh, getFreshCache };
  }

  async function checkStatus(deps: RouterDeps, params: Record<string, unknown> = {}) {
    const response = await routeMessage(JSON.stringify({ id: "req-checks", method: "github.checkStatus", params: { threadId: "t1", ...params } }), deps);
    return response.result as { threadId: string; links: Array<{ prNumber: number; linkVersion: string | null; checks: unknown }> };
  }

  it("delivers every link's checks in one payload, each keyed by number with its generation", async () => {
    const { deps } = makeDeps([link(41), link(42), link(43)], { 41: passing, 42: failing, 43: passing });

    const result = await checkStatus(deps);

    expect(result.threadId).toBe("t1");
    expect(result.links).toEqual([
      { prNumber: 41, linkVersion: "g41", checks: passing },
      { prNumber: 42, linkVersion: "g42", checks: failing },
      { prNumber: 43, linkVersion: "g43", checks: passing },
    ]);
  });

  it("still delivers every link when the watcher's cache is unchanged, reading nothing from GitHub", async () => {
    const { deps, getPullRequestWatchSnapshots } = makeDeps([link(41), link(42)], { 41: passing, 42: failing });

    await checkStatus(deps);
    const reconnect = await checkStatus(deps);

    expect(reconnect.links.map((entry) => entry.prNumber)).toEqual([41, 42]);
    expect(getPullRequestWatchSnapshots).not.toHaveBeenCalled();
  });

  it("reads the links with no cache live in the link's stored repository and records the read on the watcher", async () => {
    const { deps, getPullRequestWatchSnapshots, funnelRefresh, watcherRefresh } = makeDeps([link(41), link(42)], { 41: passing });

    const result = await checkStatus(deps);

    expect(getPullRequestWatchSnapshots).toHaveBeenCalledWith([
      { threadId: "t1", prNumber: 42, repoPath: "C:/repo", repository: "acme/app" },
    ]);
    expect(funnelRefresh).toHaveBeenCalledWith("t1", expect.objectContaining({ number: 42 }), "g42");
    expect(watcherRefresh).toHaveBeenCalledWith("t1", 42, "g42", failing);
    expect(result.links).toEqual([
      { prNumber: 41, linkVersion: "g41", checks: passing },
      { prNumber: 42, linkVersion: "g42", checks: failing },
    ]);
  });

  it("reads live for every link when forced", async () => {
    const { deps, getPullRequestWatchSnapshots } = makeDeps([link(41), link(42)], { 41: passing, 42: passing });

    await checkStatus(deps, { force: true });

    expect(getPullRequestWatchSnapshots).toHaveBeenCalledWith([
      expect.objectContaining({ prNumber: 41 }),
      expect.objectContaining({ prNumber: 42 }),
    ]);
  });

  it("drops a live read whose link generation was replaced while it was in flight", async () => {
    const { deps, funnelRefresh, watcherRefresh } = makeDeps([link(41)]);
    funnelRefresh.mockResolvedValue(false);

    const result = await checkStatus(deps);

    expect(result.links).toEqual([]);
    expect(watcherRefresh).not.toHaveBeenCalled();
  });

  it("returns no checks for a merged or closed link", async () => {
    const { deps, getPullRequestWatchSnapshots } = makeDeps([
      link(42, { state: "merged" }),
      link(43, { state: "closed" }),
    ]);

    const result = await checkStatus(deps);

    expect(result.links).toEqual([]);
    expect(getPullRequestWatchSnapshots).not.toHaveBeenCalled();
  });

  it("returns no checks for a thread that no longer exists", async () => {
    const { deps } = makeDeps([link(41)]);
    (deps.threadRepo.findById as ReturnType<typeof vi.fn>).mockReturnValue(null);

    expect((await checkStatus(deps)).links).toEqual([]);
  });
});

describe("mapRouteError for refused turn admission", () => {
  const request = { id: "send-request", method: "agent.send", params: {} };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("types a refused admission and does not log it as a handler error", () => {
    const error = vi.spyOn(logger, "error").mockImplementation(() => logger);

    const response = mapRouteError(request, new TurnAdmissionError("stopped", "Cannot send message to terminal thread: thread-1"));

    expect(response.error).toEqual({
      code: "TURN_ADMISSION_REJECTED",
      data: { reason: "stopped" },
      message: "Cannot send message to terminal thread: thread-1",
    });
    expect(error).not.toHaveBeenCalled();
  });

  it("still logs an unknown failure as an internal error", () => {
    const error = vi.spyOn(logger, "error").mockImplementation(() => logger);

    const response = mapRouteError(request, new Error("Thread thread-1 already has an active agent session"));

    expect(response.error?.code).toBe("INTERNAL_ERROR");
    expect(error).toHaveBeenCalledWith("RPC handler error", expect.objectContaining({ method: "agent.send" }));
  });

  it("tells the client a thread is blocked by a failed save after the refusal crosses the execution worker", () => {
    const error = vi.spyOn(logger, "error").mockImplementation(() => logger);
    const refusal = new ThreadSaveBlockedError(new Error("Canonical writer write-failed: SemanticConflict"));

    const response = mapRouteError(request, restoreExecutionWriterFailure(executionWriterFailure(refusal)));

    expect(response.error).toMatchObject({ code: "THREAD_SAVE_BLOCKED",
      message: expect.stringMatching(/Try again in a moment.*Canonical writer write-failed: SemanticConflict/) });
    expect(error).not.toHaveBeenCalled();
  });

  it("keeps the retry hint when a blocked save's reason is longer than the worker's message limit", () => {
    const refusal = new ThreadSaveBlockedError(new Error(`Canonical writer write-failed: ${"x".repeat(8_000)}`));

    const response = mapRouteError(request, restoreExecutionWriterFailure(executionWriterFailure(refusal)));

    expect(response.error?.message).toMatch(/^This thread is ending a turn whose output could not be saved\. Try again in a moment\. .*Canonical writer write-failed: x+/);
  });

  it("logs a writer failure that crossed the execution worker with its original name and stack", () => {
    const error = vi.spyOn(logger, "error").mockImplementation(() => logger);
    const failure = new TypeError("boom");

    mapRouteError(request, restoreExecutionWriterFailure(executionWriterFailure(failure)));

    expect(error).toHaveBeenCalledWith("RPC handler error",
      expect.objectContaining({ error: "boom", name: "TypeError", stack: failure.stack }));
  });

  it("keeps a provider availability failure's own code and provider", () => {
    const response = mapRouteError(request, new ProviderDisabledError("codex"));

    expect(response.error).toMatchObject({ code: "PROVIDER_DISABLED", data: { providerId: "codex" } });
  });
});

describe("mapRouteError for git.push", () => {
  it("sends the push failure kind and detail with the short reason", () => {
    const request = { id: "push-request", method: "git.push", params: {} };
    const error = new GitPushError(
      "Branch is frozen",
      "hook-declined",
      "remote: Branch is frozen",
      new Error("git exited with code 1"),
    );

    expect(mapRouteError(request, error)).toEqual({
      id: "push-request",
      error: {
        code: "GIT_PUSH_FAILED",
        message: "Branch is frozen",
        data: { kind: "hook-declined", detail: "remote: Branch is frozen" },
      },
    });
  });
});
