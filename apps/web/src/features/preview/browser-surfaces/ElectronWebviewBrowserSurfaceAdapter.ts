import { BROWSER_TAB_INFO_STRING_MAX } from "@mcode/contracts/models/browser-tab";
import { browserPartitionFor } from "@mcode/shared/browser-partition";
import { BrowserSurfaceWaits } from "@/transport/browserSurfaceHostLayer";
import type {
  PreviewSurfaceBridge,
  PreviewSurfaceBridgeResult,
  PreviewSurfaceNavigation,
  PreviewSurfaceRef,
  PreviewTabsBridge,
} from "@/transport/desktop-bridge";
import type {
  BrowserSurfaceAdapter,
  BrowserSurfaceAdapterEvent,
  BrowserSurfaceAdapterEventPayload,
  BrowserSurfaceAdapterFactory,
  BrowserSurfaceDisposalReason,
  BrowserSurfaceIdentity,
  BrowserSurfacePresentation,
} from "./BrowserSurfaceHost";

const MAX_ADDRESS = BROWSER_TAB_INFO_STRING_MAX.url;
const MAX_TITLE = BROWSER_TAB_INFO_STRING_MAX.title;
const MAX_FAVICON = BROWSER_TAB_INFO_STRING_MAX.faviconUrl;
const INERT_URL_PREFIX = "about:blank#";

/** Options for the renderer-owned Electron webview Browser surface adapter. */
export interface ElectronWebviewBrowserSurfaceAdapterOptions {
  readonly root?: HTMLElement | null;
  readonly document?: Document;
  readonly bridge?: PreviewSurfaceBridge;
  readonly tabsBridge?: Pick<PreviewTabsBridge, "list">;
  readonly title?: string;
  readonly onHumanInput?: (identity: BrowserSurfaceIdentity, generation: number) => void;
  /** Receives the guest document's scroll offset each time it settles on a frame. */
  readonly onGuestScroll?: (identity: BrowserSurfaceIdentity, scroll: { readonly x: number; readonly y: number }) => void;
}

interface ElectronWebviewElement extends HTMLElement {
  src: string;
  referrerPolicy: string;
  canGoBack(): boolean;
  canGoForward(): boolean;
}

type WebviewEvent = Event & {
  readonly isMainFrame?: boolean;
  readonly isInPlace?: boolean;
  readonly url?: unknown;
  readonly validatedURL?: unknown;
  readonly title?: unknown;
  readonly favicons?: unknown;
  readonly errorCode?: unknown;
  readonly errorDescription?: unknown;
  readonly channel?: unknown;
  readonly args?: readonly unknown[];
};

const PREVIEW_GUEST_HUMAN_INPUT_CHANNEL = "mcode:browser-human-input";
const PREVIEW_GUEST_SCROLL_CHANNEL = "mcode:browser-scroll";
const HUMAN_INPUT_KINDS = new Set(["keyboard", "pointer", "touch", "wheel"]);
const ADOPTION_DISCOVERY_ATTEMPTS = 40;
const ADOPTION_DISCOVERY_RETRY_MS = 50;
const ATTACHMENT_TIMEOUT_MS = 30_000;

/** Validates an absolute address that Electron main will authorize again before loading. */
export function normalizeElectronWebviewSurfaceAddress(address: string): string {
  if (address.length > MAX_ADDRESS) throw new TypeError("Browser surface address exceeds the maximum length");
  let parsed: URL;
  try {
    parsed = new URL(address);
  } catch {
    throw new TypeError("Browser surface address must be an absolute URL");
  }
  if (!["http:", "https:", "file:"].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new TypeError("Electron Browser surface address must use HTTP(S) or file without credentials");
  }
  return parsed.href;
}

function opaqueToken(): string {
  const cryptoRef = globalThis.crypto;
  if (typeof cryptoRef?.randomUUID === "function") return cryptoRef.randomUUID();
  if (typeof cryptoRef?.getRandomValues !== "function") {
    throw new Error("Secure randomness is required for Browser surface adoption");
  }
  const bytes = cryptoRef.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function surfaceRef(identity: BrowserSurfaceIdentity, generation: number): PreviewSurfaceRef {
  return { identity, generation };
}

function bounded(value: unknown, max: number): string | null {
  return typeof value === "string" && value.length > 0 ? value.slice(0, max) : null;
}

/**
 * A guest can commit a URL with userinfo that every Mcode navigation path refuses.
 * Dropping it here keeps that address out of state that is later navigated to, matching
 * the page's own `location.href`.
 */
function withoutCredentials(address: string): string {
  if (!address.includes("@")) return address;
  let parsed: URL;
  try {
    parsed = new URL(address);
  } catch {
    return address;
  }
  if (!parsed.username && !parsed.password) return address;
  parsed.username = "";
  parsed.password = "";
  return parsed.href;
}

function eventAddress(event: WebviewEvent): string | null {
  const address = bounded(event.url, MAX_ADDRESS) ?? bounded(event.validatedURL, MAX_ADDRESS);
  return !address || address.startsWith(INERT_URL_PREFIX) ? null : withoutCredentials(address);
}

function mainFrame(event: WebviewEvent): boolean {
  return event.isMainFrame !== false;
}

function bridgeFromWindow(): PreviewSurfaceBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return window.desktopBridge?.preview?.surface;
}

function asResult(result: PreviewSurfaceBridgeResult | undefined): boolean {
  return result?.ok === true;
}

/** Adapter that owns one Electron `<webview>` and emits generation-bound semantic events. */
export class ElectronWebviewBrowserSurfaceAdapter implements BrowserSurfaceAdapter {
  private readonly listeners = new Set<(event: BrowserSurfaceAdapterEvent) => void>();
  private readonly documentRef: Document;
  private readonly bridge: PreviewSurfaceBridge;
  private readonly surface: PreviewSurfaceRef;
  private readonly adoptionToken: string;
  private readonly preparePromise: Promise<PreviewSurfaceBridgeResult>;
  private adoptionPromise: Promise<boolean> | null = null;
  private readonly waits = new BrowserSurfaceWaits();
  private cancelAttachmentDeadline: (() => void) | undefined;
  private attached = false;
  private discoveryAttemptsRemaining = 0;
  private readonly adoptionWaiters = new Set<(adopted: boolean) => void>();
  private pendingAddress: string | null = null;
  private adopted = false;
  private unavailable = false;
  private disposed = false;
  private disposalReason: BrowserSurfaceDisposalReason = "dispose";
  private visible = false;
  private readonly frame: ElectronWebviewElement;
  private readonly onHumanInput?: ElectronWebviewBrowserSurfaceAdapterOptions["onHumanInput"];
  private readonly onGuestScroll?: ElectronWebviewBrowserSurfaceAdapterOptions["onGuestScroll"];

  /** Creates and mounts a blank Electron webview for one identity and generation. */
  public constructor(
    private readonly identity: BrowserSurfaceIdentity,
    private readonly generation: number,
    options: ElectronWebviewBrowserSurfaceAdapterOptions = {},
  ) {
    this.documentRef = options.document ?? document;
    this.bridge = options.bridge ?? bridgeFromWindow() ?? (() => {
      throw new Error("Electron Browser surface bridge is unavailable");
    })();
    this.onHumanInput = options.onHumanInput;
    this.onGuestScroll = options.onGuestScroll;
    this.surface = surfaceRef(identity, generation);
    this.adoptionToken = opaqueToken();
    this.frame = this.waits.acquire(
      () => this.documentRef.createElement("webview") as ElectronWebviewElement,
      () => this.releaseResources(),
    );
    this.frame.src = `${INERT_URL_PREFIX}${this.adoptionToken}`;
    this.frame.setAttribute("src", this.frame.src);
    this.frame.title = options.title ?? "Browser surface";
    this.frame.setAttribute("partition", browserPartitionFor(identity.workspaceId));
    this.frame.setAttribute("allowpopups", "");
    this.frame.setAttribute("aria-hidden", "true");
    this.frame.dataset.testid = "electron-browser-surface-webview";
    this.frame.dataset.workspaceId = identity.workspaceId;
    this.frame.dataset.scopeKind = identity.scope.kind;
    this.frame.dataset.scopeId = identity.scope.id;
    this.frame.dataset.tabId = identity.tabId;
    this.frame.dataset.generation = String(generation);
    this.frame.referrerPolicy = "no-referrer";
    this.frame.style.position = "fixed";
    this.frame.style.left = "-20000px";
    this.frame.style.top = "0";
    this.frame.style.width = "1px";
    this.frame.style.height = "1px";
    this.frame.style.border = "0";
    this.frame.style.visibility = "hidden";
    this.frame.style.pointerEvents = "none";
    this.frame.addEventListener("did-attach", this.onDidAttach);
    this.frame.addEventListener("did-start-navigation", this.onNavigationStarted);
    this.frame.addEventListener("did-start-loading", this.onLoadStarted);
    this.frame.addEventListener("did-stop-loading", this.onLoadStopped);
    this.frame.addEventListener("did-navigate", this.onNavigated);
    this.frame.addEventListener("did-navigate-in-page", this.onNavigated);
    this.frame.addEventListener("did-fail-load", this.onLoadFailed);
    this.frame.addEventListener("page-title-updated", this.onTitleUpdated);
    this.frame.addEventListener("page-favicon-updated", this.onFaviconUpdated);
    this.frame.addEventListener("dom-ready", this.onDomReady);
    this.frame.addEventListener("ipc-message", this.onIpcMessage);
    this.frame.addEventListener("render-process-gone", this.onRenderProcessGone);
    this.preparePromise = this.registerScopeAndPrepare(options.tabsBridge ?? window.desktopBridge?.preview?.tabs)
      .catch(() => ({ ok: false as const, error: "Surface preparation failed" }));
    const root = options.root ?? this.documentRef.body;
    void this.preparePromise.then((result) => {
      if (this.disposed) return;
      if (!result.ok) {
        this.attachmentFailed();
        return;
      }
      this.cancelAttachmentDeadline = this.waits.deadline(ATTACHMENT_TIMEOUT_MS, () => this.attachmentFailed());
      root?.appendChild(this.frame);
      // Refused attachments emit no did-attach; cold session setup gets its own deadline.
      this.startAdoption();
    });
  }

  private async registerScopeAndPrepare(tabs: Pick<PreviewTabsBridge, "list"> | undefined): Promise<PreviewSurfaceBridgeResult> {
    if (tabs) {
      const scopeRegistration = await tabs.list(this.identity.scope.id, this.identity.workspaceId);
      if (!scopeRegistration.ok) return scopeRegistration;
    }
    if (this.disposed) return { ok: false, error: "Surface disposed" };
    return this.bridge.prepare({ surface: this.surface, adoptionToken: this.adoptionToken });
  }

  /** Returns the owned webview for host placement and lifecycle integration. */
  public get element(): ElectronWebviewElement {
    return this.frame;
  }

  /** Materializes this adapter; preparation gates attachment of its webview. */
  public create(): void {
    if (this.disposed) return;
    void this.preparePromise.then((result) => {
      if (
        !result.ok &&
        result.error === "stale-generation" &&
        Number.isSafeInteger(result.nextGeneration) &&
        result.nextGeneration! > this.generation
      ) {
        this.emit({ type: "surface-lost", nextGeneration: result.nextGeneration });
      }
    });
  }

  /** Presents the webview at bounded host coordinates. */
  public present(presentation: BrowserSurfacePresentation = { left: 0, top: 0, width: 1, height: 1 }): void {
    if (this.disposed) return;
    this.frame.style.left = `${presentation.left}px`;
    this.frame.style.top = `${presentation.top}px`;
    this.frame.style.width = `${presentation.width}px`;
    this.frame.style.height = `${presentation.height}px`;
    this.frame.style.transformOrigin = "top left";
    this.frame.style.transform = presentation.scale === undefined ? "" : `scale(${presentation.scale})`;
    this.frame.style.zIndex = presentation.zIndex === undefined ? "" : String(presentation.zIndex);
    const coveredRight = presentation.coveredRight ?? 0;
    const topRightRadius = coveredRight > 0 ? "0px" : "var(--radius-md)";
    this.frame.style.clipPath =
      `inset(0px ${coveredRight}px 0px 0px round 0px ${topRightRadius} 0px 0px)`;
    this.frame.style.visibility = "visible";
    this.visible = true;
    this.frame.style.pointerEvents = presentation.inputEnabled === false ? "none" : "auto";
    this.frame.setAttribute("aria-hidden", presentation.accessible === false ? "true" : "false");
  }

  /** Hides the webview without changing its guest document. */
  public hide(): void {
    if (this.disposed) return;
    if (this.visible && this.adopted) {
      void this.bridge.hidden({ surface: this.surface }).catch(() => undefined);
    }
    this.visible = false;
    this.frame.style.visibility = "hidden";
    this.frame.style.pointerEvents = "none";
    this.frame.setAttribute("aria-hidden", "true");
  }

  /** Requests main-process navigation after trusted adoption. */
  public async navigate(address: string): Promise<void> {
    if (this.disposed) return;
    const normalized = normalizeElectronWebviewSurfaceAddress(address);
    if (this.unavailable) {
      this.emit({ type: "load-failed", mainFrame: true, address: normalized, error: "Preview is unavailable" });
      return;
    }
    this.emit({ type: "navigation-started", mainFrame: true, address: normalized });
    if (!this.adopted) {
      this.pendingAddress = normalized;
      await this.waitForAdoption();
      return;
    }
    await this.sendNavigation(normalized);
  }

  /** Subscribes to semantic adapter events. */
  public subscribe(listener: (event: BrowserSurfaceAdapterEvent) => void): () => void {
    if (this.disposed) return () => undefined;
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Removes native listeners, releases the exact surface generation, and detaches the webview. */
  public dispose(reason: BrowserSurfaceDisposalReason = "dispose"): void {
    if (this.disposed) return;
    this.disposalReason = reason;
    this.waits.close();
  }

  private releaseResources(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.resolveAdoptionWaiters(false);
    this.frame.removeEventListener("did-attach", this.onDidAttach);
    this.frame.removeEventListener("did-start-navigation", this.onNavigationStarted);
    this.frame.removeEventListener("did-start-loading", this.onLoadStarted);
    this.frame.removeEventListener("did-stop-loading", this.onLoadStopped);
    this.frame.removeEventListener("did-navigate", this.onNavigated);
    this.frame.removeEventListener("did-navigate-in-page", this.onNavigated);
    this.frame.removeEventListener("did-fail-load", this.onLoadFailed);
    this.frame.removeEventListener("page-title-updated", this.onTitleUpdated);
    this.frame.removeEventListener("page-favicon-updated", this.onFaviconUpdated);
    this.frame.removeEventListener("dom-ready", this.onDomReady);
    this.frame.removeEventListener("ipc-message", this.onIpcMessage);
    this.frame.removeEventListener("render-process-gone", this.onRenderProcessGone);
    this.listeners.clear();
    // Main must finish its last-view capture before Electron destroys the guest.
    void Promise.resolve(this.bridge.release({ surface: this.surface, reason: this.disposalReason }))
      .catch(() => undefined)
      .finally(() => this.frame.remove());
    this.frame.style.visibility = "hidden";
    this.frame.style.pointerEvents = "none";
    this.frame.setAttribute("aria-hidden", "true");
    if (!this.adopted) this.frame.remove();
  }

  private waitForAdoption(): Promise<boolean> {
    if (this.adopted) return Promise.resolve(true);
    if (this.unavailable) return Promise.resolve(false);
    return new Promise((resolve) => this.adoptionWaiters.add(resolve));
  }

  private resolveAdoptionWaiters(adopted: boolean): void {
    for (const resolve of this.adoptionWaiters) resolve(adopted);
    this.adoptionWaiters.clear();
  }

  private attachmentFailed(): void {
    this.cancelAttachmentDeadline?.();
    this.unavailable = true;
    this.resolveAdoptionWaiters(false);
    this.emit({ type: "load-failed", mainFrame: true, error: "Preview is unavailable" });
  }

  private readonly onDidAttach = (): void => {
    if (this.disposed || this.adopted || this.unavailable) return;
    this.cancelAttachmentDeadline?.();
    this.attached = true;
    this.discoveryAttemptsRemaining = ADOPTION_DISCOVERY_ATTEMPTS;
    this.startAdoption();
  };

  private startAdoption(): void {
    if (this.disposed || this.adopted || this.unavailable || this.adoptionPromise) return;
    this.discoveryAttemptsRemaining = ADOPTION_DISCOVERY_ATTEMPTS;
    this.adoptionPromise = this.adoptAfterPreparation().finally(() => { this.adoptionPromise = null; });
  }

  private async discoverGuest(): Promise<PreviewSurfaceBridgeResult> {
    let result: PreviewSurfaceBridgeResult = {
      ok: false,
      error: "Surface adoption failed",
    };
    while (this.discoveryAttemptsRemaining > 0) {
      this.discoveryAttemptsRemaining -= 1;
      result = await Promise.resolve(this.bridge.adopt({
        surface: this.surface,
        adoptionToken: this.adoptionToken,
      })).catch(() => ({ ok: false as const, error: "Surface adoption failed" }));
      if (result.ok || result.error !== "guest-not-found" || this.disposed || this.unavailable) break;
      if (!await this.waits.sleep(ADOPTION_DISCOVERY_RETRY_MS)) break;
    }
    return result;
  }

  private async adoptAfterPreparation(): Promise<boolean> {
    if (!asResult(await this.preparePromise) || this.disposed) {
      this.resolveAdoptionWaiters(false);
      return false;
    }
    const result = await this.discoverGuest();
    if (this.disposed || this.unavailable) return false;
    if (!result.ok) {
      if (result.error === "guest-not-found" && !this.attached) return false;
      this.attachmentFailed();
      return false;
    }
    this.adopted = true;
    this.cancelAttachmentDeadline?.();
    const pendingAddress = this.pendingAddress;
    this.pendingAddress = null;
    if (pendingAddress) await this.sendNavigation(pendingAddress);
    this.resolveAdoptionWaiters(true);
    return true;
  }

  private async sendNavigation(address: string): Promise<void> {
    const navigation: PreviewSurfaceNavigation = { kind: "address", address };
    const result = await Promise.resolve(this.bridge.navigate({
      surface: this.surface,
      navigation,
    })).catch(() => ({ ok: false as const, error: "Navigation failed", errorCode: undefined }));
    if (!asResult(result)) {
      this.emit({
        type: "load-failed",
        mainFrame: true,
        address,
        error: result.ok ? undefined : result.error,
        ...(result.ok || result.errorCode === undefined ? {} : { errorCode: result.errorCode }),
      });
    }
  }

  private emit(event: BrowserSurfaceAdapterEventPayload): void {
    if (this.disposed) return;
    const complete = { ...event, identity: this.identity, generation: this.generation } as BrowserSurfaceAdapterEvent;
    for (const listener of this.listeners) listener(complete);
  }

  // did-start-loading carries no address, so without this a clicked link has no pending address and the host drops its load failure as stale.
  private readonly onNavigationStarted = (event: Event): void => {
    const typed = event as WebviewEvent;
    const address = eventAddress(typed);
    if (!address || typed.isMainFrame !== true || typed.isInPlace === true) return;
    this.emit({ type: "navigation-started", mainFrame: true, address });
  };

  private readonly onLoadStarted = (event: Event): void => {
    const typed = event as WebviewEvent;
    this.emit({ type: "load-started", mainFrame: mainFrame(typed), address: eventAddress(typed) ?? undefined });
  };

  private readonly onLoadStopped = (event: Event): void => {
    const typed = event as WebviewEvent;
    this.emit({ type: "load-stopped", mainFrame: mainFrame(typed), address: eventAddress(typed) ?? undefined });
  };

  private readonly onNavigated = (event: Event): void => {
    const typed = event as WebviewEvent;
    const address = eventAddress(typed);
    if (!address) return;
    this.emit({ type: "navigation-committed", mainFrame: mainFrame(typed), address });
    this.emitNavigationState();
    if (address.startsWith("about:") || address.startsWith("chrome-error:")) {
      this.emit({ type: "title-updated", title: null });
      this.emit({ type: "favicon-updated", favicon: null });
    }
  };

  private readonly onLoadFailed = (event: Event): void => {
    const typed = event as WebviewEvent;
    const errorCode = typeof typed.errorCode === "string" || typeof typed.errorCode === "number"
      ? typed.errorCode
      : undefined;
    this.emit({
      type: "load-failed",
      mainFrame: mainFrame(typed),
      address: eventAddress(typed) ?? undefined,
      error: bounded(typed.errorDescription, 500) ?? undefined,
      ...(errorCode === undefined ? {} : { errorCode }),
      expected: errorCode === -3 || errorCode === "ERR_ABORTED",
    });
  };

  private readonly onTitleUpdated = (event: Event): void => {
    const title = bounded((event as WebviewEvent).title, MAX_TITLE);
    this.emit({ type: "title-updated", title });
  };

  private readonly onFaviconUpdated = (event: Event): void => {
    const favicons = (event as WebviewEvent).favicons;
    const favicon = Array.isArray(favicons) ? bounded(favicons[0], MAX_FAVICON) : null;
    this.emit({ type: "favicon-updated", favicon });
  };

  private readonly onDomReady = (): void => {
    this.emit({ type: "document-access", access: "unknown" });
    this.emitNavigationState();
  };

  private emitNavigationState(): void {
    this.emit({
      type: "navigation-state",
      navigation: {
        canGoBack: this.frame.canGoBack(),
        canGoForward: this.frame.canGoForward(),
      },
    });
  }

  private readonly onIpcMessage = (event: Event): void => {
    const typed = event as WebviewEvent;
    if (typed.channel === PREVIEW_GUEST_SCROLL_CHANNEL) {
      this.forwardGuestScroll(typed.args?.[0]);
      return;
    }
    if (typed.channel === PREVIEW_GUEST_HUMAN_INPUT_CHANNEL) this.forwardHumanInput(typed.args?.[0]);
  };

  private forwardHumanInput(message: unknown): void {
    if (!message || typeof message !== "object" || Array.isArray(message)) return;
    const kind = (message as { readonly kind?: unknown }).kind;
    if (typeof kind !== "string" || !HUMAN_INPUT_KINDS.has(kind)) return;
    this.onHumanInput?.(this.identity, this.generation);
  }

  private forwardGuestScroll(message: unknown): void {
    if (!message || typeof message !== "object" || Array.isArray(message)) return;
    const { x, y } = message as { readonly x?: unknown; readonly y?: unknown };
    if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) return;
    this.onGuestScroll?.(this.identity, { x, y });
  }

  private readonly onRenderProcessGone = (): void => {
    this.emit({ type: "surface-lost" });
  };
}

/** Options that create one Electron webview adapter per complete identity and generation. */
export type ElectronWebviewBrowserSurfaceAdapterFactoryOptions = ElectronWebviewBrowserSurfaceAdapterOptions;

/** Creates an Electron webview adapter factory for a renderer surface root. */
export function createElectronWebviewBrowserSurfaceAdapterFactory(
  options: ElectronWebviewBrowserSurfaceAdapterFactoryOptions = {},
): BrowserSurfaceAdapterFactory {
  return (identity, generation) => new ElectronWebviewBrowserSurfaceAdapter(identity, generation, options);
}

/** Alias for integrations that use the shorter Electron surface adapter name. */
export const createElectronWebviewSurfaceAdapterFactory = createElectronWebviewBrowserSurfaceAdapterFactory;
