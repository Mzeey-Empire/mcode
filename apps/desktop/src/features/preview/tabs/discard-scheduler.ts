/**
 * Per-session memory-saver scheduler (ADR 0002). Runs the pure
 * `selectTabsToDiscard` policy on a sweep interval while the panel is visible
 * and on a single delayed timer after the panel hides, then disposes the
 * returned tabs' renderers after persisting each tab's validated URL.
 *
 * Hysteresis: the hidden timer is cancelled when the panel reappears, the
 * direct mitigation for the #454 ResizeObserver `visible`-flag flap.
 */

import { BrowserWindow } from "electron";
import { Clock, Effect } from "effect";
import type { BoundaryRunner } from "@mcode/shared/effect";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { getMcodeDir, logger } from "@mcode/shared";
import { SettingsSchema as BundledSettingsSchema } from "@mcode/contracts/models/settings";
import {
  selectTabsToDiscard,
  type WarmTabRef,
  type DiscardConfig,
} from "./discard-policy.js";
import {
  getThreadTabSet,
  type PreviewSession,
  type TabState,
  type ThreadTabSet,
} from "../state/window-session.js";
import {
  findAdoptedWebContentsForWindow,
  requestRendererSurfaceDiscard,
} from "../surfaces/registry.js";
import { validateResumeUrl } from "../navigation/local-file.js";
import { isAllowedPreviewUrl } from "../navigation/policy.js";
import { bumpPerf, setPerf } from "../observability/perf-counters.js";

/** Mirror server-manager's snapshot-aware schema resolution for packaged builds. */
const SettingsSchema =
  globalThis.__v8Snapshot?.contracts?.SettingsSchema ?? BundledSettingsSchema;

/** Fallback thresholds when settings.json is missing or unparseable (matches schema defaults). */
const DEFAULT_CONFIG: DiscardConfig = {
  maxWarm: 3,
  bgIdleMs: 300_000,
  hiddenIdleMs: 60_000,
};

/** Floor for the visible-panel sweep interval so we never spin too hot. */
const SWEEP_INTERVAL_FLOOR_MS = 15_000;

const sessionWork = new WeakMap<PreviewSession, Set<() => void>>();

function startSessionWork(s: PreviewSession, runner: BoundaryRunner<never>, effect: Effect.Effect<void>): () => void {
  const pending = sessionWork.get(s) ?? new Set<() => void>();
  sessionWork.set(s, pending);
  const work = { interrupt: () => {} };
  const stop = () => work.interrupt();
  work.interrupt = runner.start(Effect.scoped(Effect.gen(function* () {
    yield* Effect.acquireRelease(Effect.sync(() => pending.add(stop)), () => Effect.sync(() => {
      pending.delete(stop);
      if (s.discardSweepTimer === stop) s.discardSweepTimer = null;
      if (s.discardHiddenTimer === stop) s.discardHiddenTimer = null;
    }));
    yield* effect;
  })));
  return stop;
}

/** Reads `preview.memorySaver.*` from settings.json, falling back to defaults. */
export function readMemorySaverConfig(): DiscardConfig {
  try {
    const raw = NodeFS.readFileSync(NodePath.join(getMcodeDir(), "settings.json"), "utf-8");
    const parsed = SettingsSchema().safeParse(JSON.parse(raw));
    if (parsed.success) {
      const ms = parsed.data.preview.memorySaver;
      return { maxWarm: ms.maxWarm, bgIdleMs: ms.bgIdleMs, hiddenIdleMs: ms.hiddenIdleMs };
    }
  } catch {
    /* missing / unreadable / invalid JSON -> defaults */
  }
  return DEFAULT_CONFIG;
}

/** Cancels both Memory Saver timers for one Preview session. */
export function clearDiscardTimers(s: PreviewSession): void {
  for (const stop of sessionWork.get(s) ?? []) stop();
  s.discardSweepTimer = null;
  s.discardHiddenTimer = null;
}

/** Enumerates every warm tab across all threads in the session. */
function collectWarmTabs(s: PreviewSession): WarmTabRef[] {
  const out: WarmTabRef[] = [];
  for (const set of s.tabsByThread.values()) {
    for (const tab of set.tabs) {
      if (tab.rendererSurfaceGeneration != null) {
        out.push({ tabId: tab.id, threadId: tab.threadId, lastActiveAt: tab.lastActiveAt });
      }
    }
  }
  return out;
}

/** Active tab id of the active preview thread, or null. */
function activeTabIdOf(s: PreviewSession): string | null {
  if (!s.lastPreviewThreadId) return null;
  return getThreadTabSet(s, s.lastPreviewThreadId)?.activeTabId ?? null;
}

/** Locates a tab by id across all threads. */
function locateTab(s: PreviewSession, tabId: string): { set: ThreadTabSet; tab: TabState } | null {
  for (const set of s.tabsByThread.values()) {
    const tab = set.tabs.find((t) => t.id === tabId);
    if (tab) return { set, tab };
  }
  return null;
}

/**
 * Runs the policy once and disposes the selected tabs. Persists each tab's
 * validated live URL before killing its renderer so re-warm reloads the page.
 */
export function runDiscardSweep(
  win: BrowserWindow,
  s: PreviewSession,
  visible: boolean,
  config: DiscardConfig,
  runner: BoundaryRunner<never>,
): Promise<void> {
  return runner.run(discardSweep(win, s, visible, config));
}

function discardSweep(win: BrowserWindow, s: PreviewSession, visible: boolean, config: DiscardConfig): Effect.Effect<void> {
  return Effect.gen(function* () {
    if (win.isDestroyed() || s.discardSweepInProgress) return;
    yield* Effect.acquireRelease(Effect.sync(() => { s.discardSweepInProgress = true; }), () => Effect.sync(() => { s.discardSweepInProgress = false; }));
    const warm = collectWarmTabs(s);
    setPerf("warmInactiveRuntimeCount", warm.length);
    if (warm.length === 0) return;
    const now = yield* Clock.currentTimeMillis;
    const ids = tabsToDiscard(warm, s, visible, config, now);
    if (ids.length === 0) return;
    for (const id of ids) {
      const located = locateTab(s, id);
      if (!located) continue;
      const safe = yield* Effect.promise(() => liveResumeUrl(win, located.tab));
      if (win.isDestroyed()) return;
      if (safe) located.tab.resumeUrl = safe;
      requestRendererSurfaceDiscard(win, s.workspaceId ?? located.tab.threadId, located.tab.threadId, located.tab.id);
    }

    setPerf("warmInactiveRuntimeCount", collectWarmTabs(s).length);
  }).pipe(Effect.scoped);
}

function tabsToDiscard(
  warm: WarmTabRef[],
  session: PreviewSession,
  visible: boolean,
  config: DiscardConfig,
  now: number,
): string[] {
  return selectTabsToDiscard(
    warm,
    session.lastPreviewThreadId,
    activeTabIdOf(session),
    visible,
    now,
    config,
  );
}

async function liveResumeUrl(win: BrowserWindow, tab: TabState): Promise<string | null> {
  if (tab.rendererSurfaceGeneration == null) return null;
  const guest = findAdoptedWebContentsForWindow(
    win.id,
    tab.threadId,
    tab.id,
    tab.rendererSurfaceGeneration,
  );
  if (!guest) return null;
  try {
    const live = guest.getURL();
    return await validateResumeUrl(isAllowedPreviewUrl(live) ? live : null);
  } catch {
    /* guest may be tearing down; keep the last known resumeUrl */
    return null;
  }
}

/**
 * Panel became visible: cancel any pending hidden-discard (hysteresis) and
 * start the background-idle sweep if it is not already running. The sweep
 * interval is fixed at start time, so a `bgIdleMs` settings change only takes
 * effect after the panel is next hidden and reshown.
 */
export function onPreviewVisible(win: BrowserWindow, s: PreviewSession, runner: BoundaryRunner<never>): void {
  if (s.discardHiddenTimer) {
    s.discardHiddenTimer();
    s.discardHiddenTimer = null;
    bumpPerf("inactiveTabSuspendCancelled");
  }
  if (s.discardSweepTimer) return;
  const cfg = readMemorySaverConfig();
  const interval = Math.max(SWEEP_INTERVAL_FLOOR_MS, Math.floor(cfg.bgIdleMs / 2));
  s.discardSweepTimer = startSessionWork(s, runner, Effect.gen(function* () {
    while (true) {
      yield* Effect.sleep(interval);
      startSessionWork(s, runner, discardSweep(win, s, true, readMemorySaverConfig()));
    }
  }));
  bumpPerf("inactiveTabSuspendScheduled");
}

/**
 * Panel hidden: stop the sweep and schedule a single delayed trim. Stamps the
 * active tab fresh so the tab the user just left survives as part of the MRU
 * working set. The timer is cancelled by `onPreviewVisible` if the panel
 * returns within `hiddenIdleMs` (the #454 flap mitigation).
 */
export function onPreviewHidden(win: BrowserWindow, s: PreviewSession, runner: BoundaryRunner<never>): void {
  if (s.discardSweepTimer) {
    s.discardSweepTimer();
    s.discardSweepTimer = null;
  }
  if (s.discardHiddenTimer) return;

  const activeId = activeTabIdOf(s);
  const cfg = readMemorySaverConfig();
  s.discardHiddenTimer = startSessionWork(s, runner, Effect.gen(function* () {
    if (activeId) {
      const located = locateTab(s, activeId);
      if (located) located.tab.lastActiveAt = yield* Clock.currentTimeMillis;
    }
    yield* Effect.sleep(cfg.hiddenIdleMs);
    s.discardHiddenTimer = null;
    yield* discardSweep(win, s, false, readMemorySaverConfig());
  }));
  bumpPerf("inactiveTabSuspendScheduled");
  logger.info("Preview: hidden discard scheduled", { hiddenIdleMs: cfg.hiddenIdleMs });
}
