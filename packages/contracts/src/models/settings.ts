import { z } from "zod";
import { InteractionModeSchema, PermissionModeSchema } from "./enums.js";
import { lazySchema } from "../utils/lazySchema.js";
import {
  TERMINAL_SETTINGS_SCHEMA_VERSION,
  TerminalAccessibilitySettingsSchema,
  TerminalBehaviorSettingsSchema,
  TerminalPresentationSettingsSchema,
  TerminalSettingsSchema,
  getDefaultTerminalSettingsDocument,
} from "./terminal-settings.js";

// ---------------------------------------------------------------------------
// Enum schemas
// ---------------------------------------------------------------------------

/** UI theme preference. */
export const ThemeSchema = z.enum(["system", "dark", "light"]);
/** UI theme preference value. */
export type Theme = z.infer<typeof ThemeSchema>;

/**
 * Default agent interaction mode.
 *
 * Extends the base InteractionMode with an "agent" option that grants
 * autonomous multi-step execution capabilities.
 *
 * Accepts legacy `"chat"` from pre-rename settings files and normalizes it to `"build"`.
 */
export const AgentDefaultModeSchema = z
  .enum([...InteractionModeSchema.options, "agent", "chat"])
  .transform((mode) => (mode === "chat" ? "build" : mode));
/** Default agent interaction mode value. */
export type AgentDefaultMode = z.infer<typeof AgentDefaultModeSchema>;

/**
 * Reasoning effort level for model inference.
 * "max" maps to extended reasoning in Claude and Codex; "xhigh" maps to Codex's xhigh effort tier and Claude Opus 4.7+.
 * "none" and "minimal" map to OpenAI Codex `effort` presets; Claude models normalize them to "low".
 * Legacy orchestration-shaped values normalize to "max" when older settings are loaded.
 */
export const ReasoningLevelSchema = z.preprocess(
  (value) => value === "ultra" || value === "ultrathink" ? "max" : value,
  z.enum(["none", "minimal", "low", "medium", "high", "max", "xhigh"]),
);
/** Reasoning effort level value. */
export type ReasoningLevel = z.infer<typeof ReasoningLevelSchema>;

/** Supported AI provider identifier for settings. */
export const ProviderIdSchema = z.enum(["claude", "codex", "gemini", "copilot", "cursor", "opencode", "devin"]);
/** Supported AI provider identifier value. */
export type SettingsProviderId = z.infer<typeof ProviderIdSchema>;

/** Worktree branch naming strategy. */
export const NamingModeSchema = z.enum(["auto", "custom", "ai"]);
/** Worktree branch naming strategy value. */
export type NamingMode = z.infer<typeof NamingModeSchema>;

/** Auto-update check interval. */
export const UpdateCheckIntervalSchema = z.enum(["15min", "1hour", "4hours", "1day", "never"]);
/** Auto-update check interval value. */
export type UpdateCheckInterval = z.infer<typeof UpdateCheckIntervalSchema>;

/**
 * Desktop auto-update release line. Maps to electron-updater publish channel:
 * `stable` uses the default `latest` feed; `nightly` uses the `nightly` channel
 * (prerelease artifacts from CI).
 */
export const UpdateReleaseLineSchema = z.enum(["stable", "nightly"]);
/** Desktop auto-update release line value. */
export type UpdateReleaseLine = z.infer<typeof UpdateReleaseLineSchema>;

/**
 * Where a click on a pull request link opens: the right panel's Pull requests tool, the in-app Browser, or
 * the system browser. The web client has no in-app Browser and opens a new tab for both of the last two.
 */
export const PullRequestLinkDestinationSchema = z.enum(["panel", "browser", "system"]);
/** Where a pull request link opens. */
export type PullRequestLinkDestination = z.infer<typeof PullRequestLinkDestinationSchema>;

/** Where a click on any other web link opens. Only a pull request has a tab in the right panel. */
export const WebLinkDestinationSchema = z.enum(["browser", "system"]);
/** Where another web link opens. */
export type WebLinkDestination = z.infer<typeof WebLinkDestinationSchema>;

/** Days to retain completed threads, or null when automatic deletion is disabled. */
export const CompletedThreadRetentionDaysSchema = z.number().int().min(1).max(365).nullable();
/** Completed-thread retention value. */
export type CompletedThreadRetentionDays = z.infer<typeof CompletedThreadRetentionDaysSchema>;

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Default grace-period seconds before the server auto-shuts down after all
 * sessions disconnect. Shared between the schema default and the
 * mode-aware resolver in `grace-period-ms.ts`.
 */
export const GRACE_PERIOD_DEFAULT_SECONDS = 30;

/** Default server memory budget for the desktop-managed process, in MiB. */
export const SERVER_HEAP_DEFAULT_MB = 512;

/** Lowest supported server memory budget for the server process, in MiB. */
export const SERVER_HEAP_MIN_MB = 256;

/** Highest supported server memory budget for the server process, in MiB. */
export const SERVER_HEAP_MAX_MB = 8192;

/** Shipped default from older installs, migrated to {@link SERVER_HEAP_DEFAULT_MB}. */
export const SERVER_HEAP_LEGACY_DEFAULT_MB = 96;

/**
 * Normalize an OpenCode serve URL, or return null when it is not attachable.
 * Empty means "spawn a local server". Otherwise only an absolute http(s)
 * origin with an optional path prefix is accepted, without a trailing slash.
 */
function normalizeOpenCodeServeUrl(raw: string): string | null {
  if (raw === "") return "";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  // The adapter appends its own `?directory=` query to every request.
  if (url.search || url.hash) return null;
  return url.href.replace(/\/+$/, "");
}

/**
 * External `opencode serve` URL. Empty spawns a pooled local server per
 * worktree; an http(s) URL attaches to a shared server the app never owns.
 */
const OpenCodeServeUrlSchema = z
  .string()
  .trim()
  .transform((raw, ctx) => {
    const normalized = normalizeOpenCodeServeUrl(raw);
    if (normalized !== null) return normalized;
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "OpenCode serve URL must be empty or an absolute http(s) URL without credentials, query, or fragment",
    });
    return z.NEVER;
  });

// ---------------------------------------------------------------------------
// Settings schema
// ---------------------------------------------------------------------------

/**
 * Schema for the full user settings object. Every field has a default.
 *
 * Categories group related preferences. Nest shared qualifiers rather than repeating
 * prefixes, even for a single qualified setting, so siblings can be added coherently.
 * Missing settings use defaults so older settings files remain valid. Read
 * docs/internals/persistence/settings-schema.md before adding a setting.
 */
export const SettingsSchema = lazySchema(() =>
  z.object({
    /** Persisted settings document metadata. */
    meta: z
      .object({
        /** Current settings document schema version. */
        schemaVersion: z.literal(TERMINAL_SETTINGS_SCHEMA_VERSION),
      })
      .strict()
      .default({ schemaVersion: TERMINAL_SETTINGS_SCHEMA_VERSION }),
    /** Visual appearance settings. */
    appearance: z
      .object({
        /** Color theme preference. */
        theme: ThemeSchema.default("system"),
      })
      .default({}),

    /** Agent orchestration settings. */
    agent: z
      .object({
        /** Default values for new agent sessions. */
        defaults: z
          .object({
            /** Default interaction mode. */
            mode: AgentDefaultModeSchema.default("build"),
            /** Default permission mode. */
            permission: PermissionModeSchema.default("full"),
          })
          .default({}),
      })
      .default({}),

    /** Model inference settings. */
    model: z
      .object({
        /** Default values for model selection. */
        defaults: z
          .object({
            /** Default AI provider. */
            provider: ProviderIdSchema.default("claude"),
            /** Default model identifier. */
            id: z.string().default("claude-opus-4-8"),
            /** Default reasoning effort level. */
            reasoning: ReasoningLevelSchema.default("high"),
            /**
             * Default boolean thinking toggle. Honored only by models that expose
             * thinking as a boolean (Haiku 4.5). Effort-tier models ignore this and
             * use their reasoning level instead.
             */
            thinking: z.boolean().default(false),
          })
          .default({}),
        /** Provider and model for lightweight utility tasks (PR drafts, diff summaries, etc.). */
        utility: z
          .object({
            /** AI provider for utility tasks. Empty string inherits from model.defaults.provider. */
            provider: ProviderIdSchema.or(z.literal("")).default(""),
            /** Model ID for utility tasks. Empty string selects a provider-appropriate cheap default. */
            id: z.string().default(""),
          })
          .default({}),
      })
      .default({}),

    /** Versioned Terminal settings and custom profiles. */
    terminal: TerminalSettingsSchema().default(() =>
      getDefaultTerminalSettingsDocument().terminal),

    /** Diagnostic recordings and local crash dumps. */
    diagnostics: z.object({
      /** Persist bounded diagnostic recordings for after-the-fact diagnosis. */
      recording: z.boolean().default(true),
      /** Save local crash dumps in installed builds. The desktop main process reads this at launch, so changes apply after a restart. */
      crashDumps: z.boolean().default(false),
    }).default({}),

    /** What a click and a Ctrl or Cmd+click do on links. */
    links: z
      .object({
        /** Links to GitHub pull requests. */
        pullRequest: z
          .object({
            /** Plain click. */
            click: PullRequestLinkDestinationSchema.default("panel"),
            /** Ctrl or Cmd+click. */
            modifiedClick: PullRequestLinkDestinationSchema.default("browser"),
          })
          .default({}),
        /** Every other web link. */
        web: z
          .object({
            /** Plain click. */
            click: WebLinkDestinationSchema.default("system"),
            /** Ctrl or Cmd+click. */
            modifiedClick: WebLinkDestinationSchema.default("browser"),
          })
          .default({}),
      })
      .default({}),

    /** Notification settings. */
    notifications: z
      .object({
        /** Whether desktop notifications are enabled. */
        enabled: z.boolean().default(true),
      })
      .default({}),

    /** Thread lifecycle settings. */
    thread: z
      .object({
        /** User-completion lifecycle settings. */
        completion: z
          .object({
            /** Days before a completed thread becomes eligible for deletion. */
            retentionDays: CompletedThreadRetentionDaysSchema.default(3),
            /** Complete idle threads after all linked pull requests merge. */
            completeOnPrMerge: z.boolean().default(true),
          })
          .default({}),
        /** Inactivity threshold for Older; null disables it. */
        olderAfterDays: z.union([z.literal(7), z.literal(14), z.literal(30)]).nullable().default(14),
      })
      .default({}),

    /** Git worktree settings. */
    worktree: z
      .object({
        /** Branch naming settings for new worktrees. */
        naming: z
          .object({
            /** Naming strategy for new worktree branches. */
            mode: NamingModeSchema.default("auto"),
            /** Whether to prompt for confirmation when using AI-generated names. */
            aiConfirmation: z.boolean().default(true),
          })
          .default({}),
      })
      .default({}),

    /** Server child process settings. */
    server: z
      .object({
        /** Memory settings for the server process. */
        memory: z
          .object({
            /** Electron V8 cap or Bun soft process-RSS budget in MiB. Valid range: 256-8192. */
            heapMb: z
              .preprocess(
                (value) =>
                  value === SERVER_HEAP_LEGACY_DEFAULT_MB ? undefined : value,
                z
                  .number()
                  .int()
                  .min(SERVER_HEAP_MIN_MB)
                  .max(SERVER_HEAP_MAX_MB)
                  .default(SERVER_HEAP_DEFAULT_MB),
              ),
          })
          .default({}),
        /** Grace period before auto-shutdown after all UI sessions disconnect. */
        gracePeriod: z
          .object({
            /** Seconds to wait. 0 shuts down immediately. Max 300 (5 minutes). */
            seconds: z.number().int().min(0).max(300).default(GRACE_PERIOD_DEFAULT_SECONDS),
          })
          .default({}),
      })
      .default({}),

    /** Provider-specific configuration. */
    provider: z
      .object({
        /** Per-provider enable flag. Disabled providers cannot start new sessions. */
        enabled: z
          .object({
            claude: z.boolean().default(true),
            codex: z.boolean().default(true),
            copilot: z.boolean().default(true),
            gemini: z.boolean().default(false),
            cursor: z.boolean().default(false),
            opencode: z.boolean().default(false),
            devin: z.boolean().default(false),
          })
          .default({}),
        /** CLI binary paths. Empty string means auto-discover from PATH. */
        cli: z
          .object({
            /** Path to the Codex CLI binary. Empty uses PATH lookup. */
            codex: z.string().default(""),
            /** Path to the Claude CLI binary. Empty uses PATH lookup. */
            claude: z.string().default(""),
            /** Path to the Copilot CLI binary. Empty uses PATH lookup. */
            copilot: z.string().default(""),
            /** Path to the Cursor Agent CLI (`cursor-agent` / `agent`). Empty uses PATH lookup. */
            cursor: z.string().default(""),
            /** Path to the OpenCode CLI (`opencode`). Empty uses PATH lookup. */
            opencode: z.string().default(""),
            /** Path to the Devin CLI (`devin`). Empty uses PATH lookup. */
            devin: z.string().default(""),
          })
          .default({}),
        /** Claude Code Fast default. */
        claude: z.object({ fastMode: z.boolean().default(false) }).default({}),
        /** OpenAI Codex CLI (`codex app-server`) tuning (`provider` + `codex` keeps depth ≤ 3). */
        codex: z
          .object({
            /**
             * When true, pass `serviceTier: "priority"` on Codex turns (OpenAI "Fast" tier when the model supports it).
             */
            fastMode: z.boolean().optional(),
            /** @deprecated Migrated into {@link fastMode}; still read from disk for older settings files. */
            priorityProcessing: z.boolean().optional(),
          })
          .transform((o) => ({
            fastMode:
              typeof o.fastMode === "boolean"
                ? o.fastMode
                : o.priorityProcessing === true,
          }))
          .default({ fastMode: false }),
        /** OpenCode (`opencode serve`) backend selection. */
        opencode: z
          .object({
            /** External serve URL to attach to. Empty spawns a pooled local server. */
            serveUrl: OpenCodeServeUrlSchema.default(""),
          })
          .default({}),
        /** Cursor ACP-only tuning (`provider` + `cursor` keeps nesting depth ≤ 3). */
        cursor: z
          .object({
            /**
             * When true, omit sticky preamble shortening and ship the stitched
             * instructions/skills catalogue on every prompt (highest fidelity,
             * largest token footprint).
             */
            alwaysSendFullInstructions: z.boolean().default(false),
            /**
             * When sticky shortening is enabled, force a full preamble again every N
             * prompts across the MCP subprocess lifecycle. Zero disables.
             */
            fullPreambleEveryNTurns: z.number().int().min(0).max(999).default(12),
            /** Idle minutes before an unused cursor-agent subprocess is torn down (5–240). */
            idleSessionTtlMinutes: z.number().int().min(5).max(240).default(20),
            /**
             * Retry a failed `session/prompt` RPC once when the CLI error looks transient
             * (timeouts, opaque 502/503, etc.).
             */
            retryTransientFailuresOnce: z.boolean().default(true),
            /**
             * Base backoff (ms) before the single retry of a rate-limited prompt
             * (`resource_exhausted`). A random jitter up to 2s is added on top so
             * concurrent rate-limited turns don't all retry at the same instant and
             * re-trip Cursor's burst limit. Zero retries immediately.
             */
            rateLimitRetryBackoffMs: z.number().int().min(0).max(60_000).default(3000),
            /** Attach stderr tail excerpts to Cursor failure logs (debugging only). */
            verboseFailureLogs: z.boolean().default(true),
            /**
             * Respond to blocking `cursor/ask_question` with automatic option picks derived
             * from prompts (recommended-first). When false, answer `skipped`.
             */
            autoAnswerAskQuestions: z.boolean().default(true),
            /**
             * Emit synthetic `cursor:ask_question:auto` agent system events summarizing picks.
             */
            echoAskQuestionsToTimeline: z.boolean().default(false),
          })
          .default({}),
      })
      .default({}),

    /** PR draft generation settings. */
    prDraft: z
      .object({})
      .default({}),

    /** In-app browser preview settings. */
    preview: z
      .object({
        /**
         * Memory-saver discard policy (ADR 0002). Thresholds are milliseconds.
         * Background preview tabs are discarded (renderer freed) and reload on
         * reopen; the active tab stays warm while the panel is visible.
         */
        memorySaver: z
          .object({
            /** Most-recently-used warm tabs kept when the panel is hidden. */
            maxWarm: z.number().int().min(1).max(20).default(3),
            /** Idle time before a background tab is discarded while the panel is visible (ms). */
            bgIdleMs: z.number().int().min(30_000).max(3_600_000).default(300_000),
            /** Idle time after the panel hides before the warm set is trimmed (ms). */
            hiddenIdleMs: z.number().int().min(5_000).max(600_000).default(60_000),
          })
          .default({}),
      })
      .default({}),

    /** App auto-update settings. */
    updates: z
      .object({
        /**
         * Release line to follow. Stable uses tagged releases; nightly uses automated
         * prerelease builds from the default branch (when published by maintainers).
         */
        channel: UpdateReleaseLineSchema.default("stable"),
        /** Whether to automatically download available updates. */
        autoDownload: z.boolean().default(true),
        /** Ask the npm registry daily for provider CLI updates. */
        providerCliChecks: z.boolean().default(true),
        /** Whether to automatically install updates when the app quits. */
        autoInstallOnQuit: z.boolean().default(true),
        /** How often to check for updates. */
        checkInterval: UpdateCheckIntervalSchema.default("4hours"),
      })
      .default({}),

    /** Desktop rendering settings, read by the main process at launch. */
    graphics: z
      .object({
        /** Whether Electron keeps GPU acceleration on. Applies after a restart. */
        hardwareAcceleration: z.boolean().default(false),
      })
      .default({}),

    /** External "open in" app preferences. */
    externalApps: z
      .object({
        /**
         * Global default open-in app id (registry id, e.g. "code"). Tier 2 of the
         * three-tier resolution in ADR-0005. Empty string means unset, so the
         * split button auto-resolves to the highest-priority installed editor.
         */
        defaultEditor: z.string().default(""),
      })
      .default({}),
  }),
);

/** Full settings object with all defaults applied. */
export type Settings = z.infer<ReturnType<typeof SettingsSchema>>;

/** Returns a fresh default settings object by parsing an empty input. */
export function getDefaultSettings(): Settings {
  return SettingsSchema().parse({});
}

// ---------------------------------------------------------------------------
// Partial settings schema (for deep-partial updates)
// ---------------------------------------------------------------------------

/**
 * Deep-partial settings schema for incremental updates via `settings.update`.
 *
 * Hand-authored with `.optional()` instead of `.default()` so that absent
 * fields remain `undefined` after parsing rather than being backfilled with
 * schema defaults. Using `SettingsSchema().deepPartial()` would preserve
 * the `.default()` wrappers, causing Zod to inject default values for every
 * omitted sibling when a parent object is present in the input.
 */
export const PartialSettingsSchema = lazySchema(() =>
  z.object({
    meta: z
      .object({
        schemaVersion: z.literal(TERMINAL_SETTINGS_SCHEMA_VERSION).optional(),
      })
      .strict()
      .optional(),
    appearance: z
      .object({
        theme: ThemeSchema.optional(),
      })
      .optional(),
    agent: z
      .object({
        defaults: z
          .object({
            mode: AgentDefaultModeSchema.optional(),
            permission: PermissionModeSchema.optional(),
          })
          .optional(),
      })
      .optional(),
    model: z
      .object({
        defaults: z
          .object({
            provider: ProviderIdSchema.optional(),
            id: z.string().optional(),
            reasoning: ReasoningLevelSchema.optional(),
            thinking: z.boolean().optional(),
          })
          .optional(),
        utility: z
          .object({
            provider: ProviderIdSchema.or(z.literal("")).optional(),
            id: z.string().optional(),
          })
          .optional(),
      })
      .optional(),
    terminal: z
      .object({
        presentation: TerminalPresentationSettingsSchema().partial().strict().optional(),
        behavior: TerminalBehaviorSettingsSchema().partial().strict().optional(),
        accessibility: TerminalAccessibilitySettingsSchema().partial().strict().optional(),
      })
      .strict()
      .optional(),
    diagnostics: z.object({
      recording: z.boolean().optional(),
      crashDumps: z.boolean().optional(),
    }).optional(),
    links: z
      .object({
        pullRequest: z
          .object({
            click: PullRequestLinkDestinationSchema.optional(),
            modifiedClick: PullRequestLinkDestinationSchema.optional(),
          })
          .optional(),
        web: z
          .object({
            click: WebLinkDestinationSchema.optional(),
            modifiedClick: WebLinkDestinationSchema.optional(),
          })
          .optional(),
      })
      .optional(),
    notifications: z
      .object({
        enabled: z.boolean().optional(),
      })
      .optional(),
    thread: z
      .object({
        completion: z
          .object({
            retentionDays: CompletedThreadRetentionDaysSchema.optional(),
            completeOnPrMerge: z.boolean().optional(),
          })
          .optional(),
        olderAfterDays: z.union([z.literal(7), z.literal(14), z.literal(30)]).nullable().optional(),
      })
      .optional(),
    worktree: z
      .object({
        naming: z
          .object({
            mode: NamingModeSchema.optional(),
            aiConfirmation: z.boolean().optional(),
          })
          .optional(),
      })
      .optional(),
    server: z
      .object({
        memory: z
          .object({
            heapMb: z
              .number()
              .int()
              .min(SERVER_HEAP_MIN_MB)
              .max(SERVER_HEAP_MAX_MB)
              .optional(),
          })
          .optional(),
        gracePeriod: z
          .object({
            seconds: z.number().int().min(0).max(300).optional(),
          })
          .optional(),
      })
      .optional(),
    provider: z
      .object({
        enabled: z
          .object({
            claude: z.boolean().optional(),
            codex: z.boolean().optional(),
            copilot: z.boolean().optional(),
            gemini: z.boolean().optional(),
            cursor: z.boolean().optional(),
            opencode: z.boolean().optional(),
            devin: z.boolean().optional(),
          })
          .optional(),
        cli: z
          .object({
            codex: z.string().optional(),
            claude: z.string().optional(),
            copilot: z.string().optional(),
            cursor: z.string().optional(),
            opencode: z.string().optional(),
            devin: z.string().optional(),
          })
          .optional(),
        cursor: z
          .object({
            alwaysSendFullInstructions: z.boolean().optional(),
            fullPreambleEveryNTurns: z.number().int().min(0).max(999).optional(),
            idleSessionTtlMinutes: z.number().int().min(5).max(240).optional(),
            retryTransientFailuresOnce: z.boolean().optional(),
            rateLimitRetryBackoffMs: z.number().int().min(0).max(60_000).optional(),
            verboseFailureLogs: z.boolean().optional(),
            autoAnswerAskQuestions: z.boolean().optional(),
            echoAskQuestionsToTimeline: z.boolean().optional(),
          })
          .optional(),
        codex: z
          .object({
            fastMode: z.boolean().optional(),
            priorityProcessing: z.boolean().optional(),
          })
          .optional(),
        claude: z.object({ fastMode: z.boolean().optional() }).optional(),
        opencode: z
          .object({
            serveUrl: OpenCodeServeUrlSchema.optional(),
          })
          .optional(),
      })
      .optional(),

    prDraft: z.object({}).optional(),
    preview: z
      .object({
        memorySaver: z
          .object({
            maxWarm: z.number().int().min(1).max(20).optional(),
            bgIdleMs: z.number().int().min(30_000).max(3_600_000).optional(),
            hiddenIdleMs: z.number().int().min(5_000).max(600_000).optional(),
          })
          .optional(),
      })
      .optional(),
    updates: z
      .object({
        channel: UpdateReleaseLineSchema.optional(),
        autoDownload: z.boolean().optional(),
        providerCliChecks: z.boolean().optional(),
        autoInstallOnQuit: z.boolean().optional(),
        checkInterval: UpdateCheckIntervalSchema.optional(),
      })
      .optional(),
    graphics: z
      .object({
        hardwareAcceleration: z.boolean().optional(),
      })
      .optional(),
    externalApps: z
      .object({
        defaultEditor: z.string().optional(),
      })
      .optional(),
  }),
);

/** Deep-partial settings for incremental updates. */
export type PartialSettings = z.infer<ReturnType<typeof PartialSettingsSchema>>;
