import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { Effect, Result } from "effect";
import type { TurnRequest } from "@mcode/contracts/providers/interfaces";
import { ProviderRuntimeEventSchema, type ProviderRuntimeEvent } from "@mcode/contracts/events/provider-runtime-event";
import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import { CodexProvider as PackageCodexProvider } from "../../private/codex/codex-provider.js";
import type { CodexProviderPorts } from "../../factory-types.js";
import type {
  ProviderBrowserLeaseGrant,
  ProviderBrowserLeaseHandle,
  ProviderBrowserLeaseRequest,
  ProviderEventSinkPort,
  ProviderHostPorts,
  ProviderProcessRunner,
  ProviderMcodeAttachment,
  ProviderMcodeAttachRequest,
} from "../../host-ports.js";

interface TestBrowserScope extends ProviderBrowserLeaseRequest {}

interface TestPendingLease {
  scope: TestBrowserScope;
}

/** Small in-memory credential registry used by provider tests without server DI. */
export class TestCredentialRegistry {
  private readonly credentialIds = new Set<string>();

  /** Returns the number of credentials retained by the fixture. */
  size(): number {
    return this.credentialIds.size;
  }

  /** Returns a truthy result for a currently retained credential. */
  touch(credentialId: string): object | null {
    return this.credentialIds.has(credentialId) ? {} : null;
  }

  add(credentialId: string): void {
    this.credentialIds.add(credentialId);
  }

  remove(credentialId: string): void {
    this.credentialIds.delete(credentialId);
  }

  /** Clears all credentials when the owning lease shuts down. */
  clear(): void {
    this.credentialIds.clear();
  }
}

/** Returns a process-environment authority for provider unit tests. */
export function stubEnvService(): { getEnv(): Record<string, string> } {
  return {
    getEnv: () => Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
    ),
  };
}

/** Provider-neutral browser lease test double for Codex lifecycle coverage. */
export class BrowserAutomationSessionLease {
  readonly credentials = new TestCredentialRegistry();
  private readonly pending = new Map<string, TestPendingLease>();
  private readonly active = new Map<string, { credentialId: string; scope: TestBrowserScope }>();
  private configured = false;

  /** Marks the lease usable, as server composition does once it knows the worktree identity. */
  configure(_configuration: { worktreeIdentity: string }): void {
    this.configured = true;
  }

  /** Reports whether credentials can be issued. */
  isConfigured(): boolean {
    return this.configured;
  }

  /** Stages one browser scope. */
  stage(scope: TestBrowserScope): ProviderBrowserLeaseHandle {
    const leaseId = NodeCrypto.randomUUID();
    this.pending.set(leaseId, { scope });
    return { leaseId, expiresAt: Date.now() + 30_000 };
  }

  /** Issues a credential for either a staged handle or a complete scope. */
  issue(
    stageOrScope: ProviderBrowserLeaseHandle | TestBrowserScope,
  ): ProviderBrowserLeaseGrant | null {
    const stage = "leaseId" in stageOrScope ? stageOrScope : this.stage(stageOrScope);
    const pending = this.pending.get(stage.leaseId);
    this.pending.delete(stage.leaseId);
    if (!pending || !this.configured) return null;
    const credentialId = NodeCrypto.randomUUID();
    this.credentials.add(credentialId);
    this.active.set(stage.leaseId, { credentialId, scope: pending.scope });
    return {
      leaseId: stage.leaseId,
      credentialId,
      expiresAt: stage.expiresAt,
      allowedOperations: pending.scope.permissionCapability === "observe"
        ? ["inspect"]
        : ["inspect", "click", "type", "evaluate"],
    };
  }

  /** Releases one active or pending lease. */
  release(leaseId: string): { leaseId: string; released: boolean; credentialId?: string } {
    this.pending.delete(leaseId);
    const active = this.active.get(leaseId);
    if (!active) return { leaseId, released: false };
    this.active.delete(leaseId);
    this.credentials.remove(active.credentialId);
    return { leaseId, released: true, credentialId: active.credentialId };
  }

  /** Releases every lease belonging to one provider session. */
  releaseSession(providerId: string, sessionId: string): number {
    let released = 0;
    for (const [leaseId, active] of this.active) {
      if (active.scope.providerId === providerId && active.scope.mcodeSessionId === sessionId) {
        this.credentials.remove(active.credentialId);
        this.active.delete(leaseId);
        released += 1;
      }
    }
    for (const [leaseId, pending] of this.pending) {
      if (pending.scope.providerId === providerId && pending.scope.mcodeSessionId === sessionId) {
        this.pending.delete(leaseId);
        released += 1;
      }
    }
    return released;
  }

  /** Revokes credentials by opaque id; lifecycle tests only require a boolean. */
  revokeCredential(credentialId: string): boolean {
    for (const [leaseId, active] of this.active) {
      if (active.credentialId !== credentialId) continue;
      this.active.delete(leaseId);
      this.credentials.remove(active.credentialId);
      return true;
    }
    return true;
  }

  /** Returns bounded lease counts. */
  status(): { active: number; pending: number } {
    return { active: this.active.size, pending: this.pending.size };
  }

  /** Releases all credentials and pending scopes. */
  shutdown(): void {
    this.active.clear();
    this.pending.clear();
    this.credentials.clear();
  }
}

/** Builds the attachment the server hands a Codex session; tests override the toolkits they exercise. */
export function mcodeAttachment(
  toolkits: ProviderMcodeAttachment["toolkits"] = { browser: true, threadControl: true, visuals: true },
): ProviderMcodeAttachment {
  return { serverName: "mcode", url: "http://127.0.0.1:19400/mcp/mcode", token: "session-token-fixture", toolkits };
}

/** Builds the package-private Codex Provider with local test authorities. */
class NativeTestCodexProvider extends PackageCodexProvider {
  private readonly canonicalRequests = new Map<string, TurnRequest<"codex">>();

  override sendTurn(request: TurnRequest<"codex">) {
    return Effect.suspend(() => {
      this.canonicalRequests.set(request.turnExecutionId, request);
      return super.sendTurn(request);
    });
  }

  async flushCanonicalEvents(): Promise<void> {
    const runtime = (this as unknown as { runtime: { states(): Array<{
      server: { waitForNotifications(): Promise<void> };
    }> } }).runtime;
    for (const { server } of runtime.states()) await server.waitForNotifications();
    for (const request of this.canonicalRequests.values()) {
      const result = await runBoundary(Effect.result(this.waitForCanonicalTurnEvents({
        threadId: request.threadId, turnId: request.turnId,
        executionId: request.turnExecutionId, deliveryAttempt: request.deliveryAttempt ?? 1,
      })));
      if (Result.isFailure(result)) throw result.failure.cause;
    }
  }

  private readonly canonicalObservers: Set<(event: ProviderRuntimeEvent) => void>;

  observeCanonicalEvents(observer: (event: ProviderRuntimeEvent) => void): this {
    this.canonicalObservers.add(observer);
    return this;
  }

  readonly settingsService!: { get(): unknown | Promise<unknown> };

  constructor(
    settings: { get(): unknown | Promise<unknown> },
    environment: { getEnv(): Record<string, string> },
    attachments: CodexProviderPorts["attachments"],
    catalog: CodexProviderPorts["catalog"],
    browser = new BrowserAutomationSessionLease(),
    mcode?: {
      attach?: (request: ProviderMcodeAttachRequest) => Promise<ProviderMcodeAttachment | null>;
      close?: (sessionId: string) => Promise<void>;
    },
    eventSink?: ProviderEventSinkPort,
    settleBackgroundTool: ProviderHostPorts["turns"]["settleBackgroundTool"] = async () => {},
    effect: ProviderHostPorts["effect"] = { runner: { run: runBoundary, start: startBoundary } },
    runProcess: ProviderProcessRunner = async () => { throw new Error("Unexpected process probe"); },
  ) {
    const observers = new Set<(event: ProviderRuntimeEvent) => void>();
    const delegatedSettingsService = { get: () => settings.get() };
    const host: ProviderHostPorts = {
      occupancy: { read: () => ({ held: false, lastActivityAt: null, lastUserTurnAt: null }), openSession: () => 1, closeSession: () => {}, nativeChanged: () => {} },
      runtime: { platform: "linux", architecture: "x64", nodeAbi: "127" },
      effect,
      environment: { snapshot: () => environment.getEnv() },
      processes: { spawnStdio: (request) => NodeChildProcess.spawn(request.command, [...request.args], { cwd: request.cwd, env: request.env, shell: request.shell, stdio: ["pipe", "pipe", "pipe"] }), open: () => { throw new Error("codex-provider-test-fixture.ts fixture does not support process sessions"); }, run: runProcess, attach: () => undefined, terminateTree: async () => undefined },
      browser: {
        stage: (request) => browser.stage(request),
        releaseSession: (providerId, sessionId) => browser.releaseSession(providerId, sessionId),
        isConfigured: () => browser.isConfigured(),
        issue: (stage) => browser.issue(stage),
        refresh: () => { throw new Error("Unexpected browser credential refresh in Codex fixture"); },
        release: (leaseId) => browser.release(leaseId),
        revokeCredential: (credentialId) => browser.revokeCredential(credentialId),
      },
      mcode: {
        attach: (request) => mcode?.attach?.(request) ?? Promise.resolve(null),
        close: (sessionId) => mcode?.close?.(sessionId) ?? Promise.resolve(),
      },
      grants: { consume: () => false },
      turns: { open: async () => ({ kind: "declined", reason: "busy" }), settleBackgroundTool },
      events: {
        submit: async (batch) => {
          const receipt = eventSink ? await eventSink.submit(batch) : {
            commit: {
              outcome: "committed" as const, conversationRevision: 1, rosterRevision: 0,
              acceptedThrough: 1, durableThrough: 1, eventCount: batch.events.length,
            },
            delivery: { ingress: "queued" as const },
          };
          for (const draft of batch.events) {
            if (draft.payload.type !== "item.recorded" || draft.payload.item.payload.projection !== "providerRuntimeEvent") continue;
            const event = ProviderRuntimeEventSchema().parse(draft.payload.item.payload.runtimeEvent);
            for (const observer of observers) observer(event);
          }
          return receipt;
        },
      },
    };
    const codexPorts: CodexProviderPorts = {
      settings: {
        get: async () => {
          const value = await delegatedSettingsService.get() as {
            provider?: { cli?: { codex?: string }; codex?: { fastMode?: boolean } };
          };
          return {
            cliPath: value.provider?.cli?.codex || "codex",
            fastMode: value.provider?.codex?.fastMode === true,
          };
        },
      },
      attachments,
      catalog,
    };
    super(host, codexPorts, 10 * 60 * 1_000);
    this.canonicalObservers = observers;
    this.settingsService = delegatedSettingsService;
  }
}

type NativeCommands = "sendTurn" | "stopSession" | "discardSession" | "shutdown" | "respondToPlanQuestions" | "resolveApproval" | "steerTurn" | "setGoal" | "clearGoal" | "getGoal" | "getGoalLookup" | "interruptChildTurn" | "stopBackgroundTask" | "waitForCanonicalTurnEvents" | "fenceCanonicalTurnEvents" | "retireCanonicalTurnEvents" | "listModels" | "describeStatus" | "getUsage" | "warmUsageCache" | "shedMemoryPressure" | "supportsNativePlanQuestions" | "getApprovalReviewSupport";
/** Existing suites retain their Promise invocation seam and assertion bodies. */
export type CodexProvider = Omit<NativeTestCodexProvider, NativeCommands> & {
  [Command in NativeCommands]: (...args: Parameters<NativeTestCodexProvider[Command]>) => Promise<Effect.Success<ReturnType<NativeTestCodexProvider[Command]>>>;
};

/** Bind commands to the native instance so its internal calls keep yielding native programs. */
export const CodexProvider = new Proxy(NativeTestCodexProvider, {
  construct(target, args, newTarget) {
    const provider: NativeTestCodexProvider = Reflect.construct(target, args, newTarget);
    const run = <A>(program: Effect.Effect<A, { readonly cause: unknown }>) => runBoundary(Effect.result(program)).then((result) => {
      if (Result.isFailure(result)) throw result.failure.cause;
      return result.success;
    });
    const commands = {
      listModels: () => run(provider.listModels()),
      describeStatus: () => run(provider.describeStatus()),
      getUsage: () => run(provider.getUsage()),
      warmUsageCache: (...input: Parameters<NativeTestCodexProvider["warmUsageCache"]>) => run(provider.warmUsageCache(...input)),
      shedMemoryPressure: (...input: Parameters<NativeTestCodexProvider["shedMemoryPressure"]>) => run(provider.shedMemoryPressure(...input)),
      supportsNativePlanQuestions: () => run(provider.supportsNativePlanQuestions()),
      getApprovalReviewSupport: (...input: Parameters<NativeTestCodexProvider["getApprovalReviewSupport"]>) => run(provider.getApprovalReviewSupport(...input)),
      sendTurn: (...input: Parameters<NativeTestCodexProvider["sendTurn"]>) => run(provider.sendTurn(...input)),
      stopSession: (sessionId: string) => run(provider.stopSession(sessionId)),
      discardSession: (sessionId: string) => run(provider.discardSession(sessionId)),
      shutdown: () => run(provider.shutdown()),
      respondToPlanQuestions: (...input: Parameters<NativeTestCodexProvider["respondToPlanQuestions"]>) => run(provider.respondToPlanQuestions(...input)),
      resolveApproval: (...input: Parameters<NativeTestCodexProvider["resolveApproval"]>) => run(provider.resolveApproval(...input)),
      steerTurn: (...input: Parameters<NativeTestCodexProvider["steerTurn"]>) => run(provider.steerTurn(...input)),
      setGoal: (...input: Parameters<NativeTestCodexProvider["setGoal"]>) => run(provider.setGoal(...input)),
      clearGoal: (sessionId: string) => run(provider.clearGoal(sessionId)),
      getGoal: (sessionId: string) => run(provider.getGoal(sessionId)),
      getGoalLookup: (sessionId: string) => run(provider.getGoalLookup(sessionId)),
      interruptChildTurn: (...input: Parameters<NativeTestCodexProvider["interruptChildTurn"]>) => run(provider.interruptChildTurn(...input)),
      stopBackgroundTask: (...input: Parameters<NativeTestCodexProvider["stopBackgroundTask"]>) => run(provider.stopBackgroundTask(...input)),
      waitForCanonicalTurnEvents: (...input: Parameters<NativeTestCodexProvider["waitForCanonicalTurnEvents"]>) => run(provider.waitForCanonicalTurnEvents(...input)),
      fenceCanonicalTurnEvents: (...input: Parameters<NativeTestCodexProvider["fenceCanonicalTurnEvents"]>) => run(provider.fenceCanonicalTurnEvents(...input)),
      retireCanonicalTurnEvents: (...input: Parameters<NativeTestCodexProvider["retireCanonicalTurnEvents"]>) => run(provider.retireCanonicalTurnEvents(...input)),
    };
    return new Proxy(provider, {
      get(instance, key, receiver) {
        if (Object.hasOwn(commands, key)) return Reflect.get(commands, key);
        const value = Reflect.get(instance, key, receiver);
        return typeof value === "function" ? value.bind(instance) : value;
      },
    });
  },
}) as unknown as new (...args: ConstructorParameters<typeof NativeTestCodexProvider>) => CodexProvider;

export function fixtureExecutionId(sessionId: string): string {
  const hash = NodeCrypto.createHash("sha256").update(sessionId).digest("hex");
  return hash.slice(0, 8) + "-" + hash.slice(8, 12) + "-4" + hash.slice(13, 16)
    + "-8" + hash.slice(17, 20) + "-" + hash.slice(20, 32);
}
