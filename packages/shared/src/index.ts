// Logging
export { logger, appendLogSync, getLogPath, getRecentLogs, WinstonLoggerLive } from "./logging/index.js";

// Paths
export { getMcodeDir, spillWorkspaceDirSegment } from "./paths/index.js";
export {
  newHandoffUlid,
  resolveThreadHandoffsDir,
  resolveThreadPlanFile,
  resolveHandoffDir,
  resolveThreadAttachmentsDir,
} from "./paths/handoffs.js";

// Git utilities
export { createTextPatch } from "./git/text-patch.js";
export { truncateUnifiedDiff } from "./git/truncate-patch.js";
export {
  validateWorktreeName,
  validateBranchName,
  sanitizeBranchForFolder,
} from "./git/index.js";

// Model effort normalization
export {
  isKnownClaudeModelId,
  isXhighEffortModel,
  isMaxEffortModel,
  supportsEffortParameter,
  supportsThinkingToggle,
  normalizeReasoningLevelForModel,
  clampReasoningLevel,
} from "./model-effort/index.js";

export { redactMcodeBrowserCaptureV2 } from "./browser-preview/redact.js";
export { browserPartitionFor } from "./browser-preview/browser-partition.js";
export { createBrowserThreadControl, reduceBrowserControl } from "./browser-preview/browser-control.js";
export type { BrowserHolder, BrowserThreadControl, BrowserControlEvent, BrowserControlDecision } from "./browser-preview/browser-control.js";

export { PlanFenceParser, isPlanFenceOpener } from "./plan-fence-parser.js";
export { fastModeDefault } from "./fast-mode/index.js";
