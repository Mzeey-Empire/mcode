import { BrowserWindow, ipcMain, session, type NativeImage } from "electron";
import { Effect, Fiber, Queue } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { HTML_VISUAL_MIN_HEIGHT } from "@mcode/contracts/models/html-visual";
import {
  VISUAL_PREVIEW_QUEUE_LIMIT_MS,
  type VisualPreviewOutcome,
  type VisualPreviewRequest,
} from "@mcode/contracts/ws/visual-preview";
import { HTML_VISUAL_HEIGHT_MESSAGE, htmlVisualFrameHeight } from "@mcode/shared/html-visual-document";
import { parseVisualPreviewRequest, VisualPreviewConsole, visualPreviewConsoleEntry } from "./preview-input.js";

const PARTITION = "mcode-visual-preview";
const AFTER_PAINT = "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))";
const MIN_AFTER_LOAD_MS = 1_000;
const HEIGHT_STABLE_MS = 300;
const MAX_AFTER_LOAD_MS = 5_000;
// Mirrors SCREENSHOT_BINARY_LIMIT in preview/automation/kernel.ts.
const SCREENSHOT_BINARY_LIMIT = 360 * 1_024;
const SCREENSHOT_MAX_WIDTH = 1_280;
const SCREENSHOT_MIN_RESIZE_WIDTH = 320;
const SCREENSHOT_SHRINK_FACTOR = 0.75;
const TIMEOUT = {
  kind: "failed", reason: "timeout", message: "The preview rendering deadline elapsed.",
} satisfies VisualPreviewOutcome;
const BUSY = {
  kind: "failed", reason: "busy", message: "The desktop preview queue wait limit elapsed.",
} satisfies VisualPreviewOutcome;
const OWNER_CLOSED = {
  kind: "failed", reason: "error", message: "The desktop window closed.",
} satisfies VisualPreviewOutcome;
const previewWindows = new WeakSet<BrowserWindow>();

/** Identifies offscreen windows that should not count as open desktop windows. */
export function isVisualPreviewWindow(window: BrowserWindow): boolean {
  return previewWindows.has(window);
}

function hostScript({ frameDocument, maxHeight }: VisualPreviewRequest): string {
  return `new Promise(resolve => {
    document.documentElement.style.margin = document.body.style.margin = "0";
    const frame = document.createElement("iframe");
    frame.sandbox = "allow-scripts";
    frame.referrerPolicy = "no-referrer";
    frame.style.cssText = "width:100%;display:block;border:0;height:${HTML_VISUAL_MIN_HEIGHT}px";

    let loadedAt;
    let height;
    let heightChangedAt;
    let timer;
    function settle() {
      clearTimeout(timer);
      if (loadedAt === undefined || height === undefined) return;
      const stableAt = heightChangedAt + ${HEIGHT_STABLE_MS};
      const deadline = loadedAt + ${MAX_AFTER_LOAD_MS};
      const captureAt = Math.min(deadline, Math.max(loadedAt + ${MIN_AFTER_LOAD_MS}, stableAt));
      const remaining = captureAt - performance.now();
      if (remaining > 0) {
        timer = setTimeout(settle, Math.ceil(remaining));
        return;
      }
      removeEventListener("message", onHeight);
      resolve({ contentHeight: height, heightStillChanging: stableAt > deadline });
    }

    frame.addEventListener("load", () => {
      loadedAt = performance.now();
      settle();
    }, { once: true });
    function onHeight(event) {
      const data = event.data;
      if (event.source !== frame.contentWindow || typeof data !== "object" || data === null) return;
      if (data.type !== "${HTML_VISUAL_HEIGHT_MESSAGE}" || !Number.isFinite(data.height) || data.height < 0) return;
      if (data.height === height) return;
      height = data.height;
      heightChangedAt = performance.now();
      const frameHeight = Math.min(${maxHeight}, Math.max(${HTML_VISUAL_MIN_HEIGHT}, Math.ceil(height)));
      frame.style.height = frameHeight + "px";
      settle();
    }
    addEventListener("message", onHeight);

    frame.srcdoc = ${JSON.stringify(frameDocument)};
    document.body.append(frame);
  })`;
}

function createPreviewWindow(width: number): BrowserWindow {
  const window = new BrowserWindow({
    show: false,
    focusable: false,
    skipTaskbar: true,
    frame: false,
    useContentSize: true,
    width,
    height: HTML_VISUAL_MIN_HEIGHT,
    webPreferences: {
      offscreen: true,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      partition: PARTITION,
      backgroundThrottling: false,
      spellcheck: false,
    },
  });
  previewWindows.add(window);
  return window;
}

function encodeScreenshot(image: NativeImage, cssWidth: number): string | undefined {
  if (image.isEmpty()) throw new Error("The visual capture returned an empty image.");
  const maxWidth = Math.min(cssWidth, SCREENSHOT_MAX_WIDTH);
  if (image.getSize().width > maxWidth) image = image.resize({ width: maxWidth, quality: "better" });
  let png = image.toPNG();
  while (png.byteLength > SCREENSHOT_BINARY_LIMIT && image.getSize().width > SCREENSHOT_MIN_RESIZE_WIDTH) {
    const width = Math.max(SCREENSHOT_MIN_RESIZE_WIDTH, Math.floor(image.getSize().width * SCREENSHOT_SHRINK_FACTOR));
    image = image.resize({ width, quality: "better" });
    png = image.toPNG();
  }
  if (png.byteLength > SCREENSHOT_BINARY_LIMIT) return undefined;
  return png.toString("base64");
}

function readMeasurement(result: unknown) {
  if (typeof result !== "object" || result === null
    || !("contentHeight" in result) || typeof result.contentHeight !== "number"
    || !Number.isFinite(result.contentHeight) || result.contentHeight < 0
    || !("heightStillChanging" in result) || typeof result.heightStillChanging !== "boolean") {
    throw new Error("Could not measure the visual's content height.");
  }
  return { contentHeight: result.contentHeight, heightStillChanging: result.heightStillChanging };
}

function capture(win: BrowserWindow, request: VisualPreviewRequest) {
  return Effect.gen(function* () {
    const diagnostics = new VisualPreviewConsole();
    const contents = win.webContents;
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    const onConsole = ({ level, message, lineNumber, frame }: Electron.Event<Electron.WebContentsConsoleMessageEventParams>) => {
      // The blank host page logs Electron's own diagnostics, which say nothing about the agent's page.
      if (frame === contents.mainFrame) return;
      diagnostics.add(visualPreviewConsoleEntry(level, message, lineNumber));
    };
    yield* Effect.acquireRelease(
      Effect.sync(() => contents.on("console-message", onConsole)),
      () => Effect.sync(() => contents.removeListener("console-message", onConsole)),
    );
    yield* Effect.tryPromise(() => win.loadURL("about:blank"));
    // Allow the initial srcdoc load while blocking the page's subsequent navigation.
    let loadingFrame = true;
    const onNavigate = (event: Electron.Event<Electron.WebContentsWillFrameNavigateEventParams>) => {
      if (!event.isMainFrame && event.url === "about:srcdoc" && loadingFrame) {
        loadingFrame = false;
        return;
      }
      event.preventDefault();
    };
    yield* Effect.acquireRelease(
      Effect.sync(() => contents.on("will-frame-navigate", onNavigate)),
      () => Effect.sync(() => contents.removeListener("will-frame-navigate", onNavigate)),
    );
    return yield* Effect.tryPromise(async (): Promise<VisualPreviewOutcome> => {
      const { contentHeight, heightStillChanging } = readMeasurement(await contents.executeJavaScript(hostScript(request)));
      const frameHeight = htmlVisualFrameHeight(contentHeight, request.maxHeight);
      win.setContentSize(request.width, frameHeight);
      await contents.executeJavaScript(AFTER_PAINT);
      const png = encodeScreenshot(await contents.capturePage(), request.width);
      return {
        kind: "rendered", contentHeight, heightStillChanging, console: [...diagnostics.entries],
        droppedConsoleEntries: diagnostics.dropped, ...(png === undefined ? {} : { png }),
      };
    });
  });
}

function render(request: VisualPreviewRequest) {
  return Effect.scoped(Effect.gen(function* () {
    const win = yield* Effect.acquireRelease(
      Effect.try(() => createPreviewWindow(request.width)),
      (window) => Effect.promise(() => closePreviewWindow(window)),
    );
    return yield* capture(win, request).pipe(Effect.timeoutOrElse({
      duration: request.deadlineMs,
      orElse: () => Effect.succeed(TIMEOUT),
    }));
  })).pipe(Effect.catch((error): Effect.Effect<VisualPreviewOutcome> => {
    const cause = error.cause;
    const message = cause instanceof Error ? cause.message : String(cause);
    return Effect.succeed({ kind: "failed", reason: "error", message: message.slice(0, 2000) });
  }));
}

// destroy() leaves the partition's offscreen renderer unable to load the next preview window, so close and wait.
function closePreviewWindow(win: BrowserWindow): Promise<void> {
  if (win.isDestroyed()) return Promise.resolve();
  return new Promise((resolve) => {
    win.once("closed", () => resolve());
    win.close();
  });
}

function configurePreviewSession(): void {
  const previewSession = session.fromPartition(PARTITION);
  previewSession.webRequest.onBeforeRequest(({ url }, callback) => {
    callback({ cancel: !url.startsWith("data:") && !url.startsWith("about:") && !url.startsWith("blob:") });
  });
  previewSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  previewSession.setPermissionCheckHandler(() => false);
  previewSession.on("will-download", (event) => event.preventDefault());
}

/** Registers the isolated desktop renderer and serializes preview windows. */
export function registerVisualPreviewHandlers(runner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary }): void {
  configurePreviewSession();
  runner.start(Effect.scoped(Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const queue = yield* Effect.acquireRelease(Queue.make<void>({ capacity: 1 }), Queue.shutdown);
    yield* Queue.offer(queue, undefined);
    yield* Effect.acquireRelease(Effect.sync(() => ipcMain.handle("visual-preview:render", async (event, input: unknown) => {
      const owner = BrowserWindow.fromWebContents(event.sender);
      if (!owner || owner.isDestroyed() || event.senderFrame !== event.sender.mainFrame) {
        throw new Error("The desktop preview sender is unavailable.");
      }

      const request = parseVisualPreviewRequest(input);
      const stopped = Effect.callback<VisualPreviewOutcome>((resume) => {
        // Preserve the Promise queue's deferred cleanup after Electron finishes owner-close callbacks.
        const onOwnerClosed = () => queueMicrotask(() => resume(Effect.succeed(OWNER_CLOSED)));
        owner.once("closed", onOwnerClosed);
        if (owner.isDestroyed()) onOwnerClosed();
        return Effect.sync(() => owner.removeListener("closed", onOwnerClosed));
      });
      const job = Effect.scoped(Effect.gen(function* () {
        const admitted = yield* Effect.acquireRelease(
          Queue.take(queue).pipe(Effect.as(true), Effect.timeoutOrElse({
            duration: VISUAL_PREVIEW_QUEUE_LIMIT_MS,
            orElse: () => Effect.succeed(false),
          })),
          (acquired) => acquired ? Queue.offer(queue, undefined) : Effect.void,
          { interruptible: true },
        );
        if (!admitted) return BUSY;
        return yield* render(request);
      }));
      return runner.run(Effect.raceFirst(stopped, job).pipe(Effect.forkIn(scope, { startImmediately: true }), Effect.flatMap(Fiber.join)));
    })), () => Effect.sync(() => ipcMain.removeHandler("visual-preview:render")));
    yield* Effect.never;
  })));
}
