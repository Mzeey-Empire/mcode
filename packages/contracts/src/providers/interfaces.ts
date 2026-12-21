import type { ApprovalReviewMode, DevinMode, InteractionMode, OrchestrationMode, PermissionMode } from "../models/enums.js";
import type { AttachmentMeta } from "../models/attachment.js";
import type { MessageMention } from "../models/mention.js";
import type { ReasoningLevel } from "../models/settings.js";

/**
 * Identifier for a supported AI provider.
 * "gemini" remains catalog-only until a server adapter ships.
 */
export type ProviderId = "claude" | "codex" | "gemini" | "copilot" | "cursor" | "opencode" | "devin";

/** Reported child evidence. childTranscript gates neutral child-thread observations on the server. */
export const SUBAGENT_REPORTING: Record<ProviderId, { childTranscript: boolean; childSteps: boolean } | null> = {
  codex: { childTranscript: true, childSteps: false },
  claude: { childTranscript: false, childSteps: true },
  devin: { childTranscript: false, childSteps: true },
  cursor: { childTranscript: false, childSteps: false },
  copilot: { childTranscript: true, childSteps: false },
  // Child steps are proven by packages/providers/src/private/opencode/__tests__/fixtures/task-subagent.captured.json.
  opencode: { childTranscript: false, childSteps: true },
  gemini: null,
};

/** Optional controls for one-shot utility completions. */
export interface CompletionOptions {
  /** Provider-specific reasoning effort for short utility tasks. */
  reasoningLevel?: ReasoningLevel;
}

/** Explicit provider file-tool start used to capture a mutation baseline without publishing narrative UI. */
export interface ProviderFileMutationStart {
  threadId: string;
  /** Exact dispatched attempt, when the provider can bind this private notification. */
  turnExecutionId?: string;
  /** Provider-bound retry ordinal for this private notification. */
  deliveryAttempt?: number;
  toolCallId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
}

/** Complete provider-native patch update, bound to Mcode's dispatched turn identity. */
export type ProviderTurnDiffUpdate = {
  turnId: string;
  turnExecutionId: string;
  deliveryAttempt: number;
  revision: number;
} & ({ state: "snapshot"; patch: string; nativeFidelity: "agent" } | { state: "indeterminate-empty" } | { state: "invalidated" } | { state: "rejected" });

/**
 * Per-Provider knobs that ride on a {@link TurnRequest}, keyed by {@link ProviderId}.
 * Generic call sites cannot reach into the wrong Provider's knobs because the
 * field type is selected by the request's `P` type parameter.
 */
export interface ProviderOptionsByProvider {
  /** Claude: the Haiku thinking toggle and Claude Code's Fast mode. */
  claude: { thinking?: boolean; fastMode?: boolean };
  /** Codex: request the OpenAI fast service tier. */
  codex: { fastMode?: boolean };
  /** Copilot uses standard per-turn controls and native discovery. */
  copilot: Record<string, never>;
  /** Devin: native session mode applied via `session/set_config_option`. */
  devin: { mode?: DevinMode };
  cursor: Record<string, never>;
  gemini: Record<string, never>;
  opencode: Record<string, never>;
}

/**
 * The per-Turn value object supplied when dispatching provider work.
 * `P` selects the Provider-specific `providerOptions` shape.
 *
 * Top-level fields are generic per-Turn inputs and knobs the user may change
 * between Turns. Provider-specific knobs live only in `providerOptions`.
 */
export interface TurnRequest<P extends ProviderId = ProviderId> {
  /** Mcode-owned canonical identifier for this logical turn. */
  turnId: string;
  /** Mcode-owned identity for this logical turn. */
  turnExecutionId: string;
  /** Monotonic dispatch attempt for canonical provider event identity. */
  deliveryAttempt?: number;
  /** SDK session name, currently `mcode-${threadId}`. */
  sessionId: string;
  /** Workspace that owns the thread and any visible-browser automation scope. */
  workspaceId: string;
  /** Owning thread id. */
  threadId: string;
  /** User input text (already wire-wrapped by the orchestrator when needed). */
  message: string;
  /** Selected composer mentions with JS string-offset ranges in `message`. */
  mentions?: MessageMention[];
  attachments?: AttachmentMeta[];
  /** Working directory: the thread's effective worktree or workspace path. */
  cwd: string;
  model: string;
  permissionMode: PermissionMode;
  /** Resolved once for this dispatch attempt before provider delivery begins. */
  approvalReviewMode: ApprovalReviewMode;
  /** Per-Turn interaction state. Plan suppresses Cursor's native auto-answer. */
  interactionMode: InteractionMode;
  /** Planning classification and Mcode plan file, supplied by turn admission. */
  planTurn?: { kind: "questions" | "planning" | "revise"; planFilePath: string | null };
  /** Requests provider-native proactive delegation without changing reasoning effort. */
  orchestrationMode?: OrchestrationMode;
  reasoningLevel?: ReasoningLevel;
  /**
   * SDK session id to resume from. When defined the Provider resumes that
   * session; when undefined it starts fresh. Replaces the previous
   * `setSdkSessionId(...)` + `resume: true` two-step dance.
   */
  resumeFrom?: string;
  /**
   * The turn must continue the session named by `resumeFrom`. When that session
   * cannot be resumed the adapter fails the turn with `session_resume_unavailable`
   * instead of starting a fresh session, so the caller decides how to recover.
   */
  resumeRequired?: boolean;
  /** Provider-specific knobs, walled off by `P`. Required; empty-knob Providers pass `{}`. */
  providerOptions: ProviderOptionsByProvider[P];
}

/** One message to add to the running turn. `steerId` is Mcode's client id for the input. */
export interface TurnSteerInput {
  /** Provider session that owns the running turn, as in {@link TurnRequest.sessionId}. */
  sessionId: string;
  threadId: string;
  /** The execution Mcode believes is running. Adapters refuse a mismatch before sending. */
  turnExecutionId: string;
  /** Mcode's operation identity, passed to providers that accept a client id for the input. */
  steerId: string;
  /** Text to add. Mentioned file contents are already appended for providers without native mentions. */
  message: string;
  /** Validated mentions with ranges in `message`, as in {@link TurnRequest.mentions}. */
  mentions?: readonly MessageMention[];
}

/**
 * How a provider answered a steer. `rejected` means the provider never took the
 * input; `unknown` means the request went out and no answer came back.
 */
export type TurnSteerOutcome =
  | { outcome: "accepted" }
  | { outcome: "rejected"; reason: "turn_not_running" | "provider"; detail: string }
  | { outcome: "unknown"; detail: string };

/** A provider-owned plan file tied to one session by its own event. Never sent to clients. */
export interface NativePlanFileRef {
  path: string;
  sessionId: string;
  /** Plan root a Claude file was proved under, so a later process can validate it without session state. Other providers derive it from their session. */
  root?: string;
  sha256: string;
}

/** Complete plan markdown captured at the provider boundary. */
export interface PlanCapture {
  threadId: string;
  markdown: string;
  source: "native" | "fence";
  nativePlanFile?: NativePlanFileRef;
}

/** Provider-neutral result of inspecting automatic approval review support. */
export interface ApprovalReviewSupport {
  status: "available" | "required" | "unavailable";
  supportedModes: readonly ApprovalReviewMode[];
  /** Stable provider-neutral reason for this result. */
  reason: string;
  /** The initial implementation changes only the turn being dispatched. */
  liveChangeScope: "turn" | "none";
}
