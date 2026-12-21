import type { McodeTransport } from "./types";
import { makeBoundaryRunner, type BoundaryRunner } from "@mcode/shared/effect";
import { Data, Effect, Layer, ManagedRuntime } from "effect";
import { DesktopPower, makeDesktopPowerLayer, type DesktopPowerControl } from "@/lib/desktop-power";
import { PreviewNoteSnapshots, makePreviewNoteSnapshotsLayer, type PreviewNoteSnapshotsControl } from "@/features/preview/notes/previewNoteSnapshotsService";
import { ThreadSubscriptions, makeThreadSubscriptionsLayer, type ThreadSubscriptionsControl } from "./threadSubscriptionsLayer";
import { ConversationHydration, makeConversationHydrationLayer, type ConversationHydrationControl } from "./conversationHydrationLayer";
import { DraftSubmissions, makeDraftSubmissionsLayer, type DraftSubmissionsControl } from "./draftSubmissionsLayer";
import { PullRequestSavedCopySync, makePullRequestSavedCopySyncLayer, type PullRequestSavedCopySyncControl } from "./pullRequestSavedCopySyncLayer";
import { ShikiWorkers, makeShikiWorkerLayer, type ShikiWorkersControl } from "./shikiWorkerLayer";
import { MaterialIcons, makeMaterialIconsLayer, type MaterialIconsControl } from "./materialIconsLayer";
import { PlanDraftSessions, makePlanDraftSessionsLayer, type PlanDraftSessionsControl } from "./planDraftSessionsLayer";
import { TerminalClients, type TerminalClientControl } from "./terminalClientLayer";
import { BrowserAutomationHosts, makeBrowserAutomationHostLayer, type BrowserAutomationHostsControl } from "./browserAutomationHostLayer";
import { BrowserSurfaceWaitOwners, makeBrowserSurfaceHostLayer } from "./browserSurfaceHostLayer";
import { reportLaunchMark } from "./launch-marks";
import { makeWsTransportLayer, WsTransportService, type WsTransportFacade } from "./ws-transport";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { scanPortRangeEffect, AUTH_TOKEN_STORAGE_KEY } from "./scan-port-range";
import { useProviderModelsStore } from "@/stores/providerModelsStore";
import { useProviderAvailabilityStore } from "@/stores/providerAvailabilityStore";
import { useProviderStatusStore } from "@/stores/providerStatusStore";

/** Re-exported transport and domain types for use across the web app. */
export type { McodeTransport, Workspace, Thread, Message, ToolCall, HookExecution, GitBranch, GitRemoteUrl, WorktreeInfo, PermissionMode, InteractionMode, AttachmentMeta, StoredAttachment, ProviderCatalogRequest, ProviderCatalogSnapshot, PrInfo, PullRequestCapabilities, PullRequestCapabilityLimitation, PullRequestError, PullRequestIdentity, PullRequestRelationship, PullRequestState, PullRequestSummary, PullRequestFile, PullRequestFileChangeType, PullRequestFilePatchStatus, PullRequestPatchResult, ToolCallRecord, ThoughtSegmentRecord, HookExecutionRecord, Settings, PartialSettings, PlanAnswer, TerminalProfileList, TerminalWorkspacePreference, TerminalPreferencesResult } from "./types";
export { PERMISSION_MODES, INTERACTION_MODES } from "./types";
export type { WorkspaceEnvironmentDocument, WorkspaceEnvironmentReadResult } from "./types";
export { pushEmitter } from "./ws-transport";
export { RpcError } from "./ws-transport";

/** Default server URL when running standalone (no Electron shell). */
const DEFAULT_SERVER_URL = "ws://localhost:19400";
const RUNTIME_CONTRACT_ENDPOINT = "/__mcode_runtime/ports.json";

/** Inclusive-min / exclusive-max port window scanned when no backend is pinned. */
const SERVER_SCAN_MIN = 19400;
const SERVER_SCAN_MAX = 19800;

/**
 * Parse an explicit port out of a server URL, or null when the URL is empty,
 * has no explicit port, or is unparseable. Pure (no env access) so it is unit
 * testable; `getPinnedServerPort` supplies the env value.
 */
export function parseServerPort(url: string | undefined): number | null {
  if (!url) return null;
  try {
    const parsed = new URL(url, "http://localhost");
    const port = Number.parseInt(parsed.port, 10);
    return Number.isInteger(port) && port > 0 ? port : null;
  } catch {
    return null;
  }
}

/**
 * Read the port pinned by `VITE_SERVER_URL`, or null when it is unset.
 *
 * When a backend is pinned (dev / demo / standalone-against-a-known-server),
 * reconnect must target only that port. A full-range scan here once let a dev
 * page whose pinned backend had dropped silently reattach to a different server
 * on the range — including a production app — and mutate its database. Returning
 * the pinned port lets `discoverServerUrl` fail visibly instead of wandering.
 */
export function getPinnedServerPort(): number | null {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const envUrl = (import.meta as any).env?.VITE_SERVER_URL as string | undefined;
  return parseServerPort(envUrl);
}

/**
 * Decide which `[min, max)` port window a browser-mode reconnect should scan.
 *
 * When a backend is pinned, the window is exactly that one port so reconnect can
 * never latch onto a different server. When nothing is pinned (standalone /
 * production build, where `VITE_SERVER_URL` is unset), it falls back to the full
 * range — preserving the original behavior. Pure so the branch is unit testable.
 */
export function getReconnectScanRange(pinnedPort: number | null): { min: number; max: number } {
  if (pinnedPort !== null) {
    return { min: pinnedPort, max: pinnedPort + 1 };
  }
  return { min: SERVER_SCAN_MIN, max: SERVER_SCAN_MAX };
}

/** Returns whether this browser build must bind only to its paired worktree server. */
export function isSingleInstanceDev(): boolean {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const raw = (import.meta as any).env?.VITE_MCODE_SINGLE_INSTANCE as string | undefined;
  return raw === "true" || raw === "1";
}

function requireRecord(value: unknown, message: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(message);
  return value as Record<string, unknown>;
}

function requireServerPort(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value <= 0 ||
    value > 65_535
  ) {
    throw new Error("Runtime contract has an invalid serverPort");
  }
  return value;
}

function requireNonEmptyString(
  record: Record<string, unknown>,
  key: string,
  message: string,
): string {
  const value = record[key];
  if (typeof value !== "string" || value.length === 0) throw new Error(message);
  return value;
}

/**
 * Builds the single-instance WebSocket URL from the worktree runtime contract.
 *
 * This browser-side validation intentionally mirrors the Node script contract
 * because the JSON is fetched at runtime and must be checked before it can drive
 * a WebSocket URL.
 */
export function buildSingleInstanceServerUrl(contract: unknown): string {
  const record = requireRecord(contract, "Runtime contract must be an object");
  const serverPort = requireServerPort(record.serverPort);
  const instanceToken = requireNonEmptyString(
    record,
    "instanceToken",
    "Runtime contract is missing instanceToken",
  );
  const worktreeIdentity = requireNonEmptyString(
    record,
    "worktreeIdentity",
    "Runtime contract is missing worktreeIdentity",
  );
  const seedLogin = requireRecord(record.seedLogin, "Runtime contract is missing seedLogin");
  const token = requireNonEmptyString(seedLogin, "token", "Runtime contract is missing seedLogin.token");

  const url = new URL(`ws://127.0.0.1:${serverPort}`);
  url.searchParams.set("token", token);
  url.searchParams.set("instanceToken", instanceToken);
  url.searchParams.set("worktree", worktreeIdentity);
  return url.toString();
}

async function readSingleInstanceServerUrl(signal?: AbortSignal): Promise<string> {
  const response = await fetch(RUNTIME_CONTRACT_ENDPOINT, { cache: "no-store", signal });
  if (!response.ok) {
    throw new Error(`Runtime contract unavailable: ${response.status}`);
  }
  return buildSingleInstanceServerUrl(await response.json());
}

/** How long to wait for the WebSocket to connect before giving up. */
const CONNECT_TIMEOUT_MS = 5000;

let transport: WsTransportFacade | null = null;
let transportRuntime: ManagedRuntime.ManagedRuntime<WsTransportService | DesktopPower | PreviewNoteSnapshots | ThreadSubscriptions | ConversationHydration | PlanDraftSessions | DraftSubmissions | PullRequestSavedCopySync | ShikiWorkers | MaterialIcons | TerminalClients | BrowserAutomationHosts | BrowserSurfaceWaitOwners, never> | null = null;
let desktopPower: DesktopPowerControl | null = null;
let previewNoteSnapshots: PreviewNoteSnapshotsControl | null = null;
let threadSubscriptions: ThreadSubscriptionsControl | null = null;
let hydration: ConversationHydrationControl | null = null;
let planSessions: PlanDraftSessionsControl | null = null;
let submissions: DraftSubmissionsControl | null = null;
let savedCopySync: PullRequestSavedCopySyncControl | null = null;
let shiki: ShikiWorkersControl | null = null;
let icons: MaterialIconsControl | null = null;
let terminalClients: TerminalClientControl | null = null;
let browserAutomationHosts: BrowserAutomationHostsControl | null = null;
let disposal: Promise<void> | null = null;
let generation = 0;

class ServerDiscoveryFailed extends Data.TaggedError("ServerDiscoveryFailed") {}

function discoverServerUrl(): Effect.Effect<string | null> {
  return Effect.suspend(() => {
    if (window.desktopBridge?.getServerUrl) {
      const getServerUrl = window.desktopBridge.getServerUrl;
      return Effect.tryPromise({
        try: () => getServerUrl().then((info) => info.url),
        catch: () => new ServerDiscoveryFailed(),
      }).pipe(Effect.catchTag("ServerDiscoveryFailed", () => Effect.succeed(null)));
    }
    if (isSingleInstanceDev()) {
      return Effect.tryPromise({
        try: (signal) => readSingleInstanceServerUrl(signal),
        catch: () => new ServerDiscoveryFailed(),
      }).pipe(Effect.catchTag("ServerDiscoveryFailed", () => Effect.succeed(null)));
    }
    const savedToken = localStorage.getItem(AUTH_TOKEN_STORAGE_KEY) ?? "";
    const { min, max } = getReconnectScanRange(getPinnedServerPort());
    return scanPortRangeEffect(min, max, savedToken);
  });
}

/**
 * Resolve the WebSocket server URL and IPC path.
 *
 * In Electron, `window.desktopBridge.getServerUrl()` returns the URL and IPC
 * path of the server spawned by the main process. In standalone / dev mode we
 * fall back to an environment variable or the default localhost URL.
 */
async function resolveServerUrl(): Promise<{ url: string; ipcPath: string }> {
  if (window.desktopBridge?.getServerUrl) {
    try {
      const connection = await window.desktopBridge.getServerUrl();
      reportLaunchMark("urlReceived");
      return connection;
    } catch {
      // fall through
    }
  }

  if (isSingleInstanceDev()) {
    return { url: await readSingleInstanceServerUrl(), ipcPath: "" };
  }

  // Vite injects env vars prefixed with VITE_
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const envUrl = (import.meta as any).env?.VITE_SERVER_URL as string | undefined;

  return { url: envUrl || DEFAULT_SERVER_URL, ipcPath: "" };
}

let initPromise: Promise<McodeTransport> | null = null;
const transportCleanups = new Set<() => void>();

/** Retain a renderer resource until initialization fails or the transport is disposed. */
export function onTransportDispose(cleanup: () => void): void {
  transportCleanups.add(cleanup);
}

function releaseTransportResources(): void {
  for (const cleanup of transportCleanups) cleanup();
  transportCleanups.clear();
}

/**
 * Initialize the WebSocket transport. Resolves the server URL once and
 * creates a persistent connection. Subsequent calls return the same instance.
 */
export async function initTransport(): Promise<McodeTransport> {
  if (disposal) {
    await disposal;
    return initTransport();
  }
  if (transport) return transport;
  if (initPromise) return initPromise;

  const initializingGeneration = generation;
  const onPageHide = (event: PageTransitionEvent) => {
    if (!event.persisted) void disposeTransport();
  };
  window.addEventListener("pagehide", onPageHide);
  onTransportDispose(() => window.removeEventListener("pagehide", onPageHide));
  initPromise = resolveServerUrl().then(async ({ url, ipcPath }) => {
    if (initializingGeneration !== generation) throw new Error("Renderer is shutting down");
    // Persist the auth token from the initial URL so browser-mode reconnects
    // can re-discover the server with a valid token after a restart.
    try {
      const parsedUrl = new URL(url, "http://localhost");
      const token = parsedUrl.searchParams.get("token");
      if (token) localStorage.setItem(AUTH_TOKEN_STORAGE_KEY, token);
    } catch { /* ignore parse errors */ }

    // Users install or upgrade a CLI in another window; returning to Mcode is the moment to look for it again.
    const recheckCliProblems = () => void useProviderAvailabilityStore.getState().recheckCliProblems();
    window.addEventListener("focus", recheckCliProblems);
    onTransportDispose(() => window.removeEventListener("focus", recheckCliProblems));
    const runtime: ManagedRuntime.ManagedRuntime<WsTransportService | DesktopPower | PreviewNoteSnapshots | ThreadSubscriptions | ConversationHydration | PlanDraftSessions | DraftSubmissions | PullRequestSavedCopySync | ShikiWorkers | MaterialIcons | TerminalClients | BrowserAutomationHosts | BrowserSurfaceWaitOwners, never> = ManagedRuntime.make(Layer.mergeAll(makeMaterialIconsLayer({ run: (program) => runner.run(program), start: (program) => runner.start(program) }), makeShikiWorkerLayer({ run: (program) => runner.run(program), start: (program) => runner.start(program) }), makePullRequestSavedCopySyncLayer({ run: (program) => runner.run(program), start: (program) => runner.start(program) }), makeBrowserSurfaceHostLayer({ run: (program) => runner.run(program), start: (program) => runner.start(program) }), makeDraftSubmissionsLayer({ run: (program) => runner.run(program), start: (program) => runner.start(program) }), makePlanDraftSessionsLayer({ run: (program) => runner.run(program), start: (program) => runner.start(program) }), makeConversationHydrationLayer({ run: (program) => runner.run(program), start: (program) => runner.start(program) }), makeBrowserAutomationHostLayer({ run: (program) => runner.run(program), start: (program) => runner.start(program) }), makeDesktopPowerLayer({
      start: (program) => runner.start(program),
    }), makePreviewNoteSnapshotsLayer({ run: (program) => runner.run(program), start: (program) => runner.start(program) }), makeThreadSubscriptionsLayer({ run: (program) => runner.run(program), start: (program) => runner.start(program) })).pipe(Layer.provideMerge(makeWsTransportLayer(url, {
      onStatusChange: (status) => {
        useConnectionStore.getState().setStatus(status);
        // Re-fetch settings on reconnect so stale state from a server restart
        // is replaced with the latest values.
        if (status === "connected") {
          void useSettingsStore.getState().fetch();
          void useProviderModelsStore.getState().initialize();
          void useProviderAvailabilityStore.getState().fetch();
          void useProviderStatusStore.getState().fetch();
        }
      },
      discoverServerUrlEffect: discoverServerUrl(),
      ipcPush: Boolean(ipcPath),
      onDispose: releaseTransportResources,
    }, {
      runner: { run: (program) => runner.run(program) },
      dispose: disposeTransport,
    }))));
    const runner: BoundaryRunner<WsTransportService | DesktopPower | PreviewNoteSnapshots | ThreadSubscriptions | ConversationHydration | PlanDraftSessions | DraftSubmissions | PullRequestSavedCopySync | ShikiWorkers | MaterialIcons | TerminalClients | BrowserAutomationHosts | BrowserSurfaceWaitOwners> = makeBoundaryRunner(runtime);
    transportRuntime = runtime;
    transport = { ...runtime.runSync(WsTransportService), dispose: disposeTransport };
    desktopPower = runtime.runSync(DesktopPower);
    previewNoteSnapshots = runtime.runSync(PreviewNoteSnapshots);
    threadSubscriptions = runtime.runSync(ThreadSubscriptions);
    hydration = runtime.runSync(ConversationHydration);
    planSessions = runtime.runSync(PlanDraftSessions);
    submissions = runtime.runSync(DraftSubmissions);
    savedCopySync = runtime.runSync(PullRequestSavedCopySync);
    shiki = runtime.runSync(ShikiWorkers);
    icons = runtime.runSync(MaterialIcons);
    terminalClients = runtime.runSync(TerminalClients);
    browserAutomationHosts = runtime.runSync(BrowserAutomationHosts);
    const initializedTransport = transport;

    await initializedTransport.waitForConnection(CONNECT_TIMEOUT_MS);
    await initializedTransport.terminalCapabilities();
    if (initializingGeneration !== generation) throw new Error("Renderer is shutting down");
    return initializedTransport;
  }).catch(async (error: unknown) => {
    if (initializingGeneration === generation) await disposeTransport();
    throw error;
  });

  return initPromise;
}

/** Releases the transport runtime and allows a later initialization. */
export function disposeTransport(): Promise<void> {
  if (disposal) return disposal;
  generation++;
  const runtime = transportRuntime;
  const power = desktopPower;
  const snapshots = previewNoteSnapshots;
  const subscriptions = threadSubscriptions;
  const conversation = hydration;
  const plans = planSessions;
  const drafts = submissions;
  const savedCopies = savedCopySync;
  const highlights = shiki;
  const material = icons;
  const terminals = terminalClients;
  const browserHosts = browserAutomationHosts;
  const closingTransport = transport;
  const features = [power, snapshots, subscriptions, conversation, plans, drafts, savedCopies, highlights, material, terminals, browserHosts];
  for (const feature of features) feature?.closeAdmission();
  transport = null;
  transportRuntime = null;
  desktopPower = null;
  previewNoteSnapshots = null;
  threadSubscriptions = null;
  hydration = null;
  planSessions = null;
  submissions = null;
  savedCopySync = null;
  shiki = null;
  icons = null;
  terminalClients = null;
  browserAutomationHosts = null;
  initPromise = null;
  releaseTransportResources();
  disposal = (async () => {
    // Feature finalizers may still need the connection for their last RPCs.
    if (runtime) {
      for (const feature of features) {
        if (feature) await makeBoundaryRunner(runtime).run(feature.dispose);
      }
    }
    closingTransport?.close();
    await runtime?.dispose();
  })().finally(() => { disposal = null; });
  return disposal;
}

/**
 * Return the transport instance synchronously.
 *
 * Throws if `initTransport()` has not been called and resolved yet.
 * This preserves the existing call-site contract where stores and
 * components call `getTransport()` without awaiting.
 */
export function getTransport(): McodeTransport {
  if (!transport) {
    throw new Error(
      "Transport not initialized. Call initTransport() at app startup before accessing getTransport().",
    );
  }
  return transport;
}

/** Returns whether the synchronous transport instance is ready for use. */
export function hasTransport(): boolean {
  return transport !== null;
}
