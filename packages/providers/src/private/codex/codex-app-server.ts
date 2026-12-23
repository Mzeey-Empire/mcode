/**
 * Persistent child process manager for the `codex app-server` CLI subprocess.
 *
 * Spawns `codex app-server`, completes the JSON-RPC 2.0 handshake sequence
 * (initialize → initialized → thread/resume or thread/start),
 * and forwards server notifications to consumers via EventEmitter.
 */

import * as NodeChildProcess from "node:child_process";
import * as NodeReadline from "node:readline";
import * as NodeEvents from "node:events";
import type * as NodeStream from "node:stream";
import * as NodePath from "node:path";
import which from "which";
import { z } from "zod";
import { resolveSubagentDisplayName } from "@mcode/contracts/models/tool-call-record";
import { type TurnFailureKind } from "@mcode/contracts/compat/agent-model";
import { type TurnSteerOutcome } from "@mcode/contracts/providers/interfaces";
import { logger } from "@mcode/shared";
import { runBoundary } from "@mcode/shared/effect";
import { Data, Effect, Exit, Fiber, Result, Scope } from "effect";
import type { McodeInstructionSection } from "@mcode/thread-orchestration";
import type { ProviderProcessOpener, StdioChild } from "../../host-ports.js";
import { SessionResumeUnavailableError } from "../../provider-turn-error.js";
import { CodexRpcClient, CodexRpcResponseError, CodexTransportError } from "./codex-rpc-client.js";
import { listCodexModels } from "./codex-models.js";
import { codexIgnoredNotificationReason } from "./codex-notification-policy.js";
import { parseCodexNotification } from "./codex-notification-validation.js";
import { CODEX_MCP_ELICITATION_METHOD, codexMcpToolApproval, mapDecisionToCodexResponse } from "./codex-permission-mapper.js";
import type { CodexQuestionRequest } from "./codex-plan-questions.js";
import type {
  CodexNotification,
  AdditionalContextEntry,
  ThreadInjectItemsParams,
  ThreadInjectItemsResult,
  ThreadStartParams,
  ThreadStartResult,
  ThreadResumeParams,
  ThreadResumeResult,
  ThreadReadParams,
  ThreadReadResult,
  ThreadItemsListParams,
  ThreadItemsListResult,
  TurnInputPart,
  CodexTurnOptions,
  TurnStartParams,
  TurnStartResult,
  TurnInterruptParams,
  TurnInterruptResult,
  TurnSteerParams,
  TurnSteerResult,
  ThreadCompactStartParams,
  ThreadCompactStartResult,
  ThreadGoal,
  ThreadGoalSetParams,
  ThreadGoalSetResult,
  ThreadGoalGetParams,
  ThreadGoalGetResult,
  ThreadGoalClearParams,
  ThreadGoalClearResult,
  ThreadGoalStatus,
  AccountRateLimitsReadResult,
  SkillsListParams,
  SkillsListResult,
  PluginInstalledParams,
  PluginInstalledResult,
  PluginReadParams,
  PluginReadResult,
  ConfigReadParams,
  ConfigReadResult,
  SandboxMode,
  AskForApproval,
  ReasoningEffort,
} from "./codex-types.js";

function flattenProcessEnvironment(environment: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(environment).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

type CodexAppServerCommand = { cliPath: string; needsShell: boolean };

class AppServerInterruptFailed extends Data.TaggedError("AppServerInterruptFailed")<{
  readonly cause: unknown;
}> {}

class AppServerStartFailed extends Data.TaggedError("AppServerStartFailed")<{
  readonly cause: unknown;
}> {}

async function resolveCodexAppServerCommand(
  cliPath: string,
  platform: NodeJS.Platform,
): Promise<CodexAppServerCommand> {
  const resolvedCliPath = await resolveCodexAppServerPath(cliPath);
  return {
    cliPath: resolvedCliPath,
    needsShell: platform === "win32" && resolvedCliPath.toLowerCase().endsWith(".cmd"),
  };
}

async function resolveCodexAppServerPath(cliPath: string): Promise<string> {
  if (NodePath.isAbsolute(cliPath)) return cliPath;
  try {
    return await which(cliPath);
  } catch {
    return cliPath;
  }
}

function waitForCodexAppServerSpawn(child: CodexAppServerProcess): Promise<Error | null> {
  return new Promise<Error | null>((resolve) => {
    child.once("error", (error) => resolve(error));
    child.once("spawn", () => resolve(null));
  });
}

function shouldRotateCodexThreadId(
  currentThreadId: string | null,
  parentThreadId: string | undefined,
  nextThreadId: string,
): boolean {
  return (!currentThreadId || !parentThreadId) && nextThreadId !== currentThreadId;
}

function createCodexTurnStartParams(
  threadId: string,
  input: string | TurnInputPart[],
  turnOptions: CodexTurnOptions | undefined,
): TurnStartParams {
  const params: TurnStartParams = {
    threadId,
    input: typeof input === "string" ? [{ type: "text", text: input }] : input,
    // Without an explicit summary, current Codex builds return reasoning items with no text, so no Thought row can render.
    summary: "auto",
  };
  if (turnOptions?.model) params.model = turnOptions.model;
  if (turnOptions?.effort) params.effort = turnOptions.effort;
  if (turnOptions?.serviceTier) params.serviceTier = turnOptions.serviceTier;
  if (turnOptions?.additionalContext) params.additionalContext = turnOptions.additionalContext;
  Object.assign(params, nativePlanTurnOptions(turnOptions));
  return params;
}

function nativePlanTurnOptions(options: CodexTurnOptions | undefined): Partial<TurnStartParams> {
  if (!options?.collaborationMode) return {};
  return { collaborationMode: options.collaborationMode };
}

function fulfilledCodexResult<T>(result: PromiseSettledResult<T>): T | undefined {
  return result.status === "fulfilled" ? result.value : undefined;
}

function createCodexChildThreadMetadata(
  identity: string | undefined,
  model: string | undefined,
  reasoningEffort: ReasoningEffort | undefined,
  parentMessage: string | undefined,
): CodexChildThreadMetadata | null {
  if (!identity && !model && !reasoningEffort && !parentMessage) return null;
  return {
    ...(identity ? { identity } : {}),
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(parentMessage ? { parentMessage } : {}),
  };
}

type CodexThreadStartedNotification = {
  threadId: string | undefined;
  parentThreadId: string | undefined;
};

function codexThreadStartedNotification(
  params: Record<string, unknown> | undefined,
): CodexThreadStartedNotification {
  const thread = params?.thread as { id?: string; parentThreadId?: string } | undefined;
  return {
    threadId: thread?.id ?? (typeof params?.threadId === "string" ? params.threadId : undefined),
    parentThreadId: thread?.parentThreadId ?? (typeof params?.parentThreadId === "string" ? params.parentThreadId : undefined),
  };
}

function codexThreadIdFromStartedNotification(params: Record<string, unknown> | undefined): string | null {
  return codexThreadStartedNotification(params).threadId ?? null;
}

function codexThreadIdFromResponse(
  result: ThreadResumeResult | ThreadStartResult | null,
): string | undefined {
  const response = result as { threadId?: string; thread?: { id?: string } } | null;
  return response?.threadId ?? response?.thread?.id;
}

function createMetadataFromChildThreadResults(
  resumed: ThreadResumeResult | undefined,
  read: ThreadReadResult | undefined,
  listedItems: ThreadItemsListResult | undefined,
): CodexChildThreadMetadata | null {
  const identity = childIdentityFromResume(resumed);
  const parentMessage = parentMessageFromChildResults(resumed, read, listedItems);
  const model = typeof resumed?.model === "string" ? resumed.model : undefined;
  return createCodexChildThreadMetadata(identity, model, resumed?.reasoningEffort ?? undefined, parentMessage);
}

function childIdentityFromResume(resumed: ThreadResumeResult | undefined): string | undefined {
  const thread = resumed?.thread;
  return resolveSubagentDisplayName({
    agentName: thread?.name,
    subagentName: thread?.agentNickname,
    subagentType: thread?.agentRole,
  });
}

function parentMessageFromChildResults(
  resumed: ThreadResumeResult | undefined,
  read: ThreadReadResult | undefined,
  listedItems: ThreadItemsListResult | undefined,
): string | undefined {
  const candidates = [
    parentMessageFromChildTurns(read?.thread.turns),
    listedItems ? parentMessageFromChildItems(listedItems.data) : undefined,
    parentMessageFromChildPreview(read?.thread.preview),
    parentMessageFromChildPreview(resumed?.thread?.preview),
  ];
  return candidates.find((candidate) => candidate !== undefined);
}

function parentMessageFromChildTurns(turns: ThreadReadResult["thread"]["turns"]): string | undefined {
  return parentMessageFromChildItems(
    (turns ?? []).flatMap((turn) => turn.items ?? []).map((item) => ({ item })),
  );
}

/** Incoming approval request from the codex app-server, passed to approvalHandler. */
export interface CodexApprovalRequest {
  /** JSON-RPC id to use in the eventual sendResponse call. */
  rpcId: number;
  /** Method name, e.g. "item/commandExecution/requestApproval". */
  method: string;
  /** Opaque params payload forwarded from the server. */
  params: Record<string, unknown>;
  /** Reports whether the native answer was written to the live connection. */
  responseWritten?: (delivered: boolean) => void;
}

/**
 * Handler invoked for each server-initiated approval request in supervised mode.
 * Returning a resolved value sends that value back as the RPC response.
 * Throwing routes to the shared mapper with decision="deny" so the turn unblocks.
 */
export type CodexApprovalHandler = (request: CodexApprovalRequest) => Promise<unknown>;

/** Process transport used by the app-server, independent of its owning thread. */
export interface CodexAppServerProcess extends Pick<StdioChild, "on" | "off"> {
  readonly pid?: number;
  readonly exitCode?: number | null;
  readonly signalCode?: NodeJS.Signals | null;
  readonly stdin: NodeStream.Writable;
  readonly stdout: NodeStream.Readable;
  readonly stderr: NodeStream.Readable;
  once(event: "spawn", listener: () => void): void;
  once(event: "error", listener: (error: Error) => void): void;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  kill(signal?: NodeJS.Signals): boolean;
  terminate?(): Promise<void>;
}

/** Starts the app-server with piped stdio. */
export type CodexAppServerProcessLauncher = (
  command: string, args: readonly string[], options: { shell?: boolean; cwd?: string; env?: NodeJS.ProcessEnv },
) => CodexAppServerProcess;

/** Options passed to the CodexAppServer constructor. */
export interface CodexAppServerOptions {
  /** Parent lifetime supplied by the server-owned Codex lifecycle layer. */
  scope?: Scope.Scope;
  processLauncher?: CodexAppServerProcessLauncher;
  /** Path to the codex binary, or `"codex"` to rely on PATH resolution. */
  cliPath: string;
  /** Host platform that determines shell and process-tree behavior. */
  platform: NodeJS.Platform;
  /** Working directory for the spawned process. */
  workingDirectory: string;
  /** Model identifier to pass to `thread/start`. */
  model?: string;
  /** Sandbox mode for the codex app-server. */
  sandbox?: SandboxMode;
  /** Approval policy (`"never"` auto-approves all). */
  approvalPolicy?: AskForApproval;
  /**
   * If set, attempt `thread/resume` with this thread ID before falling back
   * to `thread/start`.
   */
  resumeThreadId?: string;
  /**
   * Fail with `SessionResumeUnavailableError` when `resumeThreadId` cannot be
   * resumed, instead of falling back to `thread/start`.
   */
  requireResume?: boolean;
  /**
   * Optional hook invoked when the codex app-server issues a server-initiated
   * approval RPC. Replaces the default auto-deny fallback in supervised mode.
   * Ignored when approvalPolicy === "never" (full-access still auto-approves).
   */
  approvalHandler?: CodexApprovalHandler;
  questionHandler?: (request: CodexQuestionRequest) => Promise<void>;
  questionResolved?: (params: unknown) => Promise<void>;
  /**
   * Optional Windows Job Object to attach the spawned child to.
   * When set, the codex process dies with the server on crash.
   */
  processAttachment?: {
    attach(pid: number, description: string): void;
  };
  /**
   * Supplies env for the child `codex` process. When unset, `process.env` is copied.
   */
  getSpawnEnv?: () => Record<string, string>;
  /** Config overrides passed to `codex app-server` as repeated `-c key=value`. */
  configOverrides?: readonly string[];
  /** Completes the handshake after initialization without creating a thread. */
  catalogOnly?: boolean;
  /** Toolkit-derived guidance delivered on main-thread user turns. */
  instructionSections?: readonly McodeInstructionSection[];
}

/**
 * Pure routing logic for a single codex serverRequest. Exported for unit
 * testing so we can assert the full decision table without spawning a child
 * process. The live code in CodexAppServer simply wraps this with the
 * real sendResponse.
 */
export async function routeCodexServerRequest(args: {
  msg: { id?: number; method?: string; params?: Record<string, unknown> };
  approvalPolicy: AskForApproval | undefined;
  approvalHandler: CodexApprovalHandler | undefined;
  sendResponse: (id: number, result: unknown) => void | Promise<void>;
  questionHandler?: (request: CodexQuestionRequest) => Promise<void>;
  cancelRequest?: (id: number) => Promise<void>;
}): Promise<void> {
  const { msg, approvalPolicy, approvalHandler, sendResponse } = args;
  if (typeof msg.id !== "number") return;

  const method = msg.method ?? "";
  const diagnosticMethod = boundProtocolIdentifier(method);
  const params = msg.params ?? {};
  if (method === "item/tool/requestUserInput") {
    return routeCodexQuestionRequest(msg.id, params, args);
  }
  if (method === CODEX_MCP_ELICITATION_METHOD && !codexMcpToolApproval(params)) {
    // An approval card cannot collect form or URL input, so the MCP server learns the user never saw it.
    logger.info("Codex MCP elicitation cancelled; only tool approvals are shown", { id: msg.id });
    await sendResponse(msg.id, { action: "cancel" });
    return;
  }
  const autoApprove = approvalPolicy === "never";

  if (autoApprove) {
    logger.info("Codex serverRequest auto-approved", { id: msg.id, method: diagnosticMethod });
    await sendResponse(msg.id, autoApprovedResponse(method, params));
    return;
  }

  if (approvalHandler) {
    const request: CodexApprovalRequest = { rpcId: msg.id, method, params };
    try {
      const result = await approvalHandler(request);
      await sendResponse(msg.id, result);
      acknowledgeApprovalResponse(request, true);
    } catch (err) {
      acknowledgeApprovalResponse(request, false);
      logger.error("Codex approvalHandler rejected; sending safe-deny", {
        id: msg.id,
        method: diagnosticMethod,
        error: String(err),
      });
      await sendResponse(msg.id, mapDecisionToCodexResponse(method, "deny", params));
    }
    return;
  }

  // No handler in supervised mode: route through the shared mapper with
  // decision="deny" so legacy methods get "denied", v2 methods get "decline",
  // and permissions requests get an empty-permissions turn-scoped response.
  logger.info("Codex serverRequest denied (no approvalHandler and policy is not auto-approve)", {
    id: msg.id,
    method: diagnosticMethod,
  });
  await sendResponse(msg.id, mapDecisionToCodexResponse(method, "deny", params));
}

function autoApprovedResponse(method: string, params: Record<string, unknown>): unknown {
  if (method === CODEX_MCP_ELICITATION_METHOD) return mapDecisionToCodexResponse(method, "allow-session", params);
  if (method === "item/permissions/requestApproval") {
    return {
      permissions: { fileSystem: { read: [], write: [] }, network: { enabled: true } },
      scope: "session",
    };
  }
  if (method === "applyPatchApproval" || method === "execCommandApproval") {
    return { decision: "approved_for_session" };
  }
  return { decision: "acceptForSession" };
}

async function routeCodexQuestionRequest(
  requestId: number,
  params: unknown,
  transport: Pick<Parameters<typeof routeCodexServerRequest>[0], "cancelRequest" | "questionHandler" | "sendResponse">,
): Promise<void> {
  const cancelRequest = transport.cancelRequest;
  if (!cancelRequest) throw new Error("Question cancellation transport is unavailable");
  const cancel = () => cancelRequest(requestId);
  if (!transport.questionHandler) return cancel();
  await transport.questionHandler({
    rpcId: requestId,
    params,
    respond: async result => {
      await transport.sendResponse(requestId, result);
    },
    cancel,
  });
}



function acknowledgeApprovalResponse(request: CodexApprovalRequest, delivered: boolean): void {
  request.responseWritten?.(delivered);
}

/** Maximum time to drain an exact turn's terminal notification after interrupt acknowledgement. */
const INTERRUPT_DRAIN_TIMEOUT_MS = 5_000;
/** Stable failure returned when an acknowledged main interrupt has no terminal notification. */
const MAIN_INTERRUPT_DRAIN_TIMEOUT_ERROR = "Main interruption timed out waiting for terminal completion.";
/** Stable failure returned when an acknowledged child interrupt has no terminal notification. */
const CHILD_INTERRUPT_DRAIN_TIMEOUT_ERROR = "Child interruption timed out waiting for terminal completion.";

/** Match a completion to the interrupted turn, allowing Codex main-turn notifications to omit their known thread id. */
function matchesInterruptedTurn(
  message: {
    method?: unknown;
    params?: { threadId?: unknown; turnId?: unknown; turn?: { id?: unknown } };
  },
  nativeThreadId: string,
  nativeTurnId: string,
  acceptMissingThreadId: boolean,
): boolean {
  if (message.method !== "turn/completed") return false;
  if (completedTurnId(message.params) !== nativeTurnId) return false;
  return matchesInterruptThread(message.params, nativeThreadId, acceptMissingThreadId);
}

function completedTurnId(params: { turnId?: unknown; turn?: { id?: unknown } } | undefined): string | undefined {
  if (typeof params?.turn?.id === "string") return params.turn.id;
  return typeof params?.turnId === "string" ? params.turnId : undefined;
}

function matchesInterruptThread(
  params: { threadId?: unknown } | undefined,
  nativeThreadId: string,
  acceptMissingThreadId: boolean,
): boolean {
  const notificationThreadId = typeof params?.threadId === "string" && params.threadId.length > 0
    ? params.threadId
    : undefined;
  return notificationThreadId === nativeThreadId
    || (acceptMissingThreadId && notificationThreadId === undefined);
}

/** Benign substrings found in stderr that are safe to ignore at debug level. */
const BENIGN_PATTERNS = [
  "Debugger",
  "ExperimentalWarning",
  "punycode",
  "state db missing",
  "state db record_discrepancy",
  "Reading prompt from stdin",
] as const;

/** Fatal substrings in stderr that indicate an unrecoverable process failure. */
const FATAL_PATTERNS = [
  "failed to connect to websocket",
  "ECONNREFUSED",
  "ECONNRESET",
] as const;

/** ANSI escape code regex, used to strip color codes from stderr lines. */
const ANSI_RE = /\x1b\[[0-9;]*m/g;

/**
 * Cold-start tolerance for the `initialize` handshake. The `codex app-server`
 * can take 10s+ to answer `initialize` on a cold start (auth refresh, sandbox
 * setup), so a single hard 10s budget produced spurious "Timed out waiting for
 * initialize" failures on a first message. Adjusting cold-start tolerance is a
 * one-line change here.
 */
const INITIALIZE_HANDSHAKE = {
  /** Per-attempt timeout. Raised from 10s so a slow-but-healthy server connects. */
  timeoutMs: 30_000,
  /** Total attempts: one initial try plus one retry. */
  attempts: 2,
  /** Base backoff between attempts; multiplied by the attempt number. */
  backoffMs: 500,
} as const;

/**
 * Startup budget for establishing or resuming a Codex thread after the app-server
 * is initialized. Newer Codex builds can spend longer here while loading session
 * state. Turn execution follows native completion and process failures.
 */
const THREAD_HANDSHAKE_TIMEOUT_MS = 30_000;

/**
 * How long an exit waits for the app-server's stdout to end. The pipe ends as soon as the exited
 * process's last bytes are read, unless a process it spawned inherited the pipe and keeps it open.
 */
const EXIT_OUTPUT_DRAIN_TIMEOUT_MS = 2_000;

/** Maximum non-benign stderr lines retained for app-server diagnostics. */
const STDERR_TAIL_MAX_LINES = 50;
/** Maximum UTF-8 bytes retained across non-benign stderr diagnostics. */
const STDERR_TAIL_MAX_BYTES = 16 * 1024;
/** Maximum code points retained for protocol identifiers in diagnostics. */
const MAX_PROTOCOL_IDENTIFIER_LENGTH = 256;
const backgroundTerminalTerminateResponse = z.object({ terminated: z.boolean() });

/** Bounds an untrusted protocol identifier before retaining it in diagnostics. */
/** Codex's messages for a steer whose turn already ended or was replaced (`turn_processor.rs`). */
const CODEX_STEER_TURN_GONE = [/^no active turn to steer/, /^expected active turn id /];

function codexSteerRejection(message: string): TurnSteerOutcome {
  const reason = CODEX_STEER_TURN_GONE.some((pattern) => pattern.test(message)) ? "turn_not_running" : "provider";
  return { outcome: "rejected", reason, detail: message };
}

function boundProtocolIdentifier(value: string): string {
  let bounded = "";
  let length = 0;
  for (const character of value) {
    if (length >= MAX_PROTOCOL_IDENTIFIER_LENGTH) break;
    bounded += character;
    length += 1;
  }
  return bounded;
}

/** Decoded child-process exit details used in user-facing and structured diagnostics. */
interface ExitDiagnostics {
  /** Raw exit code reported by Node. */
  rawCode: number | null;
  /** Signal reported by Node. */
  signal: string | null;
  /** Signed int32 representation for unsigned Windows-style exit codes. */
  signedInt32?: number;
  /** Hex representation for numeric exit codes. */
  hexCode?: string;
}

/** Bounded, payload-free context captured at an unexpected app-server exit. */
export interface CodexTransportBreadcrumb {
  /** Failure boundary that produced this snapshot. */
  readonly cause: "unexpected_exit";
  /** Child PID when Node exposed one. */
  readonly pid: number | null;
  /** Latest server-initiated request ID, when one was waiting. */
  readonly activeRequestId: number | null;
  /** Latest Codex turn ID observed for this process, when available. */
  readonly activeTurnId: string | null;
  /** Last inbound protocol method and wall-clock timestamp. */
  readonly lastActivity: Readonly<{ method: string; timestamp: number }> | null;
  /** Raw child exit code and signal. */
  readonly exit: Readonly<{ code: number | null; signal: string | null }>;
  /** Bounded, non-benign stderr tail. */
  readonly stderrTail: readonly string[];
}

/** Retains a bounded tail of non-benign stderr lines for Codex crash diagnostics. */
class StderrTail {
  private readonly lines: string[] = [];
  private totalBytes = 0;

  add(line: string): void {
    const boundedLine = this.boundLine(line);
    const bytes = Buffer.byteLength(boundedLine, "utf8");
    this.lines.push(boundedLine);
    this.totalBytes += bytes;
    this.evict();
  }

  latest(): string | null {
    return this.lines.at(-1) ?? null;
  }

  snapshot(): string[] {
    return [...this.lines];
  }

  private evict(): void {
    // The `lines.length > 1` floor is safe: boundLine caps any single line at
    // STDERR_TAIL_MAX_BYTES on insertion, so total retention never exceeds
    // max(STDERR_TAIL_MAX_BYTES, one bounded line).
    while (
      this.lines.length > STDERR_TAIL_MAX_LINES
      || (this.totalBytes > STDERR_TAIL_MAX_BYTES && this.lines.length > 1)
    ) {
      const removed = this.lines.shift();
      if (removed != null) this.totalBytes -= Buffer.byteLength(removed, "utf8");
    }
  }

  private boundLine(line: string): string {
    if (Buffer.byteLength(line, "utf8") <= STDERR_TAIL_MAX_BYTES) {
      return line;
    }

    let bytes = 0;
    let out = "";
    for (const char of line) {
      const next = Buffer.byteLength(char, "utf8");
      if (bytes + next > STDERR_TAIL_MAX_BYTES) break;
      out += char;
      bytes += next;
    }
    return out;
  }
}

/**
 * Minimal RPC surface needed to run the `initialize` step. Lets the handshake
 * be unit-tested against a fake client without spawning a real `codex` CLI.
 */
export interface InitializeCapableRpc {
  sendRequest<TParams, TResult>(method: string, params: TParams, timeoutMs?: number): Promise<TResult>;
}

/**
 * Runs the JSON-RPC `initialize` step with cold-start tolerance: a raised
 * per-attempt timeout and one retry with linear backoff. If every attempt
 * fails, the most recent non-benign stderr line (when present) is folded into
 * the thrown error so the chat banner shows the real cause (e.g. "not
 * authenticated", "unsupported version") rather than a bare timeout.
 *
 * Exported for unit testing; the live code wraps it with the real RPC client.
 *
 * @throws When all attempts fail. The message includes the classified stderr reason when one was seen.
 */
export async function performInitialize(args: {
  rpc: InitializeCapableRpc;
  timeoutMs: number;
  attempts: number;
  backoffMs: number;
  getLastStderr: () => string | null;
  sleep?: (ms: number) => Promise<void>;
}): Promise<void> {
  const { rpc, timeoutMs, attempts, backoffMs, getLastStderr } = args;
  const sleep = args.sleep ?? ((ms: number) => runBoundary(Effect.sleep(ms)));

  let lastErr: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await rpc.sendRequest(
        "initialize",
        {
          clientInfo: { name: "mcode", version: "1.0.0" },
          capabilities: { experimentalApi: true },
        },
        timeoutMs,
      );
      // Surface cold-start recovery so the field can tell "slow but healthy"
      // (succeeded on a later attempt) apart from "fast and healthy".
      if (attempt > 1) {
        logger.info("Codex initialize succeeded after retry", { attempt, attempts });
      }
      return;
    } catch (err) {
      lastErr = err;
      logger.warn("Codex initialize attempt failed", { attempt, attempts, error: String(err) });
      if (attempt < attempts) await sleep(backoffMs * attempt);
    }
  }

  throw enrichHandshakeError(lastErr, getLastStderr());
}

/** JSON-RPC / app-server codes that mean the stored thread or rollout is gone. */
const RECOVERABLE_RESUME_ERROR_CODES = new Set([
  "THREAD_NOT_FOUND",
  "ROLL_OUT_NOT_FOUND",
  "ROLLOUT_NOT_FOUND",
]);

/** Case-insensitive message phrases for stale thread/resume (not generic "not found"). */
const RECOVERABLE_RESUME_ERROR_PHRASES = [
  "no rollout found",
  "rollout not found",
  "thread not found",
  "no such thread",
  "unknown thread",
  "thread does not exist",
] as const;

const CHILD_THREAD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function parentMessageFromChildPreview(preview: unknown): string | undefined {
  if (typeof preview !== "string") return undefined;
  const message = preview.trim();
  if (!message) return undefined;
  if (!message.startsWith("Message Type:")) return message;
  const payload = message.match(/\r?\nPayload:\s*\r?\n([\s\S]*)$/i)?.[1]?.trim();
  return payload || undefined;
}

function parentMessageFromChildItems(items: ThreadItemsListResult["data"]): string | undefined {
  let fallbackMessage: string | undefined;
  for (const entry of items ?? []) {
    if (entry.item?.type !== "userMessage") continue;
    const message = entry.item.content
      ?.filter((part) => part.type === "text" && typeof part.text === "string")
      .map((part) => part.text)
      .join("");
    if (!message?.trim().startsWith("Message Type:")) {
      fallbackMessage ??= parentMessageFromChildPreview(message);
      continue;
    }
    const parentMessage = parentMessageFromChildPreview(message);
    if (parentMessage) return parentMessage;
  }
  return fallbackMessage;
}

/** Authoritative display identity and model configuration for a native sub-agent thread. */
export interface CodexChildThreadMetadata {
  identity?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  parentMessage?: string;
}

/**
 * Returns true when `thread/resume` failed because the stored Codex thread or
 * rollout is missing locally. The handshake should fall back to `thread/start`.
 */
export function isRecoverableCodexResumeError(error: unknown): boolean {
  if (typeof error === "object" && error !== null) {
    const record = error as { code?: unknown; type?: unknown };
    for (const key of ["code", "type"] as const) {
      const raw = record[key];
      if (typeof raw === "string" && RECOVERABLE_RESUME_ERROR_CODES.has(raw.toUpperCase())) {
        return true;
      }
    }
  }
  const message =
    typeof error === "object" && error !== null && "message" in error
    && typeof (error as { message?: unknown }).message === "string"
      ? (error as { message: string }).message
      : String(error);
  const lower = message.toLowerCase();
  return RECOVERABLE_RESUME_ERROR_PHRASES.some((phrase) => lower.includes(phrase));
}

/**
 * Appends the most recent classified stderr line to a handshake failure when
 * present, so auth/version/setup errors are legible instead of bare timeouts.
 */
export function enrichHandshakeError(err: unknown, stderr: string | null): Error {
  const base = err instanceof Error ? err.message : String(err);
  if (!stderr || base.includes(stderr)) {
    return err instanceof Error ? err : new Error(base);
  }
  const message = `${base} (codex app-server reported: ${stderr})`;
  // Keep the class: it is what tells a dropped handshake (retryable) from a refused one.
  return err instanceof CodexTransportError ? new CodexTransportError(message) : new Error(message);
}

/** Maximum code points of stderr excerpt embedded in the user-facing fatal message. */
const STDERR_EXCERPT_MAX_CHARS = 256;

/**
 * Bounds and sanitizes a stderr line for embedding in the user-facing fatal
 * message. Backticks are stripped because the web CLI error notice (`describeCliError`) extracts
 * backtick-quoted substrings as copyable commands, and child stderr can carry
 * agent-generated content. The full line stays in the structured log fields.
 */
function excerptForMessage(line: string): string {
  const stripped = line.replaceAll("`", "'");
  let codePoints = 0;
  let out = "";
  for (const char of stripped) {
    if (codePoints >= STDERR_EXCERPT_MAX_CHARS) {
      return out + "…";
    }
    out += char;
    codePoints += 1;
  }
  return out;
}

/** Decodes raw child-process exit metadata for crash diagnostics. */
function decodeExitDiagnostics(code: number | null, signal: string | null): ExitDiagnostics {
  if (code == null) {
    return { rawCode: code, signal };
  }
  return {
    rawCode: code,
    signal,
    signedInt32: code > 0x7fffffff ? code | 0 : undefined,
    hexCode: `0x${(code >>> 0).toString(16).padStart(8, "0")}`,
  };
}

/** Formats the unexpected-exit message shown to users and error banners. */
function formatUnexpectedExitMessage(exit: ExitDiagnostics, latestStderr: string | null): string {
  const parts = [
    `raw code=${exit.rawCode}`,
    `signal=${exit.signal}`,
    ...(exit.signedInt32 != null ? [`signed int32=${exit.signedInt32}`] : []),
    ...(exit.hexCode ? [`hex=${exit.hexCode}`] : []),
  ];
  const stderr = latestStderr
    ? `latest stderr: ${excerptForMessage(latestStderr)}`
    : "no stderr was captured";
  return `Codex app-server exited unexpectedly (${parts.join(", ")}; ${stderr})`;
}

/**
 * Boot-time cold-start warm-up: spawns a throwaway `codex app-server`, runs
 * `initialize`, and kills it. The first `initialize` on a cold machine pays
 * for paging the large Rust binary into the OS file cache plus a TLS/auth
 * round trip to chatgpt.com (~1.7s+, worse on slow networks); paying it at
 * app boot means the user's first real session starts warm.
 *
 * Fire-and-forget safe: never throws. `initialized` is true only when
 * `initialize` was acknowledged within the timeout. When the local app-server
 * supports it, `rateLimitsPayload` carries the `account/rateLimits/read`
 * snapshot for the provider-owned usage cache.
 */
export interface CodexAppServerWarmupResult {
  initialized: boolean;
  rateLimitsPayload?: unknown;
}

async function resolveWarmupCli(cliPath: string, budgetMs: number, signal?: AbortSignal): Promise<string | null> {
  if (NodePath.isAbsolute(cliPath)) return cliPath;
  if (budgetMs <= 0) return null;
  return runBoundary(Effect.scoped(Effect.gen(function* () {
    const discovery = Promise.resolve().then(() => which(cliPath)).catch(() => null);
    let cancel!: () => void;
    const cancelled = new Promise<null>((resolve) => { cancel = () => resolve(null); });
    yield* Effect.acquireRelease(Effect.sync(() => {
      const timer = setTimeout(cancel, budgetMs);
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
      return timer;
    }), (timer) => Effect.sync(() => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
    }));
    return yield* Effect.promise(() => Promise.race([discovery, cancelled]));
  })));
}

/** Starts a throwaway app-server process and reads an initial account limit snapshot. */
export async function warmCodexAppServer(
  cliPath: string,
  platform: NodeJS.Platform,
  open: ProviderProcessOpener,
  timeoutMs = 20_000,
  getSpawnEnv?: () => Record<string, string>,
  signal?: AbortSignal,
): Promise<CodexAppServerWarmupResult> {
  if (signal?.aborted) return { initialized: false };
  const deadline = performance.now() + Math.max(0, timeoutMs);
  const remainingBudgetMs = (): number => Math.max(0, deadline - performance.now());
  const resolvedCliPath = await resolveWarmupCli(cliPath, remainingBudgetMs(), signal);
  if (resolvedCliPath === null) return { initialized: false };
  if (signal?.aborted || remainingBudgetMs() <= 0) return { initialized: false };
  const needsShell =
    platform === "win32" && resolvedCliPath.toLowerCase().endsWith(".cmd");

  return runBoundary(Effect.callback<CodexAppServerWarmupResult>((resume) => {
    let settled = false;
    let initialized = false;
    let latestRateLimitsPayload: unknown;
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abortWarmup);
      session.stop();
    };
    const finish = (result: CodexAppServerWarmupResult) => {
      if (settled) return;
      settled = true;
      release();
      resume(Effect.succeed(result));
    };

    const abortWarmup = () => finish({ initialized, rateLimitsPayload: latestRateLimitsPayload });
    const timer = setTimeout(
      () => finish({ initialized, rateLimitsPayload: latestRateLimitsPayload }),
      remainingBudgetMs(),
    );
    let buffer = "";
    const onStdout = (chunk: string) => {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line) as {
            id?: number;
            method?: string;
            params?: unknown;
            result?: unknown;
          };
          if (msg.method === "account/rateLimits/updated") {
            latestRateLimitsPayload = msg.params;
            continue;
          }
          if (msg.id === 1) {
            initialized = true;
            logger.info("Codex app-server warm-up completed", { cliPath });
            session.write(JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} }) + "\n");
            session.write(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 2,
                method: "account/rateLimits/read",
                params: {},
              }) + "\n",
            );
            return;
          }
          if (msg.id === 2) {
            finish({ initialized: true, rateLimitsPayload: msg.result ?? latestRateLimitsPayload });
            return;
          }
        } catch {
          // ignore non-JSON output
        }
      }
    };

    let session: ReturnType<ProviderProcessOpener>;
    try {
      session = open({
        command: resolvedCliPath, args: ["app-server"], shell: needsShell,
        env: getSpawnEnv ? getSpawnEnv() : flattenProcessEnvironment(process.env),
        timeout: remainingBudgetMs(),
      }, {
        onStdout,
        onStdinError: (message) => logger.warn("Codex app-server stdin error during warm-up", { error: message }),
      });
    } catch {
      clearTimeout(timer);
      resume(Effect.succeed({ initialized: false }));
      return;
    }
    void session.exited.then(() => finish({ initialized, rateLimitsPayload: latestRateLimitsPayload }));
    signal?.addEventListener("abort", abortWarmup, { once: true });
    if (signal?.aborted) abortWarmup();
    else session.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          clientInfo: { name: "mcode", version: "1.0.0" },
          capabilities: { experimentalApi: true },
        },
      }) + "\n",
    );
    return Effect.sync(release);
  }));
}

/**
 * Manages the lifecycle of a `codex app-server` child process.
 *
 * Emits:
 * - `notification(data: unknown)` - JSON-RPC notification forwarded from the RPC client
 * - `activity()` - a server-initiated request arrived
 * - `fatal(error: string)` - unrecoverable error from stderr, unexpected exit, or spawn failure;
 *   {@link CodexAppServer.lastFatalKind} says whether a new app-server could get past it
 * - `exit(code: number | null, signal: string | null)` - child process exit
 */
export class CodexAppServer extends NodeEvents.EventEmitter {
  /** `true` after spawn, `false` after exit or kill. */
  private _isAlive = false;
  /** Whether the child process is currently alive. */
  public get isAlive(): boolean { return this._isAlive; }

  /** Thread ID assigned after a successful `thread/start` or `thread/resume`. */
  private _threadId: string | null = null;
  /** Thread ID assigned after a successful `thread/start` or `thread/resume`. */
  public get threadId(): string | null { return this._threadId; }

  /** `true` when a `thread/resume` was attempted but failed, forcing a fresh `thread/start`. */
  private _resumeFailed = false;
  /** Whether the session lost context because `thread/resume` failed. */
  public get resumeFailed(): boolean { return this._resumeFailed; }

  /** The CLI path used to spawn the process, for stale-path detection. */
  public readonly cliPath: string;

  private rpc!: CodexRpcClient;
  private child!: CodexAppServerProcess;
  private killRequested = false;
  /** Kept apart from the RPC client so a pause requested before {@link start} still applies. */
  private outputPaused = false;
  /** Set by {@link releaseOutput}; later pauses are ignored. */
  private outputReleased = false;
  /** Shared in-flight teardown so concurrent `kill()` callers await the same work. */
  private teardownPromise: Promise<void> | null = null;
  private processScope: Scope.Closeable | undefined;
  private interruptOnKill = true;

  /** Bounded non-benign stderr tail shared by handshake and exit diagnostics. */
  private readonly stderrTail = new StderrTail();
  /** Most recent immutable crash context, available without changing fatal listener arity. */
  private _lastTransportBreadcrumb: CodexTransportBreadcrumb | null = null;
  private _lastFatalKind: TurnFailureKind = "fatal";
  /** Whether the most recent `fatal` event could clear on a fresh app-server, read by its listeners. */
  public get lastFatalKind(): TurnFailureKind {
    return this._lastFatalKind;
  }
  /** Most recent immutable crash context, if the child exited unexpectedly. */
  public get lastTransportBreadcrumb(): CodexTransportBreadcrumb | null {
    return this._lastTransportBreadcrumb;
  }

  /** Captured child ownership used by the session runtime's verified teardown. */
  public get pid(): number | undefined {
    return this.child?.pid;
  }
  private activeRequestId: number | null = null;
  private activeTurnId: string | null = null;
  private lastActivity: { method: string; timestamp: number } | null = null;

  private readonly options: CodexAppServerOptions;
  private readonly instructionContext: Record<string, AdditionalContextEntry>;

  /**
   * Creates a new CodexAppServer instance. Call `start()` to spawn the process.
   *
   * @param options - Configuration for the child process and handshake sequence.
   */
  constructor(options: CodexAppServerOptions) {
    super();
    this.options = options;
    this.instructionContext = Object.fromEntries((options.instructionSections ?? []).map((section) => [
      section.key, { value: section.text, kind: "application" },
    ]));
    this.cliPath = options.cliPath;
  }

  /**
   * Spawns `codex app-server` and runs the full handshake sequence.
   *
   * Wires stderr and exit handlers before the handshake begins. If any
   * handshake step fails, the child
   * process is killed and the error is re-thrown to the caller.
   *
   * @throws When spawn fails or a required handshake RPC returns an error.
   */
  async start(): Promise<void> {
    this._lastTransportBreadcrumb = null;
    const scope = this.options.scope ? Scope.forkUnsafe(this.options.scope) : Scope.makeUnsafe();
    this.processScope = scope;
    let disposeStderr: (() => void) | undefined;
    const acquisition = Effect.gen({ self: this }, function* () {
      const command = yield* Effect.tryPromise({
        try: () => resolveCodexAppServerCommand(this.options.cliPath, this.options.platform),
        catch: (cause) => new AppServerStartFailed({ cause }),
      });
      const child = yield* Effect.acquireRelease(
        Effect.try({
          try: () => {
            const configArgs = (this.options.configOverrides ?? []).flatMap((override) => ["-c", override]);
            const options = {
              shell: command.needsShell,
              cwd: this.options.workingDirectory,
              env: this.options.getSpawnEnv ? this.options.getSpawnEnv() : flattenProcessEnvironment(process.env),
            };
            if (!this.options.processLauncher && process.env.NODE_ENV === "development" && process.env.MCODE_PROVIDER_REPLAY_MODE === "replay") {
              throw new Error("ReplayLaunchForbidden: Codex requires the recorded process port");
            }
            this.child = this.options.processLauncher
              ? this.options.processLauncher(command.cliPath, ["app-server", ...configArgs], options)
              : NodeChildProcess.spawn(command.cliPath, ["app-server", ...configArgs], {
                ...options, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
              });
            return this.child;
          },
          catch: (cause) => new AppServerStartFailed({ cause }),
        }),
        () => Effect.promise(async () => {
          try {
            await this.performKill(this.interruptOnKill);
          } finally {
            disposeStderr?.();
          }
        }),
      );
      yield* Effect.tryPromise({
        try: async () => {
          const spawnError = await waitForCodexAppServerSpawn(child);
          if (spawnError) {
            const message = `Failed to spawn codex app-server: ${spawnError.message}`;
            this.emitFatal(message, "fatal");
            throw new Error(message);
          }
          this._isAlive = true;
          if (this.options.processAttachment && child.pid) {
            this.options.processAttachment.attach(child.pid, "Mcode Agent: Codex");
          }
          this.rpc = new CodexRpcClient(child.stdin, child.stdout);
          if (this.outputPaused) this.rpc.pauseReading();
          this.wireRpc();
          disposeStderr = this.wireStderr();
          this.wireExit();
          try {
            await this.runHandshake();
          } catch (error) {
            throw enrichHandshakeError(error, this.stderrTail.latest());
          }
        },
        catch: (cause) => new AppServerStartFailed({ cause }),
      });
    }).pipe(Scope.provide(scope));
    const result = await runBoundary(Effect.result(acquisition));
    if (Result.isFailure(result)) {
      await this.kill();
      throw result.failure.cause;
    }
  }
  private wireRpc(): void {
    this.rpc.setNotificationHandler((notification) => {
      const handled = this.handleNotification(notification);
      if (handled instanceof Promise) return handled.finally(() => { this.emit("outputProcessed"); });
      this.emit("outputProcessed");
    });
    this.rpc.on("error", (error: unknown) => {
      this.emitFatal(error instanceof Error ? error.message : String(error), "fatal");
    });
    this.rpc.on("serverRequest", (request) => this.handleServerRequest(request));
  }

  private handleNotification(notification: unknown): void | Promise<void> {
    const parsed = parseCodexNotification(notification);
    if (!parsed) {
      return this.publishProjectedNotification(undefined);
    }
    const message = parsed as { method: string; params?: Record<string, unknown> };
    const method = message.method ?? "";
    const diagnosticMethod = boundProtocolIdentifier(method);
    this.lastActivity = { method: diagnosticMethod, timestamp: Date.now() };
    if (method === "account/rateLimits/updated" || method === "account/updated") {
      this.emit("activity");
      return this.publishProjectedNotification(parsed);
    }
    if (this.handleThreadStartedNotification(message.params, method, diagnosticMethod)) return;
    this.trackTurnNotification(message.params, method);
    if (method === "item/completed") this.restoreInstructionsAfterCompaction(message.params);
    if (method === "serverRequest/resolved") {
      void this.options.questionResolved?.(message.params).catch(() => logger.warn("Codex question resolution was not recorded"));
    }
    const ignoredReason = codexIgnoredNotificationReason(method);
    if (ignoredReason) {
      this.emit("activity");
      logger.debug("Codex notification disposition", { method: diagnosticMethod, kind: "ignored-with-reason", reason: ignoredReason });
      return;
    }
    return this.publishProjectedNotification(parsed);
  }

  private notificationProjection: ((notification: CodexNotification | undefined) => void | Promise<void>) | undefined;

  private publishProjectedNotification(notification: CodexNotification | undefined): void | Promise<void> {
    const publish = () => {
      if (notification) this.emit("notification", notification);
      else this.emit("invalidNotification");
    };
    const projection = this.notificationProjection?.(notification);
    if (projection instanceof Promise) {
      return projection.then(() => {
        // kill() stops waiting for a projection at the drain deadline, so a write that finishes later belongs to a torn-down server.
        if (!this.outputEnded) publish();
      });
    }
    publish();
  }

  /** True once the RPC output drain expired or the client was disposed; a projection that outlives it publishes nothing. */
  get outputEnded(): boolean {
    return this.rpc?.outputEnded ?? false;
  }

  /** Projects artifact-backed events before native lifecycle listeners observe completion. */
  setNotificationProjection(handler: (notification: CodexNotification | undefined) => void | Promise<void>): void {
    this.notificationProjection = handler;
  }

  /** Waits for received notifications before a caller waits for their canonical events. */
  async waitForNotifications(): Promise<void> {
    await this.rpc?.waitForNotifications();
  }

  private restoreInstructionsAfterCompaction(params: Record<string, unknown> | undefined): void {
    if (params?.threadId !== this.threadId) return;
    const item = params.item;
    if (typeof item !== "object" || item === null || !("type" in item) || item.type !== "contextCompaction") return;
    const threadId = this.threadId;
    if (!threadId || Object.keys(this.instructionContext).length === 0) return;
    // Codex drops context messages on compaction but still deduplicates the unchanged turn/start entries.
    const items: ThreadInjectItemsParams["items"] = Object.entries(this.instructionContext).map(([key, entry]) => ({
      type: "message",
      role: "developer",
      content: [{ type: "input_text", text: `<${key}>${entry.value}</${key}>` }],
    }));
    void this.rpc.sendRequest<ThreadInjectItemsParams, ThreadInjectItemsResult>(
      "thread/inject_items", { threadId, items }, 10_000,
    ).catch((error) => {
      logger.warn("Codex instruction restore after compaction failed", { threadId, error: String(error) });
    });
  }

  private handleThreadStartedNotification(
    params: Record<string, unknown> | undefined,
    method: string,
    diagnosticMethod: string,
  ): boolean {
    if (method !== "thread/started") return false;
    const threadStarted = codexThreadStartedNotification(params);
    this.rotateThreadIdFromNotification(threadStarted);
    this.emit("activity");
    logger.debug("Codex notification disposition", { method: diagnosticMethod, kind: "state-only", reason: "native-state" });
    return true;
  }

  private rotateThreadIdFromNotification(threadStarted: CodexThreadStartedNotification): void {
    if (!threadStarted.threadId || !shouldRotateCodexThreadId(this._threadId, threadStarted.parentThreadId, threadStarted.threadId)) return;
    logger.info("Codex thread ID rotated via thread/started", { old: this._threadId, new: threadStarted.threadId });
    this._threadId = threadStarted.threadId;
    this.emit("threadIdChanged", threadStarted.threadId);
  }

  private trackTurnNotification(params: Record<string, unknown> | undefined, method: string): void {
    if (method === "turn/completed") {
      this.activeTurnId = null;
      return;
    }
    if (method !== "turn/started") return;
    const turn = params?.turn as { id?: string } | undefined;
    const turnId = turn?.id ?? (typeof params?.turnId === "string" ? params.turnId : undefined);
    if (turnId) this.activeTurnId = boundProtocolIdentifier(turnId);
  }

  private handleServerRequest(msg: unknown): void {
    const request = msg as { id?: number; method?: string; params?: Record<string, unknown> };
    this.lastActivity = { method: typeof request.method === "string" ? boundProtocolIdentifier(request.method) : "", timestamp: Date.now() };
    this.activeRequestId = typeof request.id === "number" ? request.id : null;
    this.emit("activity");
    void routeCodexServerRequest({
      msg: request,
      approvalPolicy: this.options.approvalPolicy,
      approvalHandler: this.options.approvalHandler,
      sendResponse: (id, result) => this.rpc.sendResponse(id, result),
      questionHandler: this.options.questionHandler,
      cancelRequest: id => this.rpc.sendRequestCancelled(id),
    }).catch(() => {
      this.emitFatal("Could not deliver the approval response", "retryable");
    }).finally(() => {
      if (this.activeRequestId === request.id) this.activeRequestId = null;
    });
  }

  /**
   * Gracefully stops the child process.
   *
   * Sends a best-effort `turn/interrupt`, terminates the process, reads its
   * remaining output, then disposes the RPC client. On Windows uses
   * `taskkill /T /F`; on other platforms sends SIGTERM then SIGKILL after 3 seconds.
   *
   * @param options.interruptActiveTurn - Pass `false` when the turn's interrupt already went
   *   unanswered, so termination starts without another wait of up to 3 seconds.
   */
  async kill(options: { interruptActiveTurn?: boolean } = {}): Promise<void> {
    if (this.teardownPromise) return this.teardownPromise;
    this.killRequested = true;
    this.interruptOnKill = options.interruptActiveTurn ?? true;
    this.teardownPromise = this.processScope
      ? runBoundary(Scope.close(this.processScope, Exit.void))
      : this.performKill(this.interruptOnKill);
    try {
      await this.teardownPromise;
    } finally {
      this.processScope = undefined;
      this.teardownPromise = null;
    }
  }

  /**
   * Runs interrupt, process termination, and RPC dispose once per server instance. The pipe is read
   * to its end before dispose, so the kill resolves only when no more output can arrive: the
   * interrupt's late output and real `turn/completed` reach listeners before the caller ends the turn.
   */
  private async performKill(interruptActiveTurn: boolean): Promise<void> {
    if (interruptActiveTurn) await this.interruptActiveThread();
    await this.terminateChild();
    await this.rpc?.readRemainingOutput(EXIT_OUTPUT_DRAIN_TIMEOUT_MS);
    this.rpc?.dispose();
    this._isAlive = false;
  }

  private async interruptActiveThread(): Promise<void> {
    const threadId = this.threadId;
    if (!this.rpc || !threadId) return;
    try {
      await this.rpc.sendRequest("turn/interrupt", { threadId }, 3000);
    } catch {
      // The process may have already stopped before the best-effort interrupt arrives.
    }
  }

  private async terminateChild(): Promise<void> {
    if (!this.child) return;
    if (this.child.terminate) {
      await this.child.terminate();
      return;
    }
    if (this.options.platform === "win32") {
      await this.terminateWindowsChild(this.child);
      return;
    }
    await this.terminatePosixChild(this.child);
  }

  private async terminateWindowsChild(child: CodexAppServerProcess): Promise<void> {
    if (child.pid == null) {
      child.kill("SIGTERM");
      return;
    }
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    try {
      await promisify(execFile)("taskkill", ["/T", "/F", "/PID", String(child.pid)], { windowsHide: true, timeout: 5_000 });
    } catch {
      // taskkill fails when the child already exited.
    }
  }

  private async terminatePosixChild(child: CodexAppServerProcess): Promise<void> {
    if (child.exitCode != null || child.signalCode != null) return;
    const exited = await runBoundary(Effect.callback<boolean>((resume) => {
      const onExit = () => resume(Effect.succeed(true));
      child.once("exit", onExit);
      child.kill("SIGTERM");
      return Effect.sync(() => { child.off("exit", onExit); });
    }).pipe(Effect.timeoutOrElse({ duration: 3000, orElse: () => Effect.succeed(false) })));
    if (!exited && this.isAlive) child.kill("SIGKILL");
  }

  /**
   * Sends a `turn/start` RPC to begin a new agent turn.
   * Returns the turn id from the RPC result when present; events stream via `notification`.
   *
   * @param input - Plain text message or structured input parts (text + images).
   * @param turnOptions - Optional per-turn overrides (model, effort, serviceTier).
   * @returns Codex turn id from the `turn/start` response, if the server returned one.
   * @throws When the RPC call fails or times out.
   */
  async sendTurn(
    input: string | TurnInputPart[],
    turnOptions?: CodexTurnOptions,
  ): Promise<string | null> {
    const threadId = this.threadId;
    if (!threadId) throw new Error("sendTurn called before thread was established");
    logger.debug("Codex turn/start sent", { threadId, model: turnOptions?.model });
    const params = createCodexTurnStartParams(threadId, input, turnOptions);
    if (Object.keys(this.instructionContext).length > 0) {
      params.additionalContext = { ...params.additionalContext, ...this.instructionContext };
    }
    const result = await this.rpc.sendRequest<TurnStartParams, TurnStartResult>("turn/start", params, 60000);
    const turnId = result?.turnId ?? result?.turn?.id ?? null;
    this.recordStartedTurn(threadId, turnId);
    return turnId;
  }

  /**
   * Starts native context compaction with `thread/compact/start`.
   * Codex runs compaction as its own turn but answers the RPC with `{}`, so this
   * resolves with the turn id from that turn's `turn/started` notification.
   *
   * @returns Codex turn id of the compaction turn.
   * @throws When the RPC fails or no compaction turn starts within the timeout.
   */
  async startCompaction(): Promise<string> {
    const threadId = this.threadId;
    if (!threadId) throw new Error("startCompaction called before thread was established");
    return this.runScoped(Effect.scoped(Effect.gen({ self: this }, function* () {
      const stopWaiting = yield* Effect.acquireRelease(Effect.sync(() => new AbortController()),
        (controller) => Effect.sync(() => controller.abort()));
      // Subscribe before sending because the response and `turn/started` race on the wire.
      const [turnId] = yield* Effect.tryPromise({ try: () => Promise.all([
        this.runScoped(this.nextMainTurnStartedId(threadId, stopWaiting.signal)),
        this.rpc.sendRequest<ThreadCompactStartParams, ThreadCompactStartResult>("thread/compact/start", { threadId }, 60000),
      ]), catch: (cause) => new AppServerStartFailed({ cause }) });
      logger.debug("Codex thread/compact/start acknowledged", { threadId, turnId: boundProtocolIdentifier(turnId) });
      return turnId;
    })));
  }

  private nextMainTurnStartedId(threadId: string, signal: AbortSignal): Effect.Effect<string, AppServerStartFailed> {
    return Effect.callback((resume) => {
      const finish = (): void => {
        clearTimeout(timeout);
        this.removeListener("notification", onNotification);
        signal.removeEventListener("abort", onAbort);
      };
      const onNotification = (notification: { method?: string; params?: Record<string, unknown> }): void => {
        if (notification.method !== "turn/started" || notification.params?.threadId !== threadId) return;
        const turnId = (notification.params.turn as { id?: unknown } | undefined)?.id;
        if (typeof turnId !== "string" || turnId.length === 0) return;
        finish();
        resume(Effect.succeed(turnId));
      };
      const onAbort = (): void => {
        finish();
        resume(Effect.fail(new AppServerStartFailed({ cause: new Error("Codex compaction wait stopped") })));
      };
      const timeout = setTimeout(() => {
        finish();
        resume(Effect.fail(new AppServerStartFailed({ cause: new Error("Codex compaction turn did not start") })));
      }, 60000);
      this.on("notification", onNotification);
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
      return Effect.sync(finish);
    });
  }

  private async runScoped<A>(program: Effect.Effect<A, AppServerStartFailed>): Promise<A> {
    const owned = this.processScope
      ? program.pipe(Effect.forkIn(this.processScope, { startImmediately: true }), Effect.flatMap(Fiber.join))
      : program;
    const result = await runBoundary(Effect.result(owned));
    if (Result.isFailure(result)) throw result.failure.cause;
    return result.success;
  }

  private recordStartedTurn(threadId: string, turnId: string | null): void {
    if (!turnId) return;
    const diagnosticTurnId = boundProtocolIdentifier(turnId);
    this.activeTurnId = diagnosticTurnId;
    logger.debug("Codex turn/start acknowledged", { threadId, turnId: diagnosticTurnId });
  }

  /** Reads authoritative child settings and its persisted parent message. */
  async getChildThreadMetadata(childThreadId: string): Promise<CodexChildThreadMetadata | null> {
    if (!CHILD_THREAD_ID_PATTERN.test(childThreadId)) return null;
    const [resume, read, items] = await Promise.allSettled([
      this.rpc.sendRequest<ThreadResumeParams, ThreadResumeResult>(
        "thread/resume",
        { threadId: childThreadId, excludeTurns: true },
        3_000,
      ),
      this.rpc.sendRequest<ThreadReadParams, ThreadReadResult>(
        "thread/read",
        { threadId: childThreadId, includeTurns: true },
        3_000,
      ),
      this.rpc.sendRequest<ThreadItemsListParams, ThreadItemsListResult>(
        "thread/items/list",
        { threadId: childThreadId, limit: 100, sortDirection: "asc" },
        10_000,
      ),
    ]);
    return this.childThreadMetadataFromResults(resume, read, items);
  }

  private childThreadMetadataFromResults(
    resume: PromiseSettledResult<ThreadResumeResult>,
    read: PromiseSettledResult<ThreadReadResult>,
    items: PromiseSettledResult<ThreadItemsListResult>,
  ): CodexChildThreadMetadata | null {
    if (resume.status === "rejected" && read.status === "rejected" && items.status === "rejected") throw resume.reason;
    return createMetadataFromChildThreadResults(
      fulfilledCodexResult(resume),
      fulfilledCodexResult(read),
      fulfilledCodexResult(items),
    );
  }

  /** Set the current native thread's display title when its id is known. */
  async setSessionTitle(name: string): Promise<void> {
    if (!this.threadId) return;
    await this.rpc.sendRequest<{ threadId: string; name: string }, Record<string, never>>(
      "thread/name/set", { threadId: this.threadId, name }, 10000,
    );
  }

  /** Set or update the native Codex thread goal. */
  async setGoal(objective: string): Promise<ThreadGoal> {
    return this.updateGoal({ objective, status: "active" });
  }

  /** Update native Codex goal metadata on the current thread. */
  async updateGoal(params: {
    objective?: string | null;
    status?: ThreadGoalStatus | null;
    tokenBudget?: number | null;
  }): Promise<ThreadGoal> {
    if (!this.threadId) {
      throw new Error("updateGoal called before thread was established");
    }
    const result = await this.rpc.sendRequest<ThreadGoalSetParams, ThreadGoalSetResult>(
      "thread/goal/set",
      {
        threadId: this.threadId,
        ...params,
      },
      10000,
    );
    return result.goal;
  }

  /** Read the native Codex goal for the current thread. */
  async getGoal(): Promise<ThreadGoal | null> {
    if (!this.threadId) {
      throw new Error("getGoal called before thread was established");
    }
    const result = await this.rpc.sendRequest<ThreadGoalGetParams, ThreadGoalGetResult>(
      "thread/goal/get",
      { threadId: this.threadId },
      10000,
    );
    return result.goal;
  }

  /** Clear the native Codex goal for the current thread. */
  async clearGoal(): Promise<boolean> {
    if (!this.threadId) {
      throw new Error("clearGoal called before thread was established");
    }
    const result = await this.rpc.sendRequest<ThreadGoalClearParams, ThreadGoalClearResult>(
      "thread/goal/clear",
      { threadId: this.threadId },
      10000,
    );
    return result.cleared;
  }

  /** Reads the current ChatGPT account rate-limit snapshot from the app-server. */
  async readRateLimits(): Promise<AccountRateLimitsReadResult> {
    if (!this._isAlive || !this.rpc) {
      throw new Error("readRateLimits called before codex app-server was ready");
    }
    return this.rpc.sendRequest<Record<string, never>, AccountRateLimitsReadResult>(
      "account/rateLimits/read",
      {},
      10000,
    );
  }

  /** Stops a running terminal on the currently attached native thread. */
  async terminateBackgroundTerminal(processId: string, onTerminated: () => void): Promise<boolean> {
    if (!this._isAlive || !this.rpc || !this._threadId) return false;
    return this.rpc.sendRequest(
      "thread/backgroundTerminals/terminate",
      { threadId: this._threadId, processId },
      1_000,
      (result) => {
        const { terminated } = backgroundTerminalTerminateResponse.parse(result);
        if (terminated) onTerminated();
        return terminated;
      },
    );
  }

  /**
   * Reads the native Codex skill catalog from an already-running app-server.
   * Callers own fallback behavior; this method never starts a process.
   */
  async listSkills(cwds?: string[], forceReload = false): Promise<SkillsListResult> {
    if (!this._isAlive || !this.rpc) {
      throw new Error("listSkills called before codex app-server was ready");
    }
    const params: SkillsListParams = {
      ...(cwds && cwds.length > 0 ? { cwds } : {}),
      ...(forceReload ? { forceReload } : {}),
    };
    return this.rpc.sendRequest<SkillsListParams, SkillsListResult>("skills/list", params, 10000);
  }

  /** Reads and validates the native model catalog from this connection. */
  async listModels(): Promise<import("@mcode/contracts/providers/models").ProviderModelInfo[]> {
    if (!this._isAlive || !this.rpc) throw new Error("Codex app-server is not ready");
    return listCodexModels(this.rpc);
  }

  /** Reads installed plugin summaries for the effective working-directory context. */
  async listPlugins(cwds?: string[]): Promise<PluginInstalledResult> {
    if (!this._isAlive || !this.rpc) {
      throw new Error("listPlugins called before codex app-server was ready");
    }
    const params: PluginInstalledParams = cwds && cwds.length > 0 ? { cwds } : {};
    // Available since the minimum supported Codex 0.135.0; avoids the remote discovery catalog.
    return this.rpc.sendRequest<PluginInstalledParams, PluginInstalledResult>("plugin/installed", params, 10000);
  }

  /** Reads plugin detail only when its list summary omits composer metadata. */
  async readPlugin(params: PluginReadParams): Promise<PluginReadResult> {
    if (!this._isAlive || !this.rpc) {
      throw new Error("readPlugin called before codex app-server was ready");
    }
    return this.rpc.sendRequest<PluginReadParams, PluginReadResult>("plugin/read", params, 2_000);
  }

  /** Reads effective Codex configuration for one working directory. */
  async readConfig(cwd?: string): Promise<ConfigReadResult> {
    if (!this._isAlive || !this.rpc) {
      throw new Error("readConfig called before codex app-server was ready");
    }
    return this.rpc.sendRequest<ConfigReadParams, ConfigReadResult>(
      "config/read",
      { includeLayers: false, ...(cwd ? { cwd } : {}) },
      10000,
    );
  }

  /**
   * Adds user input to the active main turn with `turn/steer`. Codex refuses it when
   * `expectedTurnId` is no longer the active turn, so a steer can never start a new one.
   */
  async steerTurn(expectedTurnId: string, clientUserMessageId: string, input: TurnInputPart[]): Promise<TurnSteerOutcome> {
    const threadId = this.threadId;
    if (!threadId) return { outcome: "rejected", reason: "turn_not_running", detail: "No Codex thread is open." };
    try {
      await this.rpc.sendRequest<TurnSteerParams, TurnSteerResult>("turn/steer", {
        threadId, expectedTurnId, clientUserMessageId, input,
      });
      return { outcome: "accepted" };
    } catch (error) {
      if (error instanceof CodexRpcResponseError) return codexSteerRejection(error.message);
      // A timeout or lost connection may come after Codex took the input.
      return { outcome: "unknown", detail: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * Makes the app-server wait while Mcode saves what it already sent. Requests still go out, but
   * their responses arrive after the output read before them.
   */
  pauseOutput(): void {
    if (this.outputReleased) return;
    this.outputPaused = true;
    this.rpc?.pauseReading();
  }

  /**
   * Reads the app-server's output freely from now on, dispatching what a pause held first. For
   * teardown, whose own waits would otherwise sit behind the paused output.
   */
  releaseOutput(): void {
    this.outputReleased = true;
    this.outputPaused = false;
    this.rpc?.releaseReading();
  }

  /** Reads the app-server's output again after {@link pauseOutput}. */
  resumeOutput(): void {
    this.outputPaused = false;
    this.rpc?.resumeReading();
  }

  /**
   * Best-effort interrupt for the in-flight turn without killing the app-server.
   * Used before starting a new turn so stale `turn/completed` waits cannot resolve early.
   */
  async interruptTurn(): Promise<void> {
    if (!this.threadId || !this.rpc) return;
    try {
      await this.rpc.sendRequest("turn/interrupt", { threadId: this.threadId }, 5000);
    } catch {
      // Non-fatal: first turn or idle session may have nothing to interrupt.
    }
  }

  /** Interrupts one exact main turn and waits for its terminal notification. */
  async interruptTurnAndDrain(nativeTurnId: string): Promise<void> {
    const nativeThreadId = this.threadId;
    if (!nativeThreadId || !this.rpc) {
      throw new Error("Main interruption requested before codex app-server was ready");
    }
    await this.interruptExactTurnAndDrain(
      nativeThreadId,
      nativeTurnId,
      MAIN_INTERRUPT_DRAIN_TIMEOUT_ERROR,
      true,
    );
  }

  /** Interrupt one exact native child turn without changing this app-server session. */
  async interruptChildTurn(nativeThreadId: string, nativeTurnId: string, signal?: AbortSignal): Promise<void> {
    if (!this.rpc) throw new Error("Child interruption requested before codex app-server was ready");
    await this.interruptExactTurnAndDrain(
      nativeThreadId,
      nativeTurnId,
      CHILD_INTERRUPT_DRAIN_TIMEOUT_ERROR,
      false,
      signal,
    );
  }

  private async interruptExactTurnAndDrain(
    nativeThreadId: string,
    nativeTurnId: string,
    timeoutError: string,
    acceptMissingThreadId = false,
    signal?: AbortSignal,
  ): Promise<void> {
    const rpc = this.rpc;
    if (!rpc) throw new Error("Codex interruption requested before app-server was ready");
    const program = Effect.scoped(Effect.gen({ self: this }, function* () {
      let onNotification: (notification: unknown) => void;
      const drain = yield* Effect.acquireRelease(
        Effect.sync(() => new Promise<void>((resolve) => {
          onNotification = (notification: unknown): void => {
            const message = notification as {
              method?: unknown;
              params?: { threadId?: unknown; turnId?: unknown; turn?: { id?: unknown } };
            };
            if (matchesInterruptedTurn(message, nativeThreadId, nativeTurnId, acceptMissingThreadId)) resolve();
          };
          // Register before the synchronous RPC write, which can immediately deliver completion.
          this.on("notification", onNotification);
        })),
        () => Effect.sync(() => { this.off("notification", onNotification); }),
      );
      yield* Effect.tryPromise({
        try: () => Promise.all([
          drain,
          rpc.sendRequest<TurnInterruptParams, TurnInterruptResult>(
            "turn/interrupt",
            { threadId: nativeThreadId, turnId: nativeTurnId },
            5_000,
          ),
        ]),
        catch: (cause) => new AppServerInterruptFailed({ cause }),
      }).pipe(Effect.timeoutOrElse({
        duration: INTERRUPT_DRAIN_TIMEOUT_MS,
        orElse: () => Effect.fail(new AppServerInterruptFailed({ cause: new Error(timeoutError) })),
      }));
    }));
    const owned = this.processScope
      ? program.pipe(Effect.forkIn(this.processScope, { startImmediately: true }), Effect.flatMap((fiber) =>
        Fiber.join(fiber).pipe(Effect.onInterrupt(() => Fiber.interrupt(fiber)))))
      : program;
    const cancellable = signal ? Effect.raceFirst(owned, Effect.callback<never>((resume) => {
      const abort = () => resume(Effect.interrupt);
      if (signal.aborted) { abort(); return; }
      signal.addEventListener("abort", abort, { once: true });
      return Effect.sync(() => signal.removeEventListener("abort", abort));
    })) : owned;
    const result = await runBoundary(Effect.result(cancellable));
    if (Result.isFailure(result)) throw result.failure.cause;
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  /** Attaches a readline interface to stderr and classifies each line. */
  private wireStderr(): () => void {
    const rl = NodeReadline.createInterface({ input: this.child.stderr! });

    rl.on("line", (raw: string) => {
      const line = raw.replace(ANSI_RE, "").trim();

      if (line === "") return;

      if (BENIGN_PATTERNS.some((p) => line.includes(p))) {
        logger.debug("Codex stderr (benign)", { line });
        return;
      }

      // Fatal classification applies only before a thread is established.
      // Once the session is live, stderr carries tool output and agent-generated
      // content; a build or curl that prints "ECONNRESET" must not kill the
      // whole app-server. Post-handshake transport failures surface via the
      // child exit event and RPC stream-close rejection instead.
      if (this._threadId === null) {
        for (const pattern of FATAL_PATTERNS) {
          if (line.includes(pattern)) {
            this.stderrTail.add(line);
            const msg = `Codex app-server fatal stderr: ${line}`;
            logger.error(msg, { cliPath: this.cliPath });
            // Every FATAL_PATTERNS entry is a network failure, which can clear.
            this.emitFatal(msg, "retryable");
            this.kill().catch((err: unknown) => {
              logger.error("CodexAppServer: kill after fatal stderr failed", { error: String(err) });
            });
            return;
          }
        }
      }

      // Record the most recent non-benign line so a handshake failure can name
      // the real cause. Tool output, Rust tracing, and agent-generated content
      // are often muxed onto stderr; warn-level logs were drowning useful signal
      // in the log, so the line itself stays at debug.
      this.stderrTail.add(line);
      logger.debug("Codex stderr", { line });
    });
    return () => rl.close();
  }

  private emitFatal(message: string, kind: TurnFailureKind): void {
    this._lastFatalKind = kind;
    this.emit("fatal", message);
  }

  /**
   * Wires the child process exit event to update state and emit events. Output the process wrote
   * before it exited, a final `turn/completed` included, dispatches first: exit listeners tear the
   * session down and report a failure, which must not overtake the events that preceded it.
   */
  private wireExit(): void {
    this.child.once("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      this._isAlive = false;
      const unexpected = !this.killRequested;
      void this.rpc.readRemainingOutput(EXIT_OUTPUT_DRAIN_TIMEOUT_MS).then(() => {
        this.emit("exit", code, signal);
        if (unexpected) this.reportUnexpectedExit(code, signal);
      });
    });
  }

  private reportUnexpectedExit(code: number | null, signal: NodeJS.Signals | null): void {
    const exit = decodeExitDiagnostics(code, signal);
    const stderrTail = this.stderrTail.snapshot();
    const latestStderr = this.stderrTail.latest();
    const msg = formatUnexpectedExitMessage(exit, latestStderr);
    const breadcrumb = Object.freeze({
      cause: "unexpected_exit" as const,
      pid: this.child.pid ?? null,
      activeRequestId: this.activeRequestId,
      activeTurnId: this.activeTurnId,
      lastActivity: this.lastActivity ? Object.freeze({ ...this.lastActivity }) : null,
      exit: Object.freeze({ code, signal }),
      stderrTail: Object.freeze(stderrTail),
    }) satisfies CodexTransportBreadcrumb;
    this._lastTransportBreadcrumb = breadcrumb;
    logger.error(msg, { cliPath: this.options.cliPath, exit, stderrTail, breadcrumb });
    // A crash says nothing about the request; a fresh app-server may well finish it.
    this.emitFatal(msg, "retryable");
  }

  /** Runs the JSON-RPC handshake sequence in order. */
  private async runHandshake(): Promise<void> {
    await performInitialize({
      rpc: this.rpc,
      timeoutMs: INITIALIZE_HANDSHAKE.timeoutMs,
      attempts: INITIALIZE_HANDSHAKE.attempts,
      backoffMs: INITIALIZE_HANDSHAKE.backoffMs,
      getLastStderr: () => this.stderrTail.latest(),
      sleep: (ms) => this.runScoped(Effect.sleep(ms)),
    });
    this.rpc.sendNotification("initialized", {});
    if (this.options.catalogOnly) return;
    await this.resumeCodexThread();
    if (!this.threadId) await this.startCodexThread();
  }


  private async resumeCodexThread(): Promise<void> {
    const resumeThreadId = this.options.resumeThreadId;
    if (!resumeThreadId) return;
    logger.info("Codex thread/resume attempted", { resumeThreadId });
    try {
      const result = await this.rpc.sendRequest<ThreadResumeParams, ThreadResumeResult>(
        "thread/resume",
        this.resumeThreadParams(resumeThreadId),
        THREAD_HANDSHAKE_TIMEOUT_MS,
      );
      this._threadId = codexThreadIdFromResponse(result) ?? null;
      logger.info("Codex thread resumed", { resumeThreadId, assignedThreadId: this.threadId });
    } catch (error) {
      const recoverable = isRecoverableCodexResumeError(error);
      logger.warn("Codex thread/resume failed", { resumeThreadId, error: String(error), recoverable });
      if (!recoverable) throw error;
      if (this.options.requireResume) {
        throw new SessionResumeUnavailableError("Codex could not resume the saved thread", { cause: error });
      }
      this._resumeFailed = true;
    }
  }

  private resumeThreadParams(resumeThreadId: string): ThreadResumeParams {
    const params: ThreadResumeParams = { threadId: resumeThreadId };
    if (this.options.model) params.model = this.options.model;
    if (this.options.sandbox) params.sandbox = this.options.sandbox;
    if (this.options.approvalPolicy) params.approvalPolicy = this.options.approvalPolicy;
    if (this.options.workingDirectory) params.cwd = this.options.workingDirectory;
    return params;
  }

  private async startCodexThread(): Promise<void> {
    await this.runScoped(Effect.scoped(Effect.gen({ self: this }, function* () {
      const tracker = yield* this.trackStartedCodexThread();
      const startResult = yield* Effect.tryPromise({ try: () => this.rpc.sendRequest<ThreadStartParams, ThreadStartResult>(
        "thread/start",
        this.startThreadParams(),
        THREAD_HANDSHAKE_TIMEOUT_MS,
      ), catch: (cause) => new AppServerStartFailed({ cause }) });
      logger.debug("Codex thread/start response", { result: startResult });
      this._threadId = codexThreadIdFromResponse(startResult) || (yield* Effect.promise(() => tracker.threadStarted));
      if (!this._threadId) {
        return yield* Effect.fail(new AppServerStartFailed({ cause: new Error("thread/start completed but no threadId received (response: " + JSON.stringify(startResult) + ")") }));
      }
      logger.info("Started Codex thread", { threadId: this.threadId });
    })));
  }

  private startThreadParams(): ThreadStartParams {
    const params: ThreadStartParams = {};
    if (this.options.workingDirectory) params.cwd = this.options.workingDirectory;
    if (this.options.model) params.model = this.options.model;
    if (this.options.sandbox) params.sandbox = this.options.sandbox;
    if (this.options.approvalPolicy) params.approvalPolicy = this.options.approvalPolicy;
    return params;
  }

  private trackStartedCodexThread(): Effect.Effect<{ threadStarted: Promise<string | null>; stop: () => void }, never, Scope.Scope> {
    return Effect.acquireRelease(Effect.sync(() => {
    let resolveThreadStarted!: (threadId: string | null) => void;
    const threadStarted = new Promise<string | null>((resolve) => { resolveThreadStarted = resolve; });
    const timeout = setTimeout(() => resolveThreadStarted(null), 3000);
    const capture = (notification: unknown): void => {
      const message = notification as { method?: string; params?: Record<string, unknown> };
      if (message.method !== "thread/started") return;
      logger.debug("Codex thread/started notification", { params: message.params });
      resolveThreadStarted(codexThreadIdFromStartedNotification(message.params));
    };
    this.rpc.on("notification", capture);
    return {
      threadStarted,
      stop: () => {
        clearTimeout(timeout);
        this.rpc.off("notification", capture);
      },
    };
    }), (tracker) => Effect.sync(tracker.stop));
  }

}
