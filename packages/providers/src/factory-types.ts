import type { Provider } from "@mcode/agent-model";
import type { Effect } from "effect";
import type { NativeAgentProvider, NativeApprovalReviewCapable, NativeCompletionCapable, NativeGoalCapable, NativeSessionEvictable, NativeTurnDiffSource } from "./native-provider.js";
import type { OpenCodeFailure } from "./private/opencode/opencode-provider.js";
import type { CopilotFailure } from "./private/copilot/copilot-provider.js";
import type { ClaudeQueryFailed } from "./private/claude/claude-process.js";
import type { ClaudeProvider } from "./private/claude/claude-provider.js";
import type { CodexProvider } from "./private/codex/codex-provider.js";
import type { ProviderOperationFailed } from "./provider-errors.js";
import type { ProviderCliFacts } from "@mcode/contracts/providers/provider-status";
import type { Settings } from "@mcode/contracts/models/settings";
import type { SkillInfo } from "@mcode/contracts/skills";
import type { StoredAttachment } from "@mcode/contracts/models/attachment";
import type { ProviderHostPorts } from "./host-ports.js";
import type { OpenCodeProcessScope } from "./private/opencode/opencode-server-pool.js";

/** Configuration validated by every inert Provider factory. */
export interface ProviderFactoryConfiguration {
  cliPath: string;
  idleSessionTtlMs: number;
}

/** Input accepted by each public Provider factory. */
export interface ProviderFactoryInput {
  configuration: ProviderFactoryConfiguration;
  host: ProviderHostPorts;
  claude?: ClaudeProviderPorts;
  codex?: CodexProviderPorts;
  cursor?: CursorProviderPorts;
  devin?: DevinProviderPorts;
  copilot?: CopilotProviderPorts;
  opencode?: OpenCodeProviderPorts;
}

/** Server-owned authorities required by the Claude Provider. */
export interface ClaudeProviderPorts {
  skills: {
    list(cwd: string, provider: "claude"): Promise<SkillInfo[]>;
  };
}

/** Exact canonical turn and delivery attempt that produced Claude events. */
export type ClaudeCanonicalEventRouting = import("./private/canonical-live-event-publisher.js").CanonicalLiveEventRouting;

/** Native Claude commands and synchronous metadata, setup and callbacks. */
export type NativeClaudeProviderBoundary = ProviderBoundary &
  Pick<NativeCompletionCapable<ClaudeQueryFailed>, "complete" | "on" | "listModes" | "supportsNativePlanQuestions" | "respondToPlanQuestions" | "bindPlanQuestions" | "clearCliVersionCache" | "subagentReporting" | "supportsCompletion" | "maxInputCharactersPerTurn" | "setSessionTitle"> &
  Pick<ClaudeProvider, "sendTurn" | "stopSession" | "discardSession" | "shutdown" | "steerTurn" | "setGoal" | "clearGoal" | "getGoal" | "getGoalLookup" | "runNativeGoalCommand" | "resolveApproval" | "listModels" | "getUsage" | "describeStatus" | "prepareImplement" | "stopBackgroundTask" | "waitForSessionExit" | "hasNativeGoalCommand" | "setNativeGoalMirror" | "clearNativeGoalMirror" | "setCanonicalTurnDeliveryFailureHandler" | "listPendingApprovals">;

/** Normalized launch data supplied by the server's CLI discovery authority. */
export interface CopilotProviderPorts {
  launch: {
    resolve(): Promise<{ cliPath: string; env: Record<string, string>; githubToken?: string }>;
    /** Reports resolver-owned version and install source without starting the SDK. */
    describeCli?(): Promise<ProviderCliFacts>;
    /** Clears resolver caches after a successful npm update. */
    clearCliVersionCache?(): void;
  };
}

/** Native Copilot commands returned directly by the public factory. */
export type NativeCopilotProviderBoundary = NativeCompletionCapable<CopilotFailure> & NativeSessionEvictable<CopilotFailure> & ProviderBoundary & {
  setCanonicalTurnDeliveryFailureHandler(handler: (routing: { threadId: string; turnId: string; executionId: string; deliveryAttempt: number }, error: Error) => Promise<void>): void;
  evictNonBusySessions(reason: string, isProtected?: (sessionId: string) => boolean): Effect.Effect<{ before: number; after: number; evicted: string[] }, CopilotFailure>;
};

/** Server-owned authorities required by the Codex Provider. */
export interface CodexProviderPorts {
  settings: {
    get(): { cliPath: string } | Promise<{ cliPath: string }>;
  };
  attachments: {
    persistGeneratedImageFromPath(threadId: string, sourcePath: string): StoredAttachment;
  };
  catalog: {
    listModels(): Promise<import("@mcode/contracts/providers/models").ProviderModelInfo[]>;
    currentSkills(cwd?: string): SkillInfo[];
    currentPrompts(): SkillInfo[];
    refreshCustomPrompts(): Promise<{ prompts: SkillInfo[] }>;
    shutdown(): Promise<void>;
  };
}

/** Server-owned authorities required by the Cursor Provider. */
export interface CursorProviderPorts {
  settings: {
    get(): Settings;
  };
  skills: {
    list(cwd: string, provider: "cursor"): Promise<SkillInfo[]>;
  };
}

/** Server-owned authorities required by the Devin Provider. */
export interface DevinProviderPorts {
  settings: {
    get(): Settings;
  };
}

/** Server-owned authorities required by the OpenCode Provider. */
export interface OpenCodeProviderPorts {
  settings: {
    get(): Settings;
  };
  processScope: {
    create(): OpenCodeProcessScope | null;
  };
}

/** Prepared Provider boundary returned without CLI inspection or process startup. */
export interface ProviderBoundary {
  readonly id: "claude" | "codex" | "copilot" | "cursor" | "devin" | "opencode";
  readonly descriptor: Provider;
}

/** Native Codex commands returned directly by the public factory. */
export type NativeCodexProviderBoundary = NativeApprovalReviewCapable<ProviderOperationFailed> & NativeGoalCapable<ProviderOperationFailed> & NativeSessionEvictable<ProviderOperationFailed> & NativeTurnDiffSource & ProviderBoundary &
  Pick<CodexProvider, "respondToPlanQuestions" | "supportsNativePlanQuestions" | "bindPlanQuestions" | "clearCliVersionCache" | "describeStatus" | "getUsage" | "listPendingApprovals" | "resolveApproval" | "steerTurn" | "interruptChildTurn" | "stopBackgroundTask" | "getGoalLookup" | "setCanonicalTurnDeliveryFailureHandler" | "waitForCanonicalTurnEvents" | "fenceCanonicalTurnEvents" | "retireCanonicalTurnEvents" | "warmUsageCache" | "shedMemoryPressure" | "setOutputTruncationMode">;

/** Usable Cursor Provider returned by its public factory. */
export type CursorProviderBoundary = NativeAgentProvider<ProviderOperationFailed> & NativeSessionEvictable<ProviderOperationFailed> & NativeTurnDiffSource & ProviderBoundary & {
  onSkillRegistryDebouncedInvalidation(): void;
};

/** Usable Devin Provider returned by its public factory. */
export type DevinProviderBoundary = NativeAgentProvider<ProviderOperationFailed> & NativeSessionEvictable<ProviderOperationFailed> & ProviderBoundary;

/** Usable OpenCode Provider returned by its public factory. */
export type OpenCodeProviderBoundary = NativeApprovalReviewCapable<OpenCodeFailure> & NativeSessionEvictable<OpenCodeFailure> & NativeTurnDiffSource & ProviderBoundary;
