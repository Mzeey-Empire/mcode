import * as NodeChildProcess from "node:child_process";
import * as NodeStream from "node:stream";
import {
  ClientSideConnection,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type Client,
} from "@agentclientprotocol/sdk";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Data, Effect, Exit, Fiber, Result, Scope } from "effect";
import type { ProviderHostPorts, ProviderProcessPort } from "../../../host-ports.js";
import { SessionResumeUnavailableError } from "../../../provider-turn-error.js";
import type {
  AcpClientFactory,
  AcpSessionCallbacks,
  AcpSessionOpenInput,
  AcpSessionState,
  AcpSessionUpdate,
  AcpSpawnSpec,
} from "./acp-session-types.js";
import { createAcpClientHandlers } from "./acp-client-handlers.js";

const acquireAcpAbortController = Effect.acquireRelease(
  Effect.sync(() => new AbortController()),
  (controller) => Effect.sync(() => controller.abort()),
);

/** Result of opening package-private ACP transport before protocol negotiation. */
export type AcpTransport = {
  child: NodeChildProcess.ChildProcess;
  connection: ClientSideConnection;
};

/** Options for creating one generic ACP runtime. */
export type AcpSessionRuntimeOptions = {
  /** Holds transport reads while canonical saving is behind. */
  waitForOutputCapacity: (signal: AbortSignal) => Promise<void>;
  spawnSpec: AcpSpawnSpec;
  callbacks: AcpSessionCallbacks;
  clientFactory?: AcpClientFactory;
  clientInfo?: { name: string; title: string; version: string };
  clientCapabilities?: Record<string, unknown>;
  selectAuthMethod?: (methods: readonly { id: string }[]) => string | undefined;
  ignoreAuthenticationErrors?: boolean;
  /** Maximum time to wait for a resumed session/load response. */
  sessionLoadTimeoutMs?: number;
  /** Alias for sessionLoadTimeoutMs used by replay-gate callers. */
  replayGateTimeoutMs?: number;
  /** Maximum idle time during one ACP recovery attempt. */
  recoveryInactivityTimeoutMs?: number;
  /** Controls whether a failed persisted-session recovery may create a replacement session. */
  recoveryFailurePolicy?: "fallback-to-new" | "fail-without-replacement";
  /** Records one sanitized ACP logical-session operation. */
  onSessionOperation?: (operation: AcpSessionOperation) => void;
  /** Server-owned authority for terminating an ACP child before session ownership begins. */
  processes: ProviderProcessPort;
  /** Uses the host clock and runner when supplied by the adapter. */
  effect?: ProviderHostPorts["effect"];
  transportFactory?: (spec: AcpSpawnSpec, client: Client) => Promise<AcpTransport>;
};

/** One ACP logical-session operation that completed without exposing provider payloads. */
export type AcpSessionOperation = {
  operation: "new" | "reuse" | "resume" | "load";
  sessionId: string;
};

/**
 * Signals that a persisted ACP session could not be recovered without replacing it.
 * It is a resume-unavailable failure, so the server can recover the turn from a seeded session.
 */
export class SessionRecoveryFailedError extends SessionResumeUnavailableError {
  constructor() {
    super("ACP session recovery failed");
    this.name = "SessionRecoveryFailedError";
  }
}

type ReplayGate = {
  attemptId: number;
  targetSessionId: string;
  phase: "loading";
  settle: (outcome: "timeout" | "closed") => void;
  cancelTimer: () => void;
};

class AcpTransportFailure extends Data.TaggedError("AcpTransportFailure")<{ readonly cause: unknown }> {}
class AcpRemoteFailure extends Data.TaggedError("AcpRemoteFailure")<{
  readonly cause: RequestError;
  readonly code: number;
  readonly data: unknown;
}> {}
class AcpRecoveryFailure extends Data.TaggedError("AcpRecoveryFailure")<{
  readonly reason: "timeout" | "closed";
  readonly cause: SessionRecoveryFailedError;
}> {}

const DEFAULT_SESSION_LOAD_TIMEOUT_MS = 10_000;

/** Owns ACP transport, handshake, logical session setup, prompts, cancellation, and disposal. */
export class AcpSessionRuntime {
  readonly state: AcpSessionState;
  private readonly selectAuthMethod: (methods: readonly { id: string }[]) => string | undefined;
  private readonly clientCapabilities: Record<string, unknown>;
  private readonly clientInfo: { name: string; title: string; version: string };
  private readonly ignoreAuthenticationErrors: boolean;
  private readonly sessionLoadTimeoutMs: number;
  private readonly recoveryFailurePolicy: "fallback-to-new" | "fail-without-replacement";
  private readonly onSessionOperation: ((operation: AcpSessionOperation) => void) | undefined;
  private promptChain: Promise<void> = Promise.resolve();
  private closed = false;
  private disposed = false;
  private outputRelease: AbortController;
  private outputScope: Scope.Closeable;
  private openAttemptId = 0;
  private replayGate: ReplayGate | null = null;
  private openingSession: Promise<{ sessionId: string; reloaded: boolean }> | null = null;
  private closing: Promise<void> | undefined;
  private releaseTransport: () => Promise<void> = async () => {};

  private constructor(
    transport: AcpTransport,
    options: AcpSessionRuntimeOptions,
    private readonly runner: BoundaryRunner<never>,
    private readonly scope: Scope.Closeable,
    private readonly sessionScope: Scope.Closeable,
    private readonly requests: AbortController,
    outputRelease: AbortController,
  ) {
    this.outputRelease = outputRelease;
    this.outputScope = Scope.forkUnsafe(sessionScope);
    this.state = createAcpSessionState(transport);
    this.selectAuthMethod = options.selectAuthMethod ?? ((methods) => methods[0]?.id);
    this.clientCapabilities = options.clientCapabilities ?? defaultAcpClientCapabilities();
    this.clientInfo = options.clientInfo ?? { name: "mcode", title: "Mcode", version: "0.0.1" };
    this.ignoreAuthenticationErrors = options.ignoreAuthenticationErrors ?? false;
    this.sessionLoadTimeoutMs = resolveAcpSessionLoadTimeout(options);
    this.recoveryFailurePolicy = options.recoveryFailurePolicy ?? "fallback-to-new";
    this.onSessionOperation = options.onSessionOperation;
  }

  /** Spawns an ACP child and creates its JSON-lines transport. */
  static async start(options: AcpSessionRuntimeOptions): Promise<AcpSessionRuntime> {
    const runner = options.effect?.runner ?? { run: runBoundary, start: startBoundary };
    const scope = await runner.run(Scope.make());
    const sessionScope = await runner.run(Scope.fork(scope));
    let runtimeRef: AcpSessionRuntime | undefined;
    const callbacks: AcpSessionCallbacks = {
      ...options.callbacks,
      onPermissionRequest: async (request) => {
        const runtime = runtimeRef;
        if (!runtime || runtime.closed) return { outcome: { outcome: "cancelled" } };
        try {
          return await runtime.request(() => options.callbacks.onPermissionRequest(request));
        } catch (error) {
          if (runtime.requests.signal.aborted) return { outcome: { outcome: "cancelled" } };
          throw error;
        }
      },
      onSessionUpdate: async (update) => {
        const runtime = runtimeRef;
        if (!runtime || runtime.disposed) return;
        const parsedUpdate = validateAcpSessionUpdate(update);
        if (runtime.replayGate?.phase === "loading" && parsedUpdate.sessionId === runtime.replayGate.targetSessionId) {
          runtime.resetReplayInactivityTimer(runtime.replayGate);
          await options.callbacks.onSessionUpdate(parsedUpdate);
          return;
        }
        if (!runtime.state.sessionId || parsedUpdate.sessionId !== runtime.state.sessionId) return;
        await options.callbacks.onSessionUpdate(parsedUpdate);
      },
    };
    let child: NodeChildProcess.ChildProcess | undefined;
    let releaseStreams: () => Promise<void> = async () => {};
    try {
      const acquired = await runner.run(Effect.acquireRelease(Effect.tryPromise({ try: async () => {
        const requests = await runner.run(acquireAcpAbortController.pipe(Scope.provide(sessionScope)));
        const outputRelease = await runner.run(acquireAcpAbortController.pipe(Scope.provide(sessionScope)));
        const client: Client = (options.clientFactory ?? createAcpClientHandlers)(callbacks);
        if (options.transportFactory) {
          const transport = await options.transportFactory(options.spawnSpec, client);
          child = transport.child;
          runtimeRef = new AcpSessionRuntime(transport, options, runner, scope, sessionScope, requests, outputRelease);
        } else {
          child = NodeChildProcess.spawn(options.spawnSpec.command, [...options.spawnSpec.args], {
            stdio: ["pipe", "pipe", "pipe"],
            cwd: options.spawnSpec.cwd,
            env: options.spawnSpec.env,
            shell: options.spawnSpec.shell,
            windowsHide: true,
          });
          if (!child.stdin || !child.stdout) throw new Error("ACP stdio pipes unavailable");
          const reader = NodeStream.Readable.toWeb(child.stdout).getReader();
          const output = new ReadableStream<Uint8Array>({
            async pull(controller) {
              await options.waitForOutputCapacity(runtimeRef?.outputRelease.signal ?? outputRelease.signal);
              const next = await reader.read();
              if (next.done) controller.close();
              else controller.enqueue(next.value);
            },
          });
          const releaseOutput = (): void => (runtimeRef?.outputRelease ?? outputRelease).abort();
          child.once("exit", releaseOutput);
          const transportChild = child;
          releaseStreams = async () => {
            transportChild.removeListener("exit", releaseOutput);
            try { await reader.cancel(); } finally {
              reader.releaseLock();
              transportChild.stdin?.destroy();
              transportChild.stdout?.destroy();
              transportChild.stderr?.destroy();
            }
          };
          const stream = ndJsonStream(
            NodeStream.Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
            output,
          );
          const connection = new ClientSideConnection(() => client, stream);
          runtimeRef = new AcpSessionRuntime({ child, connection }, options, runner, scope, sessionScope, requests, outputRelease);
        }
        await runtimeRef.ownTransport(options.processes, releaseStreams);
        return runtimeRef;
      }, catch: (cause) => cause }), (runtime) => Effect.promise(() => runtime.releaseTransport())).pipe(
        Scope.provide(sessionScope), Effect.result,
      ));
      if (Result.isFailure(acquired)) throw acquired.failure;
      return acquired.success;
    } catch (error) {
      await terminateAcpChild(options.processes, child);
      await releaseStreams();
      await runner.run(Scope.close(scope, Exit.void));
      throw error;
    }
  }

  private async ownTransport(processes: ProviderProcessPort, releaseStreams: () => Promise<void>): Promise<void> {
    const { child, connection } = this.state;
    const signal = connection.signal;
    const onClosed = (): void => {
      this.requests.abort(signal.reason);
      void this.close();
    };
    const onError = (error: Error): void => {
      this.requests.abort(error);
      void this.close();
    };
    child.on("error", onError);
    signal?.addEventListener("abort", onClosed, { once: true });
    let releasing: Promise<void> | undefined;
    this.releaseTransport = () => releasing ??= (async () => {
      await terminateAcpChild(processes, child);
      await this.drainOutput();
      this.requests.abort(new Error("ACP connection closed"));
      child.removeListener("error", onError);
      signal?.removeEventListener("abort", onClosed);
      await releaseStreams();
      this.disposed = true;
    })();
    if (signal?.aborted) onClosed();
  }

  /** Performs initialize and optional authentication, returning agent capabilities. */
  async initialize(): Promise<unknown> {
    try {
      const result = validateAcpInitializeResult(await this.request(() => this.state.connection.initialize({
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: this.clientInfo,
        clientCapabilities: this.clientCapabilities,
      })));
      this.state.agentCapabilities = result.agentCapabilities;
      const methodId = this.selectAuthMethod(result.authMethods ?? []);
      if (methodId) {
        try {
          await this.request(() => this.state.connection.authenticate({ methodId }));
        } catch (error) {
          if (!this.ignoreAuthenticationErrors) throw error;
        }
      }
      return result;
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  /** Opens a logical session, loading a persisted id only when requested. */
  async openSession(input: AcpSessionOpenInput): Promise<{ sessionId: string; reloaded: boolean }> {
    if (this.closed) throw new SessionRecoveryFailedError();
    if (this.state.sessionId) {
      this.recordSessionOperation("reuse", this.state.sessionId);
      return { sessionId: this.state.sessionId, reloaded: true };
    }
    if (this.openingSession) return this.openingSession;
    const opening = this.openSessionAttempt(input);
    this.openingSession = opening;
    try {
      return await opening;
    } finally {
      if (this.openingSession === opening) this.openingSession = null;
    }
  }

  private async openSessionAttempt(input: AcpSessionOpenInput): Promise<{ sessionId: string; reloaded: boolean }> {
    try {
      const resumeFrom = input.resumeFrom ? parseAcpIdentifier(input.resumeFrom, "ACP resume session") : undefined;
      const recoveryMethod = resumeFrom ? this.selectRecoveryMethod() : undefined;
      if (resumeFrom && recoveryMethod) {
        const recovered = await this.recoverSession(recoveryMethod, resumeFrom, input);
        if (recovered) {
          this.state.sessionId = resumeFrom;
          this.recordSessionOperation(recoveryMethod, resumeFrom);
          return { sessionId: this.state.sessionId, reloaded: true };
        }
      }
      if (resumeFrom && this.recoveryFailurePolicy === "fail-without-replacement") {
        throw new SessionRecoveryFailedError();
      }
      const created = await this.request(() => this.state.connection.newSession({
        cwd: input.cwd,
        mcpServers: [...input.mcpServers],
      }));
      this.state.sessionId = parseAcpIdentifier(created.sessionId, "ACP new session");
      this.recordSessionOperation("new", this.state.sessionId);
      return { sessionId: this.state.sessionId, reloaded: false };
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  /** Serializes prompts for this logical ACP session. */
  async prompt<T>(prompt: { sessionId?: string; prompt: readonly unknown[] }): Promise<T> {
    if (this.outputRelease.signal.aborted) await this.resetOutputRelease();
    const run = this.promptChain.then(async () => {
      const response = await this.request(() => this.state.connection.prompt({
        sessionId: prompt.sessionId ?? this.state.sessionId,
        prompt: [...prompt.prompt] as never,
      }));
      return response as T;
    });
    this.promptChain = run.then(() => undefined, () => undefined);
    this.state.activePrompt = run;
    try { return await run; } finally {
      if (this.state.activePrompt === run) this.state.activePrompt = null;
    }
  }

  /** Cancels the active prompt for this logical session. */
  async cancel(): Promise<void> {
    this.outputRelease.abort();
    // Dispatch Stop before yielding so an immediately submitted prompt follows it.
    const cancelling = this.state.sessionId
      ? this.request(() => this.state.connection.cancel({ sessionId: this.state.sessionId }))
      : undefined;
    // Release the current read for Stop, but keep a cancel-ignoring agent bounded.
    await Promise.all([cancelling, this.resetOutputRelease()]);
  }

  private async resetOutputRelease(): Promise<void> {
    await this.runner.run(Effect.gen({ self: this }, function* () {
      yield* Scope.close(this.outputScope, Exit.void);
      this.outputScope = yield* Scope.fork(this.sessionScope);
      this.outputRelease = yield* acquireAcpAbortController.pipe(Scope.provide(this.outputScope));
    }));
  }

  /** Disposes the ACP transport and child after setup or runtime failure. */
  close(): Promise<void> {
    this.outputRelease.abort();
    if (this.closing) return this.closing;
    this.closed = true;
    this.openAttemptId += 1;
    this.clearReplayGate(undefined, "closed");
    // Preserve the terminal response and accepted output before interrupting SDK waits.
    this.closing = this.releaseTransport().then(() => this.runner.run(Scope.close(this.scope, Exit.void)));
    return this.closing;
  }

  /** Reads final protocol messages before callers retire their event routes. */
  async drainOutput(): Promise<void> {
    this.outputRelease.abort();
    // A descendant can inherit stdout and keep the pipe open after its owner exits.
    await this.runner.run(Effect.promise(async () => { await this.state.connection.closed; }).pipe(
      Effect.timeoutOption(2_000),
      Effect.asVoid,
    ));
  }

  private async request<A>(operation: () => Promise<A>): Promise<A> {
    if (this.closed) throw new Error("ACP connection closed");
    const result = await this.runner.run(Effect.withFiber((fiber) => {
      Fiber.runIn(fiber, this.sessionScope);
      return Effect.result(Effect.callback<A, AcpTransportFailure | AcpRemoteFailure>((resume) => {
        const fail = (cause: unknown): void => resume(Effect.fail(cause instanceof RequestError
          ? new AcpRemoteFailure({ cause, code: cause.code, data: cause.data })
          : new AcpTransportFailure({ cause })));
        const onClosed = (): void => fail(this.requests.signal.reason);
        if (this.requests.signal.aborted) { onClosed(); return; }
        if (this.closed) { fail(new Error("ACP connection closed")); return; }
        this.requests.signal.addEventListener("abort", onClosed, { once: true });
        try { operation().then((value) => resume(Effect.succeed(value)), fail); } catch (error) { fail(error); }
        return Effect.sync(() => this.requests.signal.removeEventListener("abort", onClosed));
      }));
    }));
    if (Result.isFailure(result)) throw result.failure.cause;
    return result.success;
  }

  private clearReplayGate(attemptId?: number, outcome?: "closed"): void {
    const gate = this.replayGate;
    if (!gate || (attemptId !== undefined && gate.attemptId !== attemptId)) return;
    gate.cancelTimer();
    this.replayGate = null;
    if (outcome) gate.settle(outcome);
  }

  private selectRecoveryMethod(): "resume" | "load" | undefined {
    const capabilities = this.state.agentCapabilities;
    if (!isRecord(capabilities)) return undefined;
    const sessionCapabilities = capabilities.sessionCapabilities;
    if (isRecord(sessionCapabilities) && sessionCapabilities.resume !== undefined && sessionCapabilities.resume !== null) {
      return "resume";
    }
    return capabilities.loadSession === true ? "load" : undefined;
  }

  private async recoverSession(
    method: "resume" | "load",
    resumeFrom: string,
    input: AcpSessionOpenInput,
  ): Promise<boolean> {
    const attemptId = ++this.openAttemptId;
    let settleGate!: (outcome: "timeout" | "closed") => void;
    const gateWait = new Promise<AcpRecoveryFailure>((resolve) => {
      settleGate = (reason) => resolve(new AcpRecoveryFailure({ reason, cause: new SessionRecoveryFailedError() }));
    });
    this.replayGate = {
      attemptId,
      targetSessionId: resumeFrom,
      phase: "loading",
      settle: settleGate,
      cancelTimer: () => {},
    };
    this.resetReplayInactivityTimer(this.replayGate);

    const recovery = this.request(() => method === "resume"
      ? this.state.connection.resumeSession({
        cwd: input.cwd,
        mcpServers: [...input.mcpServers],
        sessionId: resumeFrom,
      })
      : this.state.connection.loadSession({
        cwd: input.cwd,
        mcpServers: [...input.mcpServers],
        sessionId: resumeFrom,
      }))
      .then(() => true, () => false);
    const outcome = await Promise.race([recovery, gateWait]);
    this.clearReplayGate(attemptId);
    if (outcome === true && this.openAttemptId === attemptId) return true;
    if (outcome instanceof AcpRecoveryFailure && outcome.reason === "timeout") {
      if (this.recoveryFailurePolicy === "fail-without-replacement") {
        await this.close();
        throw outcome.cause;
      }
      return false;
    }
    if (outcome instanceof AcpRecoveryFailure) throw outcome.cause;
    return false;
  }

  private resetReplayInactivityTimer(gate: ReplayGate): void {
    gate.cancelTimer();
    gate.cancelTimer = this.runner.start(Effect.withFiber((fiber) => {
      Fiber.runIn(fiber, this.sessionScope);
      return Effect.sleep(this.sessionLoadTimeoutMs).pipe(Effect.andThen(Effect.sync(() => gate.settle("timeout"))));
    }));
  }

  private recordSessionOperation(operation: AcpSessionOperation["operation"], sessionId: string): void {
    this.onSessionOperation?.({ operation, sessionId });
  }
}

/** Validates the ACP initialization fields consumed by the generic runtime and provider adapters. */
export function validateAcpInitializeResult(value: unknown): {
  agentCapabilities: Record<string, unknown> | undefined;
  authMethods: readonly { id: string }[];
} {
  const result = requireRecord(value, "ACP initialize result");
  const capabilities = result.agentCapabilities;
  if (capabilities !== undefined && !isRecord(capabilities)) {
    throw invalidAcpPayload("ACP initialize agent capabilities are invalid");
  }
  if (capabilities) validateAgentCapabilities(capabilities);
  const authMethods = result.authMethods;
  if (authMethods === undefined) return { agentCapabilities: capabilities, authMethods: [] };
  if (!Array.isArray(authMethods)) throw invalidAcpPayload("ACP initialize authentication methods are invalid");
  return {
    agentCapabilities: capabilities,
    authMethods: authMethods.map((method) => ({ id: parseAcpIdentifier(requireRecord(method, "ACP authentication method").id, "ACP authentication method") })),
  };
}

/** Validates one ACP notification before it reaches provider-specific event mapping. */
export function validateAcpSessionUpdate(value: unknown): AcpSessionUpdate {
  const update = requireRecord(value, "ACP session update");
  parseAcpIdentifier(update.sessionId, "ACP session update");
  if (!isRecord(update.update) || typeof update.update.sessionUpdate !== "string") {
    throw invalidAcpPayload("ACP session update payload is invalid");
  }
  validateSessionUpdate(update.update);
  return update as AcpSessionUpdate;
}

function validateAgentCapabilities(capabilities: Record<string, unknown>): void {
  validateOptionalAcpBoolean(capabilities.loadSession);
  validateAcpSessionCapabilities(capabilities.sessionCapabilities);
  validateAcpMcpCapabilities(capabilities.mcpCapabilities);
}

function createAcpSessionState(transport: AcpTransport): AcpSessionState {
  return { child: transport.child, connection: transport.connection, sessionId: "", agentCapabilities: undefined, activePrompt: null };
}

function defaultAcpClientCapabilities(): Record<string, unknown> {
  return { fs: { readTextFile: true, writeTextFile: true } };
}

function resolveAcpSessionLoadTimeout(options: AcpSessionRuntimeOptions): number {
  const configuredTimeout = options.recoveryInactivityTimeoutMs ?? options.replayGateTimeoutMs ?? options.sessionLoadTimeoutMs;
  return typeof configuredTimeout === "number" && Number.isFinite(configuredTimeout) && configuredTimeout > 0
    ? configuredTimeout
    : DEFAULT_SESSION_LOAD_TIMEOUT_MS;
}

function validateOptionalAcpBoolean(value: unknown): void {
  if (value !== undefined && typeof value !== "boolean") throw invalidAcpPayload("ACP initialize agent capabilities are invalid");
}

function validateAcpSessionCapabilities(value: unknown): void {
  if (value === undefined) return;
  if (!isRecord(value)) throw invalidAcpPayload("ACP initialize agent capabilities are invalid");
  const resume = value.resume;
  if (resume !== undefined && resume !== null && !isRecord(resume)) {
    throw invalidAcpPayload("ACP initialize agent capabilities are invalid");
  }
}

function validateAcpMcpCapabilities(value: unknown): void {
  if (value === undefined) return;
  if (!isRecord(value)) throw invalidAcpPayload("ACP initialize agent capabilities are invalid");
  validateOptionalAcpBoolean(value.http);
  validateOptionalAcpBoolean(value.sse);
}

function validateSessionUpdate(update: Record<string, unknown>): void {
  const sessionUpdate = parseBoundedString(update.sessionUpdate, "ACP session update", 128);
  switch (sessionUpdate) {
    case "agent_message_chunk":
      validateAgentMessageChunk(update);
      return;
    case "plan":
      validatePlanUpdate(update);
      return;
    case "tool_call":
      parseBoundedString(update.toolCallId, "ACP tool call", 512);
      parseBoundedString(update.title, "ACP tool call", 4_000);
      validateOptionalString(update.kind, "ACP tool call", 128);
      return;
    case "tool_call_update":
      parseBoundedString(update.toolCallId, "ACP tool call update", 512);
      validateOptionalString(update.title, "ACP tool call update", 4_000);
      validateOptionalString(update.kind, "ACP tool call update", 128);
      return;
    default:
      return;
  }
}

function validateAgentMessageChunk(update: Record<string, unknown>): void {
  const content = requireRecord(update.content, "ACP agent message content");
  const type = parseBoundedString(content.type, "ACP agent message content", 128);
  if (type === "text") parseBoundedString(content.text, "ACP agent message content", 100_000);
}

function validatePlanUpdate(update: Record<string, unknown>): void {
  if (!Array.isArray(update.entries) || update.entries.length > 1_000) {
    throw invalidAcpPayload("ACP plan update is invalid");
  }
  for (const entry of update.entries) {
    const planEntry = requireRecord(entry, "ACP plan entry");
    parseBoundedString(planEntry.content, "ACP plan entry", 8_000);
    parseBoundedString(planEntry.status, "ACP plan entry", 128);
    validateOptionalString(planEntry.priority, "ACP plan entry", 128);
  }
}

function parseAcpIdentifier(value: unknown, label: string): string {
  return parseBoundedString(value, `${label} identifier`, 512);
}

function parseBoundedString(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) {
    throw invalidAcpPayload(`${label} is invalid`);
  }
  return value;
}

function validateOptionalString(value: unknown, label: string, maxLength: number): void {
  if (value !== undefined && value !== null) parseBoundedString(value, label, maxLength);
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw invalidAcpPayload(`${label} is invalid`);
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidAcpPayload(message: string): TypeError & { code: "INVALID_ACP_PAYLOAD" } {
  return Object.assign(new TypeError(message), { code: "INVALID_ACP_PAYLOAD" as const });
}

async function terminateAcpChild(processes: ProviderProcessPort, child: NodeChildProcess.ChildProcess | undefined): Promise<void> {
  if (child?.pid === undefined) return;
  await processes.terminateTree(child.pid).catch(() => undefined);
}
