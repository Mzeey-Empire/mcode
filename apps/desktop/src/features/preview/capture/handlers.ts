/**
 * Screenshot capture, guest page context extraction, and capture payload construction
 * for the embedded BrowserSurfaceHost page.
 */

import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import { BrowserWindow, app, ipcMain, type WebContents } from "electron";
import { Data, Effect, Result } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { clampMcodeBrowserCaptureV2, MCODE_BROWSER_CAPTURE_V2_STRING_MAX, type McodeBrowserCaptureV2 } from "@mcode/contracts/models/browser-preview";
import { type AttachmentMeta } from "@mcode/contracts/models/attachment";
import { redactMcodeBrowserCaptureV2 } from "@mcode/shared";
import { type Bounds, type PreviewSession, type CaptureFinishResult, sessions, getSession } from "../state/window-session.js";
import { persistBrowserCaptureSpill } from "./spill-store.js";
import { resolveActivePreviewWebContents } from "../surfaces/active-web-contents.js";

/**
 * Outcome of capturing the visible preview viewport as a PNG attachment.
 * Alias of {@link CaptureFinishResult} for public export; the type is defined in
 * preview-session to avoid a circular dependency.
 */
export type PreviewPictureReferenceResult = CaptureFinishResult;

/** Hard cap per guest-derived string before redaction so hostile pages cannot exhaust memory. */
const GUEST_TEXT_SAFETY_MAX = 500_000;

class CaptureFailed extends Data.TaggedError("CaptureFailed")<{ readonly cause: unknown }> {}

let captureRunner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary };

/** Maximum number of console lines buffered per session. */
export const PREVIEW_CONSOLE_BUFFER_MAX = 48;

/** Maximum length of a single console line stored in the buffer. */
export const PREVIEW_CONSOLE_LINE_MAX = 480;

/** Maximum number of failed request entries buffered per session. */
export const PREVIEW_FAILED_REQUEST_MAX = 24;

/** Max length for selector hints after guest + main sanitization (keeps prompts small, bounds CSS injection). */
export const SELECTOR_HINT_MAX_LEN = 512;

/** Guest-run: visible text, headings, interactive outline, scroll and layout viewport metrics. */
const CAPTURE_PAGE_CONTEXT_JS = `(function () {
  try {
    var de = document.documentElement;
    var body = document.body;
    var vw = Math.max(0, de.clientWidth || 0);
    var vh = Math.max(0, de.clientHeight || 0);
    var sx = window.scrollX || 0;
    var sy = window.scrollY || 0;
    var vt = "";
    if (body) {
      vt = (body.innerText || "").replace(/\\s+/g, " ").trim();
    }
    if (vt.length > 12000) vt = vt.slice(0, 12000) + String.fromCharCode(10) + "...[truncated]";
    var ho = [];
    var hs = document.querySelectorAll("h1,h2,h3,h4,h5,h6");
    for (var i = 0; i < hs.length && i < 80; i++) {
      var t = (hs[i].textContent || "").trim().replace(/\\s+/g, " ");
      if (!t) continue;
      ho.push(hs[i].tagName.toUpperCase() + ": " + t.slice(0, 200));
    }
    var headingOutline = ho.slice(0, 60).join(String.fromCharCode(10));
    if (headingOutline.length > 4000) headingOutline = headingOutline.slice(0, 4000) + String.fromCharCode(10) + "...[truncated]";
    var io = [];
    var els = document.querySelectorAll('a[href],button,input:not([type=hidden]),select,textarea,[role=button],[role=link],[role=tab]');
    function isVisible(el) {
      var r = el.getBoundingClientRect();
      if (r.width < 1 && r.height < 1) return false;
      var st = window.getComputedStyle(el);
      if (st.visibility === "hidden" || st.display === "none") return false;
      return true;
    }
    function visibleLabel(el) {
      var lab = el.getAttribute("aria-label");
      if (lab && lab.trim()) return lab.trim();
      var tag = el.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA") {
        var ph = el.placeholder || "";
        if (ph.trim()) return ph.trim();
        return String(el.name || el.type || "input");
      }
      var tx = (el.textContent || "").trim().replace(/\\s+/g, " ");
      if (tx) return tx.slice(0, 80);
      return String(el.getAttribute("href") || "");
    }
    for (var j = 0, seen = 0; j < els.length && seen < 120; j++) {
      var el = els[j];
      if (!isVisible(el)) continue;
      seen++;
      io.push("- [" + (el.getAttribute("role") || el.tagName.toLowerCase()) + "] " + visibleLabel(el).slice(0, 120));
    }
    var interactiveOutline = io.join(String.fromCharCode(10));
    if (interactiveOutline.length > 8000) interactiveOutline = interactiveOutline.slice(0, 8000) + String.fromCharCode(10) + "...[truncated]";
    return JSON.stringify({
      visibleText: vt,
      headingOutline: headingOutline,
      interactiveOutline: interactiveOutline,
      scrollX: sx,
      scrollY: sy,
      layoutWidth: vw,
      layoutHeight: vh
    });
  } catch (e) {
    return JSON.stringify({ error: "context-failed" });
  }
})()`;

type GuestPageContextPayload = {
  visibleText?: string;
  headingOutline?: string;
  interactiveOutline?: string;
  scrollX?: number;
  scrollY?: number;
  layoutWidth?: number;
  layoutHeight?: number;
  error?: string;
};

/**
 * Executes CAPTURE_PAGE_CONTEXT_JS in the guest and returns the parsed result,
 * or null if the webContents is gone or the script throws.
 */
function captureGuestPageContextForCapture(
  webContents: WebContents,
): Effect.Effect<GuestPageContextPayload | null> {
  return Effect.gen(function* () {
    if (webContents.isDestroyed()) return null;
    const raw: unknown = yield* Effect.tryPromise(() => webContents.executeJavaScript(CAPTURE_PAGE_CONTEXT_JS, true));
    return yield* Effect.try(() => {
      const text = typeof raw === "string" ? raw : JSON.stringify(raw);
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== "object") return null;
      return parsed as GuestPageContextPayload;
    });
  }).pipe(Effect.catch(() => Effect.succeed(null)));
}

/** Strips control chars from visible text shipped to the model (guest innerText). */
function scrubVisibleTextForOutbound(s: string): string {
  return s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
}

/** Removes disallowed characters and nested executable-ish blobs from excerpt text shipped to the model. */
export function scrubHtmlExcerptForOutbound(s: string): string {
  let t = s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
  t = t.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "<!-- stripped -->");
  t = t.replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, "<!-- stripped -->");
  t = t.replace(/<iframe\b[^>]*\/?>/gi, "<!-- stripped -->");
  return t;
}

/** Strips control chars and bounds length; defense in depth if guest output is abnormal. */
export function sanitizeSelectorHintFromGuest(s: string | null | undefined): string | null {
  if (s == null || typeof s !== "string") return null;
  const t = s.replace(/[\u0000-\u001F\u007F]/g, "").trim();
  if (t.length === 0) return null;
  return t.length > SELECTOR_HINT_MAX_LEN ? t.slice(0, SELECTOR_HINT_MAX_LEN) : t;
}

/**
 * Appends a console message from the guest to the session buffer, capping at PREVIEW_CONSOLE_BUFFER_MAX.
 */
export function pushPreviewConsoleLine(s: PreviewSession, level: number, message: string): void {
  if (s.consoleBuffer.length >= PREVIEW_CONSOLE_BUFFER_MAX) {
    s.consoleBuffer.shift();
  }
  const kind = level >= 3 ? "error" : level === 2 ? "warning" : "log";
  const line = `${kind}: ${message.replace(/[\u0000-\u001F\u007F]/g, " ")}`.slice(0, PREVIEW_CONSOLE_LINE_MAX);
  s.consoleBuffer.push(line);
}

/**
 * Appends a failed network request entry to the session buffer, capping at PREVIEW_FAILED_REQUEST_MAX.
 */
export function pushFailedRequest(
  s: PreviewSession,
  entry: { url: string; statusCode: number; resourceType: string },
): void {
  if (s.failedRequestBuffer.length >= PREVIEW_FAILED_REQUEST_MAX) {
    s.failedRequestBuffer.shift();
  }
  s.failedRequestBuffer.push(entry);
}

/**
 * Returns a snapshot of the failed request buffer formatted for McodeBrowserCaptureV2,
 * or undefined when the buffer is empty.
 */
export function snapshotFailedRequestsForCapture(s: PreviewSession): McodeBrowserCaptureV2["failedRequests"] {
  if (s.failedRequestBuffer.length === 0) return undefined;
  return s.failedRequestBuffer.map((e) => ({
    url: e.url.length > 2048 ? e.url.slice(0, 2048) : e.url,
    statusCode: e.statusCode,
    resourceType: e.resourceType,
  }));
}

/** Joins recent main-process console lines for v2 capture (last chars if very long). */
export function formatConsoleTail(buffer: readonly string[]): string | undefined {
  if (buffer.length === 0) return undefined;
  const joined = buffer.join("\n").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
  if (joined.length === 0) return undefined;
  return joined.length > 4000 ? joined.slice(-4000) : joined;
}

/**
 * Caps a guest-derived string at GUEST_TEXT_SAFETY_MAX to prevent hostile pages
 * from exhausting memory before redaction.
 */
function safetyCapGuestText(s: string): string {
  return s.length <= GUEST_TEXT_SAFETY_MAX ? s : s.slice(0, GUEST_TEXT_SAFETY_MAX);
}

/**
 * Returns true when any redacted text field exceeds the clamp threshold,
 * meaning a spill file is needed to carry the full content.
 */
function captureNeedsSpillPostRedact(c: McodeBrowserCaptureV2): boolean {
  const m = MCODE_BROWSER_CAPTURE_V2_STRING_MAX;
  return (
    (!!c.htmlExcerpt && c.htmlExcerpt.length > m.htmlExcerpt) ||
    (!!c.visibleTextExcerpt && c.visibleTextExcerpt.length > m.visibleTextExcerpt) ||
    (!!c.headingOutline && c.headingOutline.length > m.headingOutline) ||
    (!!c.interactiveOutlineExcerpt && c.interactiveOutlineExcerpt.length > m.interactiveOutlineExcerpt) ||
    (!!c.consoleTail && c.consoleTail.length > m.consoleTail)
  );
}

/** Full viewport bounds in guest-relative CSS pixels. */
export function viewportBoundsFallback(viewWidth: number, viewHeight: number): Bounds {
  return { x: 0, y: 0, width: Math.max(1, viewWidth), height: Math.max(1, viewHeight) };
}

/**
 * Parses an unknown value as a Bounds record, returning null if any field is missing or non-finite.
 */
export function parseBoundsRecord(b: unknown): Bounds | null {
  if (!b || typeof b !== "object") return null;
  const bb = b as Record<string, unknown>;
  const values = [bb.x, bb.y, bb.width, bb.height];
  if (!values.every((value) => typeof value === "number" && Number.isFinite(value))) return null;
  return { x: values[0] as number, y: values[1] as number, width: values[2] as number, height: values[3] as number };
}

/**
 * Clamps a rect so it fits within (0,0,maxW,maxH), flooring all coordinates.
 */
export function clampRectInPlace(rect: Bounds, maxW: number, maxH: number): Bounds {
  let { x, y, width, height } = rect;
  x = Math.max(0, Math.floor(x));
  y = Math.max(0, Math.floor(y));
  width = Math.floor(width);
  height = Math.floor(height);
  width = Math.min(width, Math.max(0, maxW - x));
  height = Math.min(height, Math.max(0, maxH - y));
  return { x, y, width, height };
}

/** Sanitized hostname (or fallback) used in capture filenames for the preview tab. */
export function previewCaptureFileStem(pageUrl: string): string {
  try {
    const u = new URL(pageUrl);
    if (u.protocol === "http:" || u.protocol === "https:") {
      const host = u.hostname
        .replace(/[^\w.-]+/g, "_")
        .replace(/^_+|_+$/g, "")
        .slice(0, 48);
      if (host) return host;
    }
  } catch {
    /* use fallback stem */
  }
  return "page";
}

/** Typed capture envelope aligned with PNG bytes for outbound prompt augmentation (v2 adds text outline and console tail). */
type CaptureExtras = {
  captureKind?: "viewport" | "region" | "element";
  selectorHint?: string | null;
  htmlExcerpt?: string | null;
  elementStyle?: McodeBrowserCaptureV2["elementStyle"] | null;
};

function createCapturePayload(webContents: WebContents, boundsCss: Bounds, extras: CaptureExtras | undefined): McodeBrowserCaptureV2 {
  return {
    schemaVersion: 2,
    pageUrl: webContents.getURL(),
    pageTitle: webContents.getTitle() ?? "",
    capturedAt: new Date().toISOString(),
    bounds: { ...boundsCss },
    selectorHint:
      extras?.selectorHint != null ? sanitizeSelectorHintFromGuest(String(extras.selectorHint)) : null,
  };
}

function applyCaptureExtras(out: McodeBrowserCaptureV2, extras: CaptureExtras | undefined, tail: string | undefined): void {
  applyCaptureKind(out, extras);
  applyHtmlExcerpt(out, extras?.htmlExcerpt);
  applyConsoleTail(out, tail);
  applyElementStyle(out, extras?.elementStyle);
}

function applyCaptureKind(out: McodeBrowserCaptureV2, extras: CaptureExtras | undefined): void {
  if (extras?.captureKind !== undefined) out.captureKind = extras.captureKind;
}

function applyHtmlExcerpt(out: McodeBrowserCaptureV2, excerpt: string | null | undefined): void {
  if (!excerpt) return;
  const scrubbed = scrubHtmlExcerptForOutbound(excerpt);
  if (scrubbed.length > 0) out.htmlExcerpt = safetyCapGuestText(scrubbed);
}

function applyConsoleTail(out: McodeBrowserCaptureV2, tail: string | undefined): void {
  if (tail) out.consoleTail = tail;
}

function applyElementStyle(out: McodeBrowserCaptureV2, style: McodeBrowserCaptureV2["elementStyle"] | null | undefined): void {
  if (style && Object.keys(style).length > 0) out.elementStyle = style;
}

function appendCaptureText(out: McodeBrowserCaptureV2, field: "visibleTextExcerpt" | "headingOutline" | "interactiveOutlineExcerpt", value: string | undefined): void {
  if (!value) return;
  const scrubbed = scrubVisibleTextForOutbound(value);
  if (scrubbed.length > 0) out[field] = safetyCapGuestText(scrubbed);
}

function appendGuestContext(out: McodeBrowserCaptureV2, context: GuestPageContextPayload | null): void {
  if (!context || context.error) return;
  appendCaptureText(out, "visibleTextExcerpt", context.visibleText);
  appendCaptureText(out, "headingOutline", context.headingOutline);
  appendCaptureText(out, "interactiveOutlineExcerpt", context.interactiveOutline);
  appendViewportScroll(out, context);
  appendLayoutViewport(out, context);
}

function appendViewportScroll(out: McodeBrowserCaptureV2, context: GuestPageContextPayload): void {
  if (typeof context.scrollX !== "number" || !Number.isFinite(context.scrollX)) return;
  const scrollY = typeof context.scrollY === "number" && Number.isFinite(context.scrollY) ? context.scrollY : 0;
  out.viewportScroll = { scrollX: context.scrollX, scrollY };
}

function appendLayoutViewport(out: McodeBrowserCaptureV2, context: GuestPageContextPayload): void {
  if (typeof context.layoutWidth !== "number" || !Number.isFinite(context.layoutWidth)) return;
  if (typeof context.layoutHeight !== "number" || !Number.isFinite(context.layoutHeight)) return;
  out.layoutViewport = { width: Math.max(0, context.layoutWidth), height: Math.max(0, context.layoutHeight) };
}

function persistCaptureSpillIfNeeded(
  capture: McodeBrowserCaptureV2,
  workspaceId: string | null,
): Effect.Effect<McodeBrowserCaptureV2, CaptureFailed> {
  return Effect.gen(function* () {
    const clamped = clampMcodeBrowserCaptureV2(capture);
    const id = workspaceId?.trim() ?? "";
    if (!id || !captureNeedsSpillPostRedact(capture)) return clamped;
    const spill = yield* Effect.tryPromise({
      try: () => persistBrowserCaptureSpill(id, capture),
      catch: (cause) => new CaptureFailed({ cause }),
    });
    if (!spill) return clamped;
    clamped.spillAppDataPath = spill.appDataPath;
    clamped.spillAbsolutePath = spill.absolutePath;
    return clamped;
  });
}

/** Builds a bounded, redacted Browser Capture v2 payload from an adopted guest. */
export async function buildBrowserCapturePayload(
  webContents: WebContents,
  boundsCss: Bounds,
  consoleBuffer: readonly string[],
  failedRequests: McodeBrowserCaptureV2["failedRequests"],
  workspaceId: string | null,
  extras?: CaptureExtras,
): Promise<McodeBrowserCaptureV2> {
  const result = await captureRunner.run(Effect.result(buildBrowserCapturePayloadEffect(webContents, boundsCss, consoleBuffer, failedRequests, workspaceId, extras)));
  // Preserve the Promise API's original rejection for overlay callers.
  return Result.getOrThrowWith(result, (error) => error.cause);
}

function buildBrowserCapturePayloadEffect(
  webContents: WebContents,
  boundsCss: Bounds,
  consoleBuffer: readonly string[],
  failedRequests: McodeBrowserCaptureV2["failedRequests"],
  workspaceId: string | null,
  extras?: CaptureExtras,
): Effect.Effect<McodeBrowserCaptureV2, CaptureFailed> {
  return Effect.gen(function* () {
    const context = yield* captureGuestPageContextForCapture(webContents);
    const redacted = yield* Effect.try({
      try: () => {
        const tail = formatConsoleTail(consoleBuffer);
        const out = createCapturePayload(webContents, boundsCss, extras);
        applyCaptureExtras(out, extras, tail);
        appendGuestContext(out, context);
        if (failedRequests && failedRequests.length > 0) {
          out.failedRequests = failedRequests;
        }
        return redactMcodeBrowserCaptureV2(out);
      },
      catch: (cause) => new CaptureFailed({ cause }),
    });
    return yield* persistCaptureSpillIfNeeded(redacted, workspaceId);
  });
}

/**
 * Registers the webRequest.onCompleted interceptor for the given Electron session
 * to track failed HTTP/HTTPS responses per-session.
 */
export function registerWebRequestInterceptor(partition: Electron.Session): void {
  partition.webRequest.onCompleted({ urls: ["http://*/*", "https://*/*"] }, recordFailedPreviewRequest);
}

function failedPreviewRequest(details: Electron.OnCompletedListenerDetails): { webContentsId: number; url: string; statusCode: number; resourceType: string } | null {
  const statusCode = details.statusCode ?? 0;
  if (statusCode > 0 && statusCode < 400) return null;
  if (details.webContentsId == null) return null;
  if (!details.url.startsWith("http://") && !details.url.startsWith("https://")) return null;
  return {
    webContentsId: details.webContentsId,
    url: details.url.length > 2048 ? details.url.slice(0, 2048) : details.url,
    statusCode,
    resourceType: String(details.resourceType ?? "other").slice(0, 32),
  };
}

function recordFailedPreviewRequest(details: Electron.OnCompletedListenerDetails): void {
  const request = failedPreviewRequest(details);
  if (!request) return;
  for (const session of sessions.values()) {
    const activeWebContents = resolveActivePreviewWebContents(session);
    if (!activeWebContents || activeWebContents.id !== request.webContentsId) continue;
    pushFailedRequest(session, request);
    return;
  }
}

interface ActiveCapture {
  readonly session: PreviewSession;
  readonly webContents: WebContents;
}

function activeCapture(event: Electron.IpcMainInvokeEvent): ActiveCapture | PreviewPictureReferenceResult {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed()) return { ok: false, error: "no-window" };
  const session = getSession(win);
  const webContents = resolveActivePreviewWebContents(session);
  return webContents ? { session, webContents } : { ok: false, error: "no-preview" };
}

function isCaptureError(value: ActiveCapture | PreviewPictureReferenceResult): value is PreviewPictureReferenceResult {
  return "ok" in value;
}

function persistCapturedPng(webContents: WebContents, prefix: string): Effect.Effect<{ meta: AttachmentMeta; bytes: Uint8Array } | PreviewPictureReferenceResult, CaptureFailed> {
  return Effect.gen(function* () {
    const image = yield* Effect.tryPromise({
      try: () => webContents.capturePage(),
      catch: (cause) => new CaptureFailed({ cause }),
    });
    const buffer = yield* Effect.try({ try: () => image.toPNG(), catch: (cause) => new CaptureFailed({ cause }) });
    if (buffer.length === 0) return { ok: false, error: "empty-capture" };
    const { id, stem, tempDir, tempPath } = yield* Effect.try({
      try: () => {
        const id = NodeCrypto.randomUUID();
        const stem = previewCaptureFileStem(webContents.getURL());
        const tempDir = NodePath.join(app.getPath("temp"), "mcode-attachments");
        return { id, stem, tempDir, tempPath: NodePath.join(tempDir, `${id}.png`) };
      },
      catch: (cause) => new CaptureFailed({ cause }),
    });
    yield* Effect.tryPromise({
      try: () => NodeFSPromises.mkdir(tempDir, { recursive: true }),
      catch: (cause) => new CaptureFailed({ cause }),
    });
    yield* Effect.tryPromise({
      try: (signal) => NodeFSPromises.writeFile(tempPath, buffer, { signal }),
      catch: (cause) => new CaptureFailed({ cause }),
    });
    return {
      meta: { id, name: `${prefix}-${stem}-${Date.now()}.png`, mimeType: "image/png", sizeBytes: buffer.length, sourcePath: tempPath },
      bytes: Uint8Array.from(buffer),
    };
  });
}

function buildPictureResult(capture: ActiveCapture, prefix: string, bounds: Bounds): Effect.Effect<PreviewPictureReferenceResult, CaptureFailed> {
  return Effect.gen(function* () {
    const capturePayload = yield* buildBrowserCapturePayloadEffect(capture.webContents, bounds, capture.session.consoleBuffer, snapshotFailedRequestsForCapture(capture.session), capture.session.workspaceId, { captureKind: "viewport" });
    if (!capturePayload.viewportScroll) return { ok: false, error: "capture-failed" };
    const persisted = yield* persistCapturedPng(capture.webContents, prefix);
    if ("ok" in persisted) return persisted;
    return { ok: true, meta: persisted.meta, previewBytes: persisted.bytes, capture: capturePayload };
  });
}

async function handleAnnotationCapture(event: Electron.IpcMainInvokeEvent): Promise<PreviewPictureReferenceResult> {
  const capture = activeCapture(event);
  if (isCaptureError(capture)) return capture;
  const lastBounds = capture.session.lastBounds;
  if (!lastBounds) return { ok: false, error: "no-bounds" };
  const bounds = viewportBoundsFallback(lastBounds.width, lastBounds.height);
  return captureRunner.run(buildPictureResult(capture, "preview-annotation", bounds).pipe(
    Effect.catchTag("CaptureFailed", () => Effect.succeed<PreviewPictureReferenceResult>({ ok: false, error: "capture-failed" })),
  ));
}

/** Registers the Preview capture IPC handlers. */
export function registerCaptureHandlers(runner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary }): void {
  captureRunner = runner;
  ipcMain.handle("preview:capture-annotation-snapshot", handleAnnotationCapture);
}
