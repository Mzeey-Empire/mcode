import { create } from "zustand";
import type { TurnSnapshot } from "@mcode/contracts/models/turn-snapshot";
import type { BranchComparison } from "@mcode/contracts/git";
import type { ReviewTurn } from "@mcode/contracts/models/review-comparison";
import { defaultReviewView, type ReviewChangeState, type ReviewViewAvailabilityMap } from "@/lib/review-views";

export type { BranchComparison };

/**
 * One right-panel tool. The rail lists each open tool once; tools that hold
 * several items (Terminal records, Browser pages) show them as row-1 tabs
 * inside the tool. See ADR-0026.
 */
export type RightPanelTool =
  | "preview"
  | "terminal"
  | "files"
  | "changes"
  | "environment"
  | "tasks"
  | "subagents"
  | "pull-requests";

const RIGHT_PANEL_TOOLS: ReadonlySet<string> = new Set<RightPanelTool>([
  "preview",
  "terminal",
  "files",
  "changes",
  "environment",
  "tasks",
  "subagents",
  "pull-requests",
]);

function isRightPanelTool(value: string): value is RightPanelTool {
  return RIGHT_PANEL_TOOLS.has(value);
}

/**
 * View mode within the Review (Changes) tab. The three turn views need a thread;
 * the four git views read the thread's checkout, or the workspace root without
 * a thread. Each renders exactly one diff. See
 * {@link import("@/lib/review-views").REVIEW_VIEW_GROUPS} for the menu.
 */
export type DiffViewMode =
  | "turn"
  | "since-looked"
  | "cumulative"
  | "unstaged"
  | "staged"
  | "commit"
  | "branch";

/**
 * The Turn view's operand: `"latest"` follows the newest turn as turns arrive,
 * and a message ID pins that one turn.
 */
export type ReviewTurnSelection = "latest" | (string & {});

/** A Branch comparison's two sides as qualified refs (or `HEAD`), diffed as `${base}...${compare}`. */
export interface BranchOperands {
  readonly base: string;
  readonly compare: string;
}

/** The two sides the Branch pickers show. A side is `null` until it names a ref. */
export interface BranchSelection {
  readonly base: string | null;
  readonly compare: string | null;
}

/** The scope a Branch comparison and its pick belong to (`workspaceId:threadId`). */
export function branchScopeKey(workspaceId: string, threadId?: string | null): string {
  return `${workspaceId}:${threadId ?? ""}`;
}

/** The sides the Branch pickers show: the user's pick for the scope, else the server default. */
export function branchSelectionFor(
  comparison: BranchComparison | null,
  selection: BranchSelection | undefined,
): BranchSelection {
  if (selection) return selection;
  return { base: comparison?.isComparisonAvailable ? comparison.base : null, compare: comparison?.compare ?? null };
}

/** The operands the Branch view diffs, or `null` until both sides name a ref. */
export function effectiveBranchOperands(
  comparison: BranchComparison | null,
  selection: BranchSelection | undefined,
): BranchOperands | null {
  const { base, compare } = branchSelectionFor(comparison, selection);
  return base && compare ? { base, compare } : null;
}

/** A qualified ref as people name it: `refs/heads/x` is `x`, `refs/remotes/origin/x` is `origin/x`. */
export function refLabel(ref: string): string {
  if (ref.startsWith("refs/heads/")) return ref.slice("refs/heads/".length);
  if (ref.startsWith("refs/remotes/")) return ref.slice("refs/remotes/".length);
  return ref;
}

/** Diff rendering mode. */
export type DiffRenderMode = "unified" | "side-by-side";

/** Minimum right panel width in pixels. */
export const PANEL_MIN_WIDTH = 384;
/**
 * Minimum width reserved for the chat/composer beside an inline right panel.
 * Drag and resize clamping use this (not {@link PANEL_MIN_WIDTH}) so the panel
 * cannot swallow the project tree and still crush the composer to one column.
 */
export const COMPOSER_MIN_WIDTH = 480;
/** Gap between chat main and right panel in App.tsx. The visible split is a draggable line. */
export const PANEL_SPLIT_GAP_PX = 0;
/**
 * The panel's default width — a fixed value, not a fraction of the viewport, so
 * the panel opens at the same size on every startup, on every view, regardless of
 * monitor width. Half-the-viewport defaults made the empty/startup panel balloon
 * (e.g. 800px on a 1600px screen) and tip into the cramped-chat overlay; a fixed
 * default keeps it consistent and inline.
 */
export const PANEL_DEFAULT_WIDTH = 440;
/** Wide snap target for the right panel (double-click drag handle). */
export const PANEL_WIDE_WIDTH = 680;
const REVIEW_FILES_VISIBILITY_STORAGE_KEY = "mcode.review-files-visible.v1";
const IGNORE_WHITESPACE_STORAGE_KEY = "mcode.review-ignore-whitespace.v1";

function readStoredFlags(storageKey: string): Record<string, boolean> {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw || raw.length > 100_000) return {};
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return Object.fromEntries(
      Object.entries(value)
        .slice(0, 1_000)
        .filter(([key, flag]) => key.length > 0 && key.length <= 4_096 && typeof flag === "boolean"),
    );
  } catch {
    return {};
  }
}

function writeStoredFlags(storageKey: string, value: Record<string, boolean>): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(storageKey, JSON.stringify(value));
  } catch {
    // The flag still updates for this session when browser persistence is unavailable.
  }
}

function clampWidth(w: number): number {
  return Math.max(PANEL_MIN_WIDTH, w);
}

/**
 * Returns the panel's default width ({@link PANEL_DEFAULT_WIDTH}, clamped to
 * {@link PANEL_MIN_WIDTH}). A fixed default keeps the startup size consistent
 * across views and monitors. Used when a workspace has no stored width yet.
 */
export function getDefaultPanelWidthPx(): number {
  return clampWidth(PANEL_DEFAULT_WIDTH);
}

/**
 * Largest docked panel width that still leaves {@link COMPOSER_MIN_WIDTH}px for the
 * composer in a split row of the given inner width (chat + gap + panel).
 */
export function maxPanelWidthInSplit(
  splitWidthPx: number,
  gapPx: number = PANEL_SPLIT_GAP_PX,
): number {
  return Math.max(PANEL_MIN_WIDTH, splitWidthPx - COMPOSER_MIN_WIDTH - gapPx);
}

/** Review comparison source that decides how a file's diff is fetched and cached. */
export type DiffSource = "snapshot" | "turn-diff" | "cumulative" | "since-looked" | "commit" | "unstaged" | "staged" | "branch";

/**
 * Right panel container state (visibility, width, open tabs, active tab). Stored
 * per thread, with one workspace-level fallback for the threadless and
 * not-yet-customized cases (ADR-0012).
 */
export type RightPanelState = {
  readonly visible: boolean;
  readonly width: number;
  /** Whether width came from adaptive auto-open sizing or an explicit user resize. */
  readonly widthSource?: "auto" | "user";
  /**
   * The singleton tab types the user has opened, in open order. Empty means no
   * tab is open and the panel shows the card-grid empty state (ADR-0004). Tab
   * types are opened on demand rather than always present.
   */
  readonly openTabs: readonly RightPanelTool[];
  readonly activeTab: RightPanelTool;
  /** Ordered open tools, one instance per tool. */
  readonly tabInstances: readonly RightPanelTabInstance[];
  /** Stable identity of the active tool instance. */
  readonly activeTabId: string | null;
};

/** One open right-panel tool. Every tool is a singleton with a deterministic id. */
export type RightPanelToolInstance = {
  [T in RightPanelTool]: { readonly id: `singleton:${T}`; readonly type: T };
}[RightPanelTool];

/**
 * One subagent's detail tab. Thread-only, and always placed as a group right
 * after the Subagents tool. `entryId` is the roster entry's stable id.
 */
export type SubagentTabInstance = {
  readonly id: `subagent:${string}`;
  readonly type: "subagent";
  readonly entryId: string;
  /** Opening sequence; a reorder moves tabs, so position cannot say which is oldest. */
  readonly openedOrder: number;
};

/**
 * One pull request's tab. Thread-only, and always placed as a group right
 * after the Pull requests tool, which is its unclosable list tab. `entryId` is
 * the lowercased `owner/repository#number`, the same for every spelling of one
 * pull request, so opening it twice focuses the tab it already has.
 */
export type PullRequestTabInstance = {
  readonly id: `pull-request:${string}`;
  readonly type: "pull-request";
  readonly entryId: string;
  /** Opening sequence; a reorder moves tabs, so position cannot say which is oldest. */
  readonly openedOrder: number;
};

/** An item tab that lives in a group after its anchor tool. */
export type GroupedTabInstance = SubagentTabInstance | PullRequestTabInstance;

/** One rail entry: a tool, or an item tab grouped after the tool that owns it. */
export type RightPanelTabInstance = RightPanelToolInstance | GroupedTabInstance;

/** Item tabs of one kind that a thread keeps open; opening another closes the oldest inactive one. */
export const SUBAGENT_TAB_LIMIT = 8;

/** Pull request tabs one thread keeps open; opening another closes the oldest inactive one. */
export const PULL_REQUEST_TAB_LIMIT = 8;

const GROUP_ANCHOR = {
  subagent: "subagents",
  "pull-request": "pull-requests",
} as const satisfies Record<GroupedTabInstance["type"], RightPanelTool>;

const GROUP_LIMIT = {
  subagent: SUBAGENT_TAB_LIMIT,
  "pull-request": PULL_REQUEST_TAB_LIMIT,
} as const satisfies Record<GroupedTabInstance["type"], number>;

/** Stable identity for an open tool. */
export function rightPanelSingletonId<T extends RightPanelTool>(type: T): `singleton:${T}` {
  return `singleton:${type}`;
}

/** The rail instance for one tool. */
export function rightPanelToolInstance(type: RightPanelTool): RightPanelToolInstance {
  // The mapped union cannot narrow a generic `type`, so each member is spelled out.
  switch (type) {
    case "preview": return { id: "singleton:preview", type };
    case "terminal": return { id: "singleton:terminal", type };
    case "files": return { id: "singleton:files", type };
    case "changes": return { id: "singleton:changes", type };
    case "environment": return { id: "singleton:environment", type };
    case "tasks": return { id: "singleton:tasks", type };
    case "subagents": return { id: "singleton:subagents", type };
    case "pull-requests": return { id: "singleton:pull-requests", type };
  }
}

let lastSubagentTabOrder = 0;

/** The rail instance for one subagent's detail tab, ordered after every tab opened before it. */
export function subagentTabInstance(entryId: string, openedOrder = ++lastSubagentTabOrder): SubagentTabInstance {
  return { id: `subagent:${entryId}`, type: "subagent", entryId, openedOrder };
}

/** Whether a rail entry is a subagent detail tab rather than a tool. */
export function isSubagentTabInstance(instance: RightPanelTabInstance): instance is SubagentTabInstance {
  return instance.type === "subagent";
}

let lastPullRequestTabOrder = 0;

/** The rail instance for one pull request's tab, ordered after every tab opened before it. */
export function pullRequestTabInstance(
  entryId: string,
  openedOrder = ++lastPullRequestTabOrder,
): PullRequestTabInstance {
  return { id: `pull-request:${entryId}`, type: "pull-request", entryId, openedOrder };
}

/** Whether a rail entry is a pull request tab rather than a tool. */
export function isPullRequestTabInstance(instance: RightPanelTabInstance): instance is PullRequestTabInstance {
  return instance.type === "pull-request";
}

/** Whether a rail entry is an item tab in a group, rather than a tool. */
export function isGroupedTabInstance(instance: RightPanelTabInstance): instance is GroupedTabInstance {
  return instance.type === "subagent" || instance.type === "pull-request";
}

/** The Pull requests list is the group's anchor and never closes; only its PR tabs do. */
export const PULL_REQUEST_LIST_TAB_ID = "singleton:pull-requests";

/** The open tools in rail order, without item tabs. */
export function rightPanelOpenTools(instances: readonly RightPanelTabInstance[]): RightPanelTool[] {
  return instances.flatMap((instance) => (isGroupedTabInstance(instance) ? [] : [instance.type]));
}

/** Resolve ordered instances from current or legacy in-memory panel state. */
export function rightPanelTabInstances(
  state: Pick<RightPanelState, "openTabs"> & Partial<Pick<RightPanelState, "tabInstances">>,
): readonly RightPanelTabInstance[] {
  return state.tabInstances ?? state.openTabs.map(rightPanelToolInstance);
}

/**
 * Resolve the active tool type from canonical instance state. An item tab
 * belongs to the tool that anchors its group, so it reports that tool.
 */
export function rightPanelActiveTab(state: RightPanelState): RightPanelTool {
  const active = state.tabInstances.find((instance) => instance.id === state.activeTabId);
  if (!active) return "tasks";
  return isGroupedTabInstance(active) ? GROUP_ANCHOR[active.type] : active.type;
}

/**
 * Places each kind of item tab as one group directly after the tool that
 * anchors it, keeping each lane's order. Without its anchor tool a group has
 * nothing to hang from, so its tabs close with it.
 */
function arrangeTabInstances(instances: readonly RightPanelTabInstance[]): RightPanelTabInstance[] {
  const subagentTabs = instances.filter(isSubagentTabInstance);
  const pullRequestTabs = instances.filter(isPullRequestTabInstance);
  return instances.flatMap((instance): RightPanelTabInstance[] => {
    if (isGroupedTabInstance(instance)) return [];
    if (instance.type === "subagents") return [instance, ...subagentTabs];
    return instance.type === "pull-requests" ? [instance, ...pullRequestTabs] : [instance];
  });
}

/**
 * Moves one rail entry by one position within its lane. Tools step over every
 * item group; an item tab moves only within its own group. Returns null when
 * the entry is missing or already at its lane's edge.
 */
function moveTabInstance(
  instances: readonly RightPanelTabInstance[],
  instanceId: string,
  direction: -1 | 1,
): RightPanelTabInstance[] | null {
  const moving = instances.find((instance) => instance.id === instanceId);
  if (!moving) return null;
  const inLane = (instance: RightPanelTabInstance) =>
    isGroupedTabInstance(instance) === isGroupedTabInstance(moving) &&
    (!isGroupedTabInstance(instance) || instance.type === moving.type);
  const lane = instances.filter(inLane);
  const from = lane.indexOf(moving);
  const to = from + direction;
  if (to < 0 || to >= lane.length) return null;
  [lane[from], lane[to]] = [lane[to], lane[from]];
  return arrangeTabInstances([...lane, ...instances.filter((instance) => !inLane(instance))]);
}

/** Drops the earliest-opened tabs of each group until it fits its limit, sparing `keepIds`. */
function withinGroupTabLimit(
  instances: readonly RightPanelTabInstance[],
  keepIds: ReadonlySet<string>,
): RightPanelTabInstance[] {
  const dropped = new Set<string>();
  for (const type of Object.keys(GROUP_LIMIT) as GroupedTabInstance["type"][]) {
    const tabs = instances.filter((instance): instance is GroupedTabInstance => instance.type === type);
    tabs
      .filter((tab) => !keepIds.has(tab.id))
      .sort((left, right) => left.openedOrder - right.openedOrder)
      .slice(0, Math.max(0, tabs.length - GROUP_LIMIT[type]))
      .forEach((tab) => dropped.add(tab.id));
  }
  return instances.filter((instance) => !dropped.has(instance.id));
}

/** Tab instance shape accepted from older in-memory panel records. */
export type LegacyRightPanelTabInstance = {
  readonly id: string;
  readonly type: string;
  readonly entryId?: string;
  readonly openedOrder?: number;
};

/** Shell rail tabs used type `terminal`; Project Action rail tabs used `action-terminal`. */
const LEGACY_TERMINAL_TYPE = /^(?:action-)?terminal$/;

/**
 * Collapses older per-terminal rail instances (`terminal:<ptyId>`,
 * `action-terminal:<actionId>`) into one Terminal tool at the first one's
 * position, drops unknown tool types, and groups subagent tabs after the
 * Subagents tool. An active legacy terminal instance becomes the active
 * Terminal tool. Returns the inputs unchanged when they are already canonical.
 * See ADR-0026.
 */
export function normalizeRightPanelTabInstances(
  instances: readonly LegacyRightPanelTabInstance[],
  activeTabId: string | null,
): { readonly tabInstances: readonly RightPanelTabInstance[]; readonly activeTabId: string | null } {
  // Keep the array identity for canonical state so memoized readers stay stable.
  if (instances.every(isCanonicalInstance) && isArranged(instances, activeTabId)) {
    return { tabInstances: instances, activeTabId };
  }
  const tabInstances: RightPanelTabInstance[] = [];
  const seen = new Set<string>();
  let nextActiveTabId: string | null = null;
  for (const instance of instances) {
    const canonical = canonicalInstance(instance);
    if (!canonical) continue;
    if (instance.id === activeTabId) nextActiveTabId = canonical.id;
    if (seen.has(canonical.id)) continue;
    seen.add(canonical.id);
    tabInstances.push(canonical);
  }
  const arranged = arrangeTabInstances(tabInstances);
  return {
    tabInstances: arranged,
    activeTabId: arranged.some((instance) => instance.id === nextActiveTabId) ? nextActiveTabId : null,
  };
}

function isArranged(instances: readonly RightPanelTabInstance[], activeTabId: string | null): boolean {
  const arranged = arrangeTabInstances(instances);
  return new Set(instances.map((instance) => instance.id)).size === instances.length &&
    arranged.length === instances.length &&
    arranged.every((instance, index) => instance === instances[index]) &&
    (activeTabId === null || instances.some((instance) => instance.id === activeTabId));
}

function canonicalInstance(instance: LegacyRightPanelTabInstance): RightPanelTabInstance | null {
  if (instance.type === "subagent") {
    return instance.entryId ? subagentTabInstance(instance.entryId, instance.openedOrder) : null;
  }
  if (instance.type === "pull-request") {
    return instance.entryId ? pullRequestTabInstance(instance.entryId, instance.openedOrder) : null;
  }
  const type = LEGACY_TERMINAL_TYPE.test(instance.type) ? "terminal" : instance.type;
  return isRightPanelTool(type) ? rightPanelToolInstance(type) : null;
}

function isCanonicalInstance(instance: LegacyRightPanelTabInstance): instance is RightPanelTabInstance {
  if (instance.type === "subagent" || instance.type === "pull-request") {
    return Boolean(instance.entryId) && instance.id === `${instance.type}:${instance.entryId}` &&
      typeof instance.openedOrder === "number";
  }
  return isRightPanelTool(instance.type) && instance.id === rightPanelSingletonId(instance.type);
}

type RightPanelStateInput = Omit<
  RightPanelState,
  "openTabs" | "activeTab" | "tabInstances" | "activeTabId"
> & {
  readonly openTabs?: readonly RightPanelTool[];
  readonly activeTab?: RightPanelTool;
  readonly tabInstances?: readonly LegacyRightPanelTabInstance[];
  readonly activeTabId?: string | null;
};

/** Build panel state whose compatibility fields are derived from canonical instances. */
export function createRightPanelState(input: RightPanelStateInput): RightPanelState {
  const rawInstances: readonly LegacyRightPanelTabInstance[] =
    input.tabInstances ?? (input.openTabs ?? []).map(rightPanelToolInstance);
  const rawActiveTabId = Object.prototype.hasOwnProperty.call(input, "activeTabId")
    ? input.activeTabId ?? null
    : rawInstances.find((instance) => instance.type === input.activeTab)?.id ?? null;
  const { tabInstances, activeTabId } = normalizeRightPanelTabInstances(rawInstances, rawActiveTabId);
  const state = {
    ...input,
    tabInstances,
    activeTabId,
  } as RightPanelState;
  Object.defineProperties(state, {
    openTabs: {
      enumerable: true,
      get: () => rightPanelOpenTools(state.tabInstances),
    },
    activeTab: {
      enumerable: true,
      get: () => rightPanelActiveTab(state),
    },
  });
  return state;
}

/** Default line-wrap preference for a thread with no stored override. */
export const DEFAULT_LINE_WRAP = true;

/**
 * Baseline right-panel state used when neither the thread nor its workspace
 * fallback has a stored record yet (default width, closed, no open tabs).
 */
export function createDefaultRightPanelState(): RightPanelState {
  return createRightPanelState({
    visible: false,
    width: getDefaultPanelWidthPx(),
    widthSource: "auto",
    tabInstances: [],
    activeTabId: null,
  });
}

/**
 * Stable cache key for one inline diff payload. `cacheVersion` sits between
 * the id and path so a response fetched under an older revision can never be
 * read back under a newer one, while every existing `scopeId:` prefix eviction
 * still matches.
 */
export function inlineDiffCacheKey(
  threadId: string,
  source: string,
  id: string,
  filePath: string,
  cacheVersion: string | number,
): string {
  return `${threadId}:${source}:${id}:${cacheVersion}:${filePath}`;
}

/**
 * The revision git views of `scopeId` key their reads by. It moves on the
 * scope's own changes and on a HEAD move anywhere. The client cannot tell
 * which scopes a HEAD move touched: events name a workspace or a thread, and
 * matching checkout paths in the client misses aliases such as junctions.
 */
export function selectDiffRevision(state: Pick<DiffState, "diffRevisionByScope" | "checkoutEpoch">, scopeId: string): number {
  return (state.diffRevisionByScope[scopeId] ?? 0) + state.checkoutEpoch;
}

/** Drop inline diff cache entries matching a stable key prefix. */
function omitInlineDiffCacheByPrefix(
  cache: Record<string, string>,
  prefix: string,
): Record<string, string> {
  const next: Record<string, string> = {};
  for (const [key, value] of Object.entries(cache)) {
    if (!key.startsWith(prefix)) next[key] = value;
  }
  return next;
}

/** Copy a record, dropping entries whose key ends with `suffix`. */
function omitByKeySuffix<V>(record: Record<string, V>, suffix: string): Record<string, V> {
  const next: Record<string, V> = {};
  for (const [key, value] of Object.entries(record)) {
    if (!key.endsWith(suffix)) next[key] = value;
  }
  return next;
}

/** Copy a record, dropping entries whose key starts with `prefix`. */
function omitByKeyPrefix<V>(record: Record<string, V>, prefix: string): Record<string, V> {
  const next: Record<string, V> = {};
  for (const [key, value] of Object.entries(record)) {
    if (!key.startsWith(prefix)) next[key] = value;
  }
  return next;
}

/** Remove the workspace-scoped Terminal tool before seeding a thread panel. */
function withoutTerminalTool(state: RightPanelState): RightPanelState {
  const instances = rightPanelTabInstances(state);
  const activeTerminalIndex = instances.findIndex(
    (instance) => instance.id === state.activeTabId && instance.type === "terminal",
  );
  const tabInstances = instances.filter((instance) => instance.type !== "terminal");
  if (activeTerminalIndex < 0) {
    return createRightPanelState({ ...state, tabInstances });
  }

  // Match close-tab focus: select the nearest surviving item to the right of
  // the removed tab, then the nearest surviving item on its left.
  const nextActive =
    instances.slice(activeTerminalIndex + 1).find((instance) => instance.type !== "terminal") ??
    instances.slice(0, activeTerminalIndex)
      .reverse()
      .find((instance) => instance.type !== "terminal") ??
    null;
  return createRightPanelState({
    ...state,
    tabInstances,
    activeTabId: nextActive?.id ?? null,
  });
}

/**
 * Projects the raw panel records for one scope without leaking the workspace
 * Terminal tool into an untouched thread, whose terminal records differ. Thread-owned records remain
 * unchanged; inherited fallback state keeps visibility, width, and all
 * non-Terminal tab state. See ADR-0012 and ADR-0026.
 */
export function projectRightPanelForScope(
  ownedPanel: RightPanelState | undefined,
  fallbackPanel: RightPanelState | undefined,
  threadId: string | null | undefined,
): RightPanelState {
  const panel = ownedPanel ?? fallbackPanel;
  if (!panel) return createDefaultRightPanelState();
  const resolved = createRightPanelState(panel);
  return threadId && !ownedPanel ? withoutTerminalTool(resolved) : resolved;
}

/**
 * Resolves the effective panel record for a scope (ADR-0012 copy-on-write read).
 * A thread with its own record uses it; otherwise it falls through to the
 * workspace fallback, which also serves the threadless shell. Thread reads
 * omit the workspace-scoped Terminal tool before applying that fallback.
 * Defaults when neither exists yet.
 */
function effectiveRightPanel(
  state: DiffState,
  workspaceId: string,
  threadId: string | null | undefined,
): RightPanelState {
  return projectRightPanelForScope(
    threadId ? state.rightPanelByThread[threadId] : undefined,
    state.rightPanelFallbackByWorkspace[workspaceId],
    threadId,
  );
}

/**
 * Computes the next state slice that writes `next` to a scope's panel record. A
 * thread writes (and so diverges into) its own per-thread record; without a
 * thread, the write lands on the workspace fallback. This is the copy-on-write
 * write path that pairs with {@link effectiveRightPanel}.
 */
function writeRightPanel(
  state: DiffState,
  workspaceId: string,
  threadId: string | null | undefined,
  next: RightPanelState,
): Partial<DiffState> {
  if (threadId) {
    return {
      rightPanelByThread: {
        ...state.rightPanelByThread,
        [threadId]: createRightPanelState(next),
      },
    };
  }
  return {
    rightPanelFallbackByWorkspace: {
      ...state.rightPanelFallbackByWorkspace,
      [workspaceId]: createRightPanelState(next),
    },
  };
}

/**
 * Computes the next state slice for a panel visibility change. Reads the scope's
 * effective record and writes it back through copy-on-write. Pass `next` to set
 * an explicit value, or `undefined` to toggle the current effective value.
 */
function setPanelVisible(
  state: DiffState,
  workspaceId: string,
  threadId: string | null | undefined,
  next: boolean | undefined,
): Partial<DiffState> {
  const current = effectiveRightPanel(state, workspaceId, threadId);
  return writeRightPanel(state, workspaceId, threadId, {
    ...current,
    visible: next ?? !current.visible,
  });
}

/**
 * Static defaults for workspaces with no panel store row; live width uses
 * {@link getDefaultPanelWidthPx} through {@link createDefaultRightPanelState}.
 */
export const RIGHT_PANEL_DEFAULTS: RightPanelState = createRightPanelState({
  visible: false,
  width: PANEL_DEFAULT_WIDTH,
  widthSource: "auto",
  tabInstances: [],
  activeTabId: null,
});

/** Zustand state shape for the diff panel. */
interface DiffState {
  /** Last preview URL typed or loaded per thread (in-memory only). */
  readonly previewUrlByThread: Record<string, string>;
  /**
   * Per-thread right panel container state keyed by thread ID — the full record
   * (visibility, width, open tabs, active tab). A thread has no entry until it
   * writes one (copy-on-write divergence from the workspace fallback), after
   * which its own record is authoritative. Dropped by {@link clearThread}. Tab
   * *contents* keep their own (thread or workspace-root) scope; see ADR-0012.
   */
  readonly rightPanelByThread: Record<string, RightPanelState>;
  /**
   * One workspace-level fallback panel record keyed by workspace ID. Serves the
   * threadless Browser/Terminal shell and seeds a not-yet-customized thread's
   * scope-neutral state (visibility, width, and non-Terminal tabs) until that
   * thread diverges into its own {@link rightPanelByThread} entry. See ADR-0012
   * and ADR-0026.
   */
  readonly rightPanelFallbackByWorkspace: Record<string, RightPanelState>;
  /** Explicit Files visibility choices keyed by Review scope. Missing scopes start closed. */
  readonly reviewFilesVisibleByScope: Record<string, boolean>;
  /** Diff scope whose Commit sheet is open. One sheet at a time, so no per-scope cleanup; a closed or unmatched scope shows none. */
  commitSheetScopeId: string | null;
  /** Whether the open Commit sheet leads with Commit and push, because it was opened for that step. */
  commitSheetPush: boolean;
  /** View mode within the Changes tab (the single rendered view). */
  viewMode: DiffViewMode;
  /**
   * Per-thread remembered Review view, keyed by thread ID. Written when the user
   * picks a view for a thread; read back to restore that pick when returning to
   * the thread. In-memory only; dropped by {@link clearThread}. See ADR-0011.
   */
  readonly reviewViewByThread: Record<string, DiffViewMode>;
  /**
   * Per-thread "the user picked a view" override flag, keyed by thread ID. While
   * unset, the Review default re-evaluates live from the thread's change state;
   * once set, the pick sticks and auto-defaulting stops for that thread. See
   * ADR-0011.
   */
  readonly reviewViewManuallySelectedByThread: Record<string, boolean>;
  /**
   * The Turn view's operand per thread. An absent key follows the latest turn.
   * Persists across view switches so Turn returns to the same pin. In-memory
   * only; dropped by {@link clearThread}.
   */
  readonly selectedTurnByThread: Record<string, ReviewTurnSelection>;
  /**
   * The server's default Branch comparison for the current scope, or null until
   * the pickers resolve it. See `docs/adr/0028-branch-operands-both-sides.md`.
   */
  branchComparison: BranchComparison | null;
  /** The scope key (`workspaceId:threadId`) {@link branchComparison} was resolved for. */
  branchComparisonKey: string | null;
  /**
   * The operands the user picked, by the same scope key as {@link branchComparisonKey}.
   * Kept apart from the default so a re-resolve never clobbers a pick; see
   * {@link branchSelectionFor}.
   */
  branchSelectionByScope: Record<string, BranchSelection>;
  /**
   * The `diffRevision` each scope's {@link branchComparison} was last resolved at,
   * keyed by scope. Store-backed (not a component ref) so the "already resolved for
   * this scope+revision" guard survives a picker remount and skips a redundant
   * re-fetch.
   */
  branchResolvedRevisionByScope: Record<string, number>;
  /**
   * The commit the Commit view's picker has resolved to, by SHA. `null` means
   * the picker has not resolved the current scope yet, or the scope has no
   * commits. This is the Commit comparison's picked operand: the Review toolbar's
   * commit picker writes it, and the Commit diff reads it to render exactly that
   * one commit. Reset when the active view changes so a stale pick never bleeds
   * into the next Commit view.
   */
  selectedCommitSha: string | null;
  /** Diff rendering mode. */
  renderMode: DiffRenderMode;
  /** Bulk expand/collapse command for the Review view's file cards; each FileEntry applies it on nonce change. */
  bulkDiffExpand: { expand: boolean; nonce: number } | null;
  /** File-tree jump request for the active Review scope. `viewKey` pins the request to the view it was issued for (e.g. `turn:<messageId>`), so an outgoing view's list cannot consume a request meant for the incoming one. */
  reviewFileJumpRequest: { scopeId: string; path: string; nonce: number; viewKey?: string } | null;
  /** Per-thread line-wrap preference keyed by thread ID. */
  readonly lineWrapByThread: Record<string, boolean>;
  /** Threads whose Review hides whitespace changes, persisted across reloads. Absent means off. */
  readonly ignoreWhitespaceByThread: Record<string, boolean>;
  /** Turn snapshots keyed by thread ID. */
  snapshotsByThread: Record<string, TurnSnapshot[]>;
  /** Whether snapshots are currently loading, keyed by thread ID. */
  snapshotsLoadingByThread: Record<string, boolean>;
  /** Server-ordered Review turns keyed by thread ID; ordinals survive snapshot expiry. */
  reviewTurnsByThread: Record<string, ReviewTurn[]>;
  /** Why the last turn-list request failed, keyed by thread ID; cleared when a list arrives. */
  reviewTurnsErrorByThread: Record<string, string>;
  /** Whether the Review view menu is open; state bodies open it to offer another view. */
  reviewViewMenuOpen: boolean;
  /**
   * Inline diff cache keyed by `"threadId:source:id:version:filePath"`. Survives
   * component unmounts (panel close/reopen, tab switches) so diffs aren't
   * re-fetched. Scoped by thread to prevent cross-thread collisions.
   */
  inlineDiffCache: Record<string, string>;
  /**
   * Monotonic revision by diff scope (thread id or workspace id). Mutable git
   * views use this to refetch when a turn or filesystem event changes the
   * checkout without changing the visible ref names.
   */
  diffRevisionByScope: Record<string, number>;
  /**
   * Counts HEAD moves the server reported on any checkout. Read it through
   * `selectDiffRevision`, never on its own.
   */
  checkoutEpoch: number;
  /**
   * Effective panel record for a scope: the thread's own record when it has
   * diverged, otherwise the workspace fallback (ADR-0012 copy-on-write read).
   */
  getRightPanel: (workspaceId: string, threadId?: string | null) => RightPanelState;
  /** Effective open/closed state for the panel scope ({@link getRightPanel}). */
  getRightPanelVisible: (workspaceId: string, threadId?: string | null) => boolean;
  /** Toggle the panel for a thread (per-thread) or the threadless shell (workspace). */
  toggleRightPanel: (workspaceId: string, threadId?: string | null) => void;
  /** Open the panel for a thread (per-thread) or the threadless shell (workspace). */
  showRightPanel: (workspaceId: string, threadId?: string | null) => void;
  /** Close the panel for a thread (per-thread) or the threadless shell (workspace). */
  hideRightPanel: (workspaceId: string, threadId?: string | null) => void;
  setRightPanelWidth: (
    workspaceId: string,
    threadId: string | null | undefined,
    width: number,
    source?: "auto" | "user" | "preserve",
  ) => void;
  setRightPanelTab: (workspaceId: string, threadId: string | null | undefined, tab: RightPanelTool) => void;
  setRightPanelTabInstance: (
    workspaceId: string,
    threadId: string | null | undefined,
    instanceId: string,
  ) => void;
  /** Open a tool without changing the active tool or panel visibility. No-op when it is open. */
  ensureRightPanelTab: (
    workspaceId: string,
    threadId: string | null | undefined,
    tab: RightPanelTool,
  ) => void;
  /** Move one tab instance by one bounded position in its scope. */
  reorderRightPanelTab: (
    workspaceId: string,
    threadId: string | null | undefined,
    instanceId: string,
    direction: -1 | 1,
  ) => void;
  /** Close one tab by stable instance identity. */
  closeRightPanelTabInstance: (
    workspaceId: string,
    threadId: string | null | undefined,
    instanceId: string,
  ) => void;
  /**
   * Close (remove) a singleton tab from the open set. When the closed tab was
   * active, focus falls back to the most-recently-opened remaining tab; with
   * none left the panel returns to the card-grid empty state. No-op when the tab
   * is not open. See ADR-0004.
   */
  closeRightPanelTab: (workspaceId: string, threadId: string | null | undefined, tab: RightPanelTool) => void;
  /** Close every tab and hide one right-panel scope while preserving its width. */
  clearRightPanel: (workspaceId: string, threadId: string | null | undefined) => void;
  /**
   * Open one subagent's detail as a rail tab at the end of the subagent group
   * and activate it. Adds the Subagents tool first when it is missing, and
   * closes the oldest inactive subagent tab past {@link SUBAGENT_TAB_LIMIT}.
   * Thread-only: subagent tabs never land in the workspace fallback.
   */
  openSubagentTab: (workspaceId: string, threadId: string, entryId: string) => void;
  /**
   * Open one pull request as a rail tab at the end of the Pull requests group
   * and activate it, or focus the tab it already has. Adds the Pull requests
   * tool first when it is missing, and closes the oldest inactive PR tab past
   * {@link PULL_REQUEST_TAB_LIMIT}. Thread-only, like subagent tabs.
   */
  openPullRequestTab: (workspaceId: string, threadId: string, entryId: string) => void;
  /** Read the persisted Files visibility choice for a Review scope. */
  getReviewFilesVisible: (scopeId: string) => boolean;
  /** Persist an explicit Files visibility choice for a Review scope. */
  setReviewFilesVisible: (scopeId: string, visible: boolean) => void;
  /** Open the Commit sheet for a diff scope, or close it with null. `push` leads the sheet with Commit and push; it resets on every call. */
  setCommitSheetScopeId: (scopeId: string | null, options?: { push?: boolean }) => void;
  setViewMode: (mode: DiffViewMode) => void;
  /**
   * Resolve the Review view a thread should show: the user's sticky pick when
   * they have chosen one, otherwise the change-state default (re-evaluated live
   * from `changeState`). See ADR-0011.
   */
  getReviewView: (
    threadId: string,
    changeState: ReviewChangeState,
    availability: ReviewViewAvailabilityMap,
  ) => DiffViewMode;
  /**
   * Record a manual Review view pick for a thread: stores the view, sets the
   * sticky per-thread override, and makes it the rendered view. Stops live
   * auto-defaulting for that thread. See ADR-0011.
   */
  setReviewViewForThread: (threadId: string, mode: DiffViewMode) => void;
  /**
   * Set the Turn view's operand for a thread: `"latest"` to follow new turns,
   * or the assistant message ID of the turn to pin.
   */
  setReviewTurnForThread: (threadId: string, selection: ReviewTurnSelection) => void;
  /** Apply a freshly resolved default Branch comparison for a scope, recording the revision it was resolved at. */
  resolveBranchComparison: (
    comparison: BranchComparison,
    key: string,
    revision: number,
  ) => void;
  /** Record the user's Branch operands for a scope. Both sides are stored, so one pick pins the pair. */
  setBranchSelection: (key: string, selection: BranchSelection) => void;
  /** Drop the scope's Branch pick so the server default shows again. */
  clearBranchSelection: (key: string) => void;
  /** Set the Commit view's picked operand by SHA, or `null` to fall back to the latest commit. */
  setSelectedCommitSha: (sha: string | null) => void;
  setRenderMode: (mode: DiffRenderMode) => void;
  /** Expand or collapse every file card in the active Review view. */
  setBulkDiffExpand: (expand: boolean) => void;
  /** Ask the active Review file list to reveal one changed file. `viewKey` pins the request to the issuing view (e.g. `turn:<messageId>`); omit for requests any view in the scope may serve. */
  requestReviewFileJump: (scopeId: string, path: string, viewKey?: string) => void;
  /** Drop a consumed or stale Review file-jump request. */
  clearReviewFileJump: () => void;
  getLineWrap: (threadId: string) => boolean;
  toggleLineWrap: (threadId: string) => void;
  /** Whether the thread's Review hides whitespace changes. */
  getIgnoreWhitespace: (threadId: string) => boolean;
  toggleIgnoreWhitespace: (threadId: string) => void;
  setSnapshots: (threadId: string, snapshots: TurnSnapshot[]) => void;
  setSnapshotsLoading: (threadId: string, loading: boolean) => void;
  /** Store the server's turn list for a thread. */
  setReviewTurns: (threadId: string, turns: ReviewTurn[]) => void;
  /** Record that the thread's turn list could not be loaded, or clear it with null when a new request starts. */
  setReviewTurnsError: (threadId: string, detail: string | null) => void;
  /** Open or close the Review view menu. */
  setReviewViewMenuOpen: (open: boolean) => void;
  /** Cache a fetched inline diff so it survives component unmounts. */
  cacheInlineDiff: (threadId: string, source: string, id: string, filePath: string, data: string, cacheVersion: string | number) => void;
  /** Retrieve a cached inline diff, or undefined if not cached. */
  getCachedInlineDiff: (threadId: string, source: string, id: string, filePath: string, cacheVersion: string | number) => string | undefined;
  /** Bump a mutable diff scope so mounted file rows refetch against the latest checkout. */
  bumpDiffRevision: (scopeId: string) => void;
  /** Move the revision of every scope at once, after a HEAD move on some checkout. */
  bumpCheckoutEpoch: () => void;
  /** Persist the omnibox URL for a thread's embedded preview. */
  setPreviewUrlForThread: (threadId: string, url: string) => void;
  clearThread: (threadId: string) => void;
  /** Drop a workspace's persisted panel state (called on workspace deletion). */
  clearWorkspace: (workspaceId: string) => void;
}

/** Zustand store for diff panel and right panel tab state. */
export const useDiffStore = create<DiffState>((set, get) => ({
  previewUrlByThread: {},
  rightPanelByThread: {},
  rightPanelFallbackByWorkspace: {},
  reviewFilesVisibleByScope: readStoredFlags(REVIEW_FILES_VISIBILITY_STORAGE_KEY),
  commitSheetScopeId: null,
  commitSheetPush: false,
  viewMode: "turn",
  reviewViewByThread: {},
  reviewViewManuallySelectedByThread: {},
  selectedTurnByThread: {},
  branchComparison: null,
  branchComparisonKey: null,
  branchSelectionByScope: {},
  branchResolvedRevisionByScope: {},
  selectedCommitSha: null,
  renderMode: "unified",
  bulkDiffExpand: null,
  reviewFileJumpRequest: null,
  lineWrapByThread: {},
  ignoreWhitespaceByThread: readStoredFlags(IGNORE_WHITESPACE_STORAGE_KEY),
  snapshotsByThread: {},
  snapshotsLoadingByThread: {},
  reviewTurnsByThread: {},
  reviewTurnsErrorByThread: {},
  reviewViewMenuOpen: false,
  inlineDiffCache: {},
  diffRevisionByScope: {},
  checkoutEpoch: 0,

  getRightPanel: (workspaceId, threadId) =>
    effectiveRightPanel(get(), workspaceId, threadId),

  getRightPanelVisible: (workspaceId, threadId) =>
    effectiveRightPanel(get(), workspaceId, threadId).visible,

  toggleRightPanel: (workspaceId, threadId) =>
    set((state) => setPanelVisible(state, workspaceId, threadId, undefined)),

  showRightPanel: (workspaceId, threadId) =>
    set((state) => setPanelVisible(state, workspaceId, threadId, true)),

  hideRightPanel: (workspaceId, threadId) =>
    set((state) => setPanelVisible(state, workspaceId, threadId, false)),

  setRightPanelWidth: (workspaceId, threadId, width, source = "user") =>
    set((state) => {
      const current = effectiveRightPanel(state, workspaceId, threadId);
      const nextWidth = clampWidth(width);
      const nextWidthSource = source === "preserve" ? current.widthSource : source;
      if (current.width === nextWidth && current.widthSource === nextWidthSource) return state;
      return writeRightPanel(state, workspaceId, threadId, {
        ...current,
        width: nextWidth,
        widthSource: nextWidthSource,
      });
    }),

  setRightPanelTab: (workspaceId, threadId, tab) =>
    set((state) => {
      const current = effectiveRightPanel(state, workspaceId, threadId);
      // Activating a tab opens it: tabs are singletons created on demand, so
      // focusing one that is not yet open adds it to the open set (the card grid
      // is the create surface). Already-open tabs are just refocused.
      const instanceId = rightPanelSingletonId(tab);
      const currentInstances = rightPanelTabInstances(current);
      const tabInstances = currentInstances.some((instance) => instance.id === instanceId)
        ? currentInstances
        : [...currentInstances, rightPanelToolInstance(tab)];
      const panelUpdate = writeRightPanel(state, workspaceId, threadId, {
        ...current,
        tabInstances,
        activeTabId: instanceId,
      });
      return panelUpdate;
    }),

  setRightPanelTabInstance: (workspaceId, threadId, instanceId) =>
    set((state) => {
      const current = effectiveRightPanel(state, workspaceId, threadId);
      const instance = rightPanelTabInstances(current).find(
        (candidate) => candidate.id === instanceId,
      );
      if (!instance) return {};
      return writeRightPanel(state, workspaceId, threadId, {
        ...current,
        activeTabId: instance.id,
      });
    }),

  ensureRightPanelTab: (workspaceId, threadId, tab) =>
    set((state) => {
      const current = effectiveRightPanel(state, workspaceId, threadId);
      const currentInstances = rightPanelTabInstances(current);
      if (currentInstances.some((instance) => instance.type === tab)) return {};
      return writeRightPanel(state, workspaceId, threadId, {
        ...current,
        tabInstances: [...currentInstances, rightPanelToolInstance(tab)],
      });
    }),

  reorderRightPanelTab: (workspaceId, threadId, instanceId, direction) =>
    set((state) => {
      const current = effectiveRightPanel(state, workspaceId, threadId);
      const currentInstances = rightPanelTabInstances(current);
      const tabInstances = moveTabInstance(currentInstances, instanceId, direction);
      if (!tabInstances) return {};
      return writeRightPanel(state, workspaceId, threadId, {
        ...current,
        tabInstances,
      });
    }),

  closeRightPanelTabInstance: (workspaceId, threadId, instanceId) =>
    set((state) => {
      const current = effectiveRightPanel(state, workspaceId, threadId);
      const currentInstances = rightPanelTabInstances(current);
      const removedIndex = currentInstances.findIndex(
        (instance) => instance.id === instanceId,
      );
      if (removedIndex < 0 || instanceId === PULL_REQUEST_LIST_TAB_ID) return {};
      // Closing Subagents also drops its now-anchorless subagent tabs.
      const tabInstances = arrangeTabInstances(
        currentInstances.filter((instance) => instance.id !== instanceId),
      );
      const activeTabId = current.activeTabId;
      const activeSurvives = tabInstances.some((instance) => instance.id === activeTabId);
      const nextActive = activeSurvives
        ? null
        : (tabInstances[removedIndex] ?? tabInstances[removedIndex - 1] ?? null);
      return writeRightPanel(state, workspaceId, threadId, {
        ...current,
        tabInstances,
        activeTabId: activeSurvives ? activeTabId : nextActive?.id ?? null,
        // Closing the last tab closes the panel; reopening lands on the empty state.
        visible: tabInstances.length > 0 && current.visible,
      });
    }),

  closeRightPanelTab: (workspaceId, threadId, tab) =>
    get().closeRightPanelTabInstance(workspaceId, threadId, rightPanelSingletonId(tab)),

  clearRightPanel: (workspaceId, threadId) =>
    set((state) => {
      const current = effectiveRightPanel(state, workspaceId, threadId);
      return writeRightPanel(state, workspaceId, threadId, {
        ...current,
        visible: false,
        tabInstances: [],
        activeTabId: null,
      });
    }),

  openSubagentTab: (workspaceId, threadId, entryId) =>
    set((state) => {
      const current = effectiveRightPanel(state, workspaceId, threadId);
      const tab = subagentTabInstance(entryId);
      const currentInstances = rightPanelTabInstances(current);
      if (currentInstances.some((instance) => instance.id === tab.id)) {
        return writeRightPanel(state, workspaceId, threadId, { ...current, activeTabId: tab.id });
      }
      const withSubagents = currentInstances.some((instance) => instance.type === "subagents")
        ? currentInstances
        : [...currentInstances, rightPanelToolInstance("subagents")];
      const keepIds = new Set([tab.id, ...(current.activeTabId ? [current.activeTabId] : [])]);
      return writeRightPanel(state, workspaceId, threadId, {
        ...current,
        tabInstances: withinGroupTabLimit(arrangeTabInstances([...withSubagents, tab]), keepIds),
        activeTabId: tab.id,
      });
    }),

  openPullRequestTab: (workspaceId, threadId, entryId) =>
    set((state) => {
      const current = effectiveRightPanel(state, workspaceId, threadId);
      const tab = pullRequestTabInstance(entryId);
      const currentInstances = rightPanelTabInstances(current);
      if (currentInstances.some((instance) => instance.id === tab.id)) {
        return writeRightPanel(state, workspaceId, threadId, { ...current, activeTabId: tab.id });
      }
      const withList = currentInstances.some((instance) => instance.type === "pull-requests")
        ? currentInstances
        : [...currentInstances, rightPanelToolInstance("pull-requests")];
      const keepIds = new Set([tab.id, ...(current.activeTabId ? [current.activeTabId] : [])]);
      return writeRightPanel(state, workspaceId, threadId, {
        ...current,
        tabInstances: withinGroupTabLimit(arrangeTabInstances([...withList, tab]), keepIds),
        activeTabId: tab.id,
      });
    }),
  getReviewFilesVisible: (scopeId) => get().reviewFilesVisibleByScope[scopeId] ?? false,
  setReviewFilesVisible: (scopeId, visible) =>
    set((state) => {
      const reviewFilesVisibleByScope = {
        ...state.reviewFilesVisibleByScope,
        [scopeId]: visible,
      };
      writeStoredFlags(REVIEW_FILES_VISIBILITY_STORAGE_KEY, reviewFilesVisibleByScope);
      return { reviewFilesVisibleByScope };
    }),

  setCommitSheetScopeId: (scopeId, options) => set({ commitSheetScopeId: scopeId, commitSheetPush: options?.push ?? false }),

  setViewMode: (mode) =>
    set({ viewMode: mode, selectedCommitSha: null, reviewFileJumpRequest: null }),
  getReviewView: (threadId, changeState, availability) => {
    const state = get();
    const picked = state.reviewViewManuallySelectedByThread[threadId]
      ? state.reviewViewByThread[threadId]
      : undefined;
    return picked ?? defaultReviewView("thread", changeState, availability);
  },
  setReviewViewForThread: (threadId, mode) =>
    set((s) => ({
      viewMode: mode,
      reviewViewByThread: { ...s.reviewViewByThread, [threadId]: mode },
      reviewViewManuallySelectedByThread: {
        ...s.reviewViewManuallySelectedByThread,
        [threadId]: true,
      },
      selectedCommitSha: null,
      // A jump request belongs to the view it was issued for; a fresh pick
      // drops it so a stale path cannot fire in an unrelated view.
      reviewFileJumpRequest: null,
    })),
  setReviewTurnForThread: (threadId, selection) =>
    set((s) => ({
      selectedTurnByThread: { ...s.selectedTurnByThread, [threadId]: selection },
    })),
  resolveBranchComparison: (comparison, key, revision) =>
    set((s) => ({
      branchComparison: comparison,
      branchComparisonKey: key,
      branchResolvedRevisionByScope: {
        ...s.branchResolvedRevisionByScope,
        [key]: revision,
      },
    })),
  setBranchSelection: (key, selection) =>
    set((s) => ({ branchSelectionByScope: { ...s.branchSelectionByScope, [key]: selection } })),
  clearBranchSelection: (key) =>
    set((s) => {
      const { [key]: _cleared, ...rest } = s.branchSelectionByScope;
      return { branchSelectionByScope: rest };
    }),
  setSelectedCommitSha: (sha) => set({ selectedCommitSha: sha }),
  setRenderMode: (mode) => set({ renderMode: mode }),
  setBulkDiffExpand: (expand) =>
    set((s) => ({ bulkDiffExpand: { expand, nonce: (s.bulkDiffExpand?.nonce ?? 0) + 1 } })),
  requestReviewFileJump: (scopeId, path, viewKey) =>
    set((s) => ({
      reviewFileJumpRequest: {
        scopeId,
        path,
        viewKey,
        nonce: (s.reviewFileJumpRequest?.nonce ?? 0) + 1,
      },
    })),
  clearReviewFileJump: () => set({ reviewFileJumpRequest: null }),
  getLineWrap: (threadId) => get().lineWrapByThread[threadId] ?? DEFAULT_LINE_WRAP,
  toggleLineWrap: (threadId) =>
    set((state) => {
      const current = state.lineWrapByThread[threadId] ?? DEFAULT_LINE_WRAP;
      return {
        lineWrapByThread: {
          ...state.lineWrapByThread,
          [threadId]: !current,
        },
      };
    }),
  getIgnoreWhitespace: (threadId) => get().ignoreWhitespaceByThread[threadId] ?? false,
  toggleIgnoreWhitespace: (threadId) =>
    set((state) => {
      const ignoreWhitespaceByThread = { ...state.ignoreWhitespaceByThread };
      if (ignoreWhitespaceByThread[threadId]) delete ignoreWhitespaceByThread[threadId];
      else ignoreWhitespaceByThread[threadId] = true;
      writeStoredFlags(IGNORE_WHITESPACE_STORAGE_KEY, ignoreWhitespaceByThread);
      return { ignoreWhitespaceByThread };
    }),
  setSnapshots: (threadId, snapshots) =>
    set((s) => ({
      snapshotsByThread: { ...s.snapshotsByThread, [threadId]: snapshots },
      snapshotsLoadingByThread: { ...s.snapshotsLoadingByThread, [threadId]: false },
      inlineDiffCache: omitInlineDiffCacheByPrefix(
        s.inlineDiffCache,
        `${threadId}:cumulative:${threadId}:`,
      ),
    })),
  setSnapshotsLoading: (threadId, loading) =>
    set((s) => ({ snapshotsLoadingByThread: { ...s.snapshotsLoadingByThread, [threadId]: loading } })),
  setReviewTurns: (threadId, turns) =>
    set((s) => {
      const reviewTurnsErrorByThread = { ...s.reviewTurnsErrorByThread };
      delete reviewTurnsErrorByThread[threadId];
      return { reviewTurnsByThread: { ...s.reviewTurnsByThread, [threadId]: turns }, reviewTurnsErrorByThread };
    }),
  setReviewTurnsError: (threadId, detail) =>
    set((s) => {
      if (detail !== null) return { reviewTurnsErrorByThread: { ...s.reviewTurnsErrorByThread, [threadId]: detail } };
      if (!(threadId in s.reviewTurnsErrorByThread)) return s;
      const reviewTurnsErrorByThread = { ...s.reviewTurnsErrorByThread };
      delete reviewTurnsErrorByThread[threadId];
      return { reviewTurnsErrorByThread };
    }),
  setReviewViewMenuOpen: (open) => set({ reviewViewMenuOpen: open }),
  cacheInlineDiff: (threadId, source, id, filePath, data, cacheVersion) =>
    set((s) => ({
      inlineDiffCache: { ...s.inlineDiffCache, [inlineDiffCacheKey(threadId, source, id, filePath, cacheVersion)]: data },
    })),
  getCachedInlineDiff: (threadId, source, id, filePath, cacheVersion) =>
    get().inlineDiffCache[inlineDiffCacheKey(threadId, source, id, filePath, cacheVersion)],
  // Every versioned mutable entry becomes unreachable, so dropping the whole
  // cache costs only refetches of turn patches, on an event that is rare.
  bumpCheckoutEpoch: () => set((s) => ({ checkoutEpoch: s.checkoutEpoch + 1, inlineDiffCache: {} })),
  bumpDiffRevision: (scopeId) =>
    set((s) => ({
      diffRevisionByScope: {
        ...s.diffRevisionByScope,
        [scopeId]: (s.diffRevisionByScope[scopeId] ?? 0) + 1,
      },
      inlineDiffCache: omitInlineDiffCacheByPrefix(s.inlineDiffCache, `${scopeId}:`),
    })),
  setPreviewUrlForThread: (threadId, url) => {
    if (get().previewUrlByThread[threadId] === url) return;
    set((s) => ({
      previewUrlByThread: { ...s.previewUrlByThread, [threadId]: url },
    }));
  },
  clearThread: (threadId) =>
    set((state) => {
      const snapshots = { ...state.snapshotsByThread };
      delete snapshots[threadId];
      const snapshotsLoading = { ...state.snapshotsLoadingByThread };
      delete snapshotsLoading[threadId];
      const reviewTurns = { ...state.reviewTurnsByThread };
      delete reviewTurns[threadId];
      const reviewTurnsErrors = { ...state.reviewTurnsErrorByThread };
      delete reviewTurnsErrors[threadId];
      const previewUrls = { ...state.previewUrlByThread };
      delete previewUrls[threadId];
      const lineWrapByThread = { ...state.lineWrapByThread };
      delete lineWrapByThread[threadId];
      const ignoreWhitespaceByThread = { ...state.ignoreWhitespaceByThread };
      if (threadId in ignoreWhitespaceByThread) {
        delete ignoreWhitespaceByThread[threadId];
        writeStoredFlags(IGNORE_WHITESPACE_STORAGE_KEY, ignoreWhitespaceByThread);
      }
      const rightPanelByThread = { ...state.rightPanelByThread };
      delete rightPanelByThread[threadId];
      const reviewViewByThread = { ...state.reviewViewByThread };
      delete reviewViewByThread[threadId];
      const reviewViewManuallySelectedByThread = { ...state.reviewViewManuallySelectedByThread };
      delete reviewViewManuallySelectedByThread[threadId];
      const selectedTurnByThread = { ...state.selectedTurnByThread };
      delete selectedTurnByThread[threadId];
      const diffRevisionByScope = { ...state.diffRevisionByScope };
      delete diffRevisionByScope[threadId];
      const reviewFilesVisibleByScope = { ...state.reviewFilesVisibleByScope };
      delete reviewFilesVisibleByScope[threadId];
      writeStoredFlags(REVIEW_FILES_VISIBILITY_STORAGE_KEY, reviewFilesVisibleByScope);
      const branchSelectionByScope = omitByKeySuffix(
        state.branchSelectionByScope,
        `:${threadId}`,
      );
      const branchResolvedRevisionByScope = omitByKeySuffix(
        state.branchResolvedRevisionByScope,
        `:${threadId}`,
      );

      const inlineDiffCache = omitInlineDiffCacheByPrefix(state.inlineDiffCache, `${threadId}:`);

      return {
        snapshotsByThread: snapshots,
        snapshotsLoadingByThread: snapshotsLoading,
        reviewTurnsByThread: reviewTurns,
        reviewTurnsErrorByThread: reviewTurnsErrors,
        previewUrlByThread: previewUrls,
        lineWrapByThread,
        ignoreWhitespaceByThread,
        rightPanelByThread,
        reviewViewByThread,
        reviewViewManuallySelectedByThread,
        selectedTurnByThread,
        diffRevisionByScope,
        reviewFilesVisibleByScope,
        branchSelectionByScope,
        branchResolvedRevisionByScope,
        inlineDiffCache,
      };
    }),
  clearWorkspace: (workspaceId) =>
    set((state) => {
      const cachePrefix = `${workspaceId}:`;
      const hasInlineDiffCache = Object.keys(state.inlineDiffCache).some((key) =>
        key.startsWith(cachePrefix),
      );
      const hasBranchScope =
        Object.keys(state.branchSelectionByScope).some((key) =>
          key.startsWith(cachePrefix),
        ) ||
        Object.keys(state.branchResolvedRevisionByScope).some((key) =>
          key.startsWith(cachePrefix),
        );
      if (
        !(workspaceId in state.rightPanelFallbackByWorkspace) &&
        !(workspaceId in state.diffRevisionByScope) &&
        !(workspaceId in state.reviewFilesVisibleByScope) &&
        !hasInlineDiffCache &&
        !hasBranchScope
      ) {
        return {};
      }
      const rightPanelFallbackByWorkspace = { ...state.rightPanelFallbackByWorkspace };
      delete rightPanelFallbackByWorkspace[workspaceId];
      const diffRevisionByScope = { ...state.diffRevisionByScope };
      delete diffRevisionByScope[workspaceId];
      const reviewFilesVisibleByScope = { ...state.reviewFilesVisibleByScope };
      delete reviewFilesVisibleByScope[workspaceId];
      writeStoredFlags(REVIEW_FILES_VISIBILITY_STORAGE_KEY, reviewFilesVisibleByScope);
      return {
        rightPanelFallbackByWorkspace,
        diffRevisionByScope,
        reviewFilesVisibleByScope,
        branchSelectionByScope: omitByKeyPrefix(
          state.branchSelectionByScope,
          cachePrefix,
        ),
        branchResolvedRevisionByScope: omitByKeyPrefix(
          state.branchResolvedRevisionByScope,
          cachePrefix,
        ),
        inlineDiffCache: omitInlineDiffCacheByPrefix(state.inlineDiffCache, cachePrefix),
      };
    }),
}));
