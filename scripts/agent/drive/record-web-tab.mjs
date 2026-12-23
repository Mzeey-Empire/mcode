import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeTimersPromises from "node:timers/promises";

/** Title the app tab carries while Chrome picks it as the capture source. */
const CAPTURE_TITLE = "mcode-recording-source";
const MAX_FPS = 60;
const CAPTURE_START_TIMEOUT_MS = 20_000;
/** Longer than Chrome takes to deliver a painted frame to the recorder. */
const FRAME_DELIVERY_MS = 300;

/** Lets a page record the tab titled CAPTURE_TITLE without Chrome's picker, which headless Chrome cannot show. */
export const WEB_RECORDING_ARGS = [`--auto-select-tab-capture-source-by-title=${CAPTURE_TITLE}`];

/**
 * Fits every frame inside the size the recording started at, because an MP4 has one frame size
 * and the app can be resized mid-clip. Smaller frames are centred, never enlarged.
 */
function fixedFrameFilter({ width, height }) {
  return [
    `scale=w='min(${width},iw)':h='min(${height},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`,
    `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`,
    "setsar=1",
    `fps=${MAX_FPS}`,
    // Chrome sends no frames while the page is still, so the last one must hold until stop().
    "tpad=stop_mode=clone:stop=-1",
  ].join(",");
}

/**
 * Records the app tab with Chrome's own tab capture and encodes an H.264 mp4 on `stop()`. A second
 * window owns the recorder, so the clip survives app reloads and the app page runs no recording code.
 */
export async function startWebTabRecording(page, { output, ffmpegPath }) {
  const app = await page.context().newCDPSession(page);
  const recorder = await openRecorderWindow(page, app);
  const raw = `${output}.webm`;
  const file = NodeFS.createWriteStream(raw);
  let size;
  let startedAt;
  let skipSeconds;
  try {
    await loadRecorderPage(recorder, page.url());
    await recorder.exposeFunction("repaintApp", () => page.evaluate(repaintInPage));
    await recorder.exposeFunction("saveChunk", (base64) => { file.write(Buffer.from(base64, "base64")); });
    await repaintAfterResize(app);
    ({ size, startedAt } = await captureTab(page, recorder));
    await page.bringToFront();
    // The first recorded data takes seconds to arrive, and that wait does not belong in the clip.
    skipSeconds = Math.max(0, Date.now() - startedAt - FRAME_DELIVERY_MS) / 1000;
  } catch (error) {
    await app.detach();
    await recorder.close();
    file.end();
    await NodeEvents.once(file, "close");
    NodeFS.rmSync(raw);
    throw error;
  }
  let finished = null;
  return {
    outPath: output,
    stop() {
      finished ??= finish();
      return finished;
    },
  };

  async function finish() {
    // Chrome holds the newest frame until later ones arrive, so repaint or the app's last change is lost.
    for (let repaint = 0; repaint < 3 && !page.isClosed(); repaint += 1) {
      await page.evaluate(repaintInPage);
      await NodeTimersPromises.setTimeout(FRAME_DELIVERY_MS / 3);
    }
    const seconds = (Date.now() - startedAt) / 1000 - skipSeconds;
    await recorder.evaluate(() => window.stopRecording());
    await recorder.close();
    // The app tab may have been closed mid-clip; what was recorded until then still encodes.
    if (!page.isClosed()) await app.detach();
    file.end();
    await NodeEvents.once(file, "finish");
    await encode({ ffmpegPath, raw, output, size, skipSeconds, seconds });
    NodeFS.rmSync(raw);
    return output;
  }
}

/** A tab in the app's own window would resize that window, and Chrome captures at the window's size. */
async function openRecorderWindow(page, app) {
  const { targetInfo } = await app.send("Target.getTargetInfo");
  const browser = await page.context().browser().newBrowserCDPSession();
  const opened = page.context().waitForEvent("page");
  await browser.send("Target.createTarget", { url: "about:blank", newWindow: true, browserContextId: targetInfo.browserContextId });
  await browser.detach();
  return opened;
}

async function loadRecorderPage(recorder, appUrl) {
  // Tab capture needs a secure context, so the recorder borrows the app's loopback origin.
  const url = new URL("/__mcode-recorder", appUrl).href;
  await recorder.route(url, (route) => route.fulfill({ contentType: "text/html", body: "<title>recorder</title>" }));
  await recorder.goto(url);
}

/**
 * Chrome captures one half-resized frame when the app's size changes, and a still page never sends
 * another, so the clip would stay shrunk. Repainting one pixel once the size settles replaces it.
 */
async function repaintAfterResize(app) {
  const source = `(${repaintOnResizeInPage})(${repaintInPage})`;
  await app.send("Page.enable");
  await app.send("Page.addScriptToEvaluateOnNewDocument", { source });
  await app.send("Runtime.evaluate", { expression: source });
}

/** Runs in the app tab. */
function repaintOnResizeInPage(repaint) {
  let settled;
  addEventListener("resize", () => {
    clearTimeout(settled);
    settled = setTimeout(repaint, 250);
  });
}

/** Runs in the app tab. */
function repaintInPage() {
  const pixel = document.createElement("div");
  pixel.style.cssText = "position:fixed;top:0;left:0;width:1px;height:1px;background:rgba(128,128,128,.02);pointer-events:none";
  document.documentElement.append(pixel);
  requestAnimationFrame(() => requestAnimationFrame(() => pixel.remove()));
}

async function captureTab(page, recorder) {
  const title = await page.title();
  const setTitle = (value) => page.evaluate((next) => { document.title = next; }, value);
  const source = await page.evaluate(() => ({
    width: Math.round(innerWidth * devicePixelRatio),
    height: Math.round(innerHeight * devicePixelRatio),
  }));
  const timeout = new AbortController();
  await setTitle(CAPTURE_TITLE);
  try {
    return await Promise.race([
      recorder.evaluate(startRecorderInPage, { ...source, fps: MAX_FPS }),
      // Without WEB_RECORDING_ARGS Chrome waits on a picker nobody can answer.
      NodeTimersPromises.setTimeout(CAPTURE_START_TIMEOUT_MS, null, { signal: timeout.signal }).then(() => {
        throw new Error("Chrome did not start recording the app tab. Open the page with openSession or openWebSession.");
      }),
    ]);
  } finally {
    timeout.abort();
    await setTitle(title);
  }
}

/** Runs in the recorder window. Returns the captured size and the epoch milliseconds at which recording started. */
async function startRecorderInPage({ width, height, fps }) {
  const stream = await navigator.mediaDevices.getDisplayMedia({
    audio: false,
    video: { width: { ideal: width }, height: { ideal: height }, frameRate: { ideal: fps } },
  });
  // The first frames arrive at CSS size before Chrome switches to device pixels.
  const video = document.createElement("video");
  video.muted = true;
  video.srcObject = stream;
  await video.play();
  // Chrome captures an odd-sized viewport a few pixels smaller, such as 374x664 for 375x667.
  const isFullSize = () => Math.abs(video.videoWidth - width) <= 4 && Math.abs(video.videoHeight - height) <= 4;
  for (let attempt = 0; attempt < 50 && !isFullSize(); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!isFullSize()) throw new Error(`Tab capture stayed at ${video.videoWidth}x${video.videoHeight} instead of ${width}x${height}`);

  // H.264 with yuv420p needs even dimensions.
  const size = { width: video.videoWidth - video.videoWidth % 2, height: video.videoHeight - video.videoHeight % 2 };

  // VP9 carries a mid-clip size change; Chrome's H.264 MP4 comes out corrupt.
  const recorder = new MediaRecorder(stream, { mimeType: "video/webm;codecs=vp9", videoBitsPerSecond: 16_000_000 });
  let recorded = false;
  let saved = Promise.resolve();
  recorder.ondataavailable = ({ data }) => {
    if (data.size > 0) recorded = true;
    saved = saved.then(async () => {
      const reader = new FileReader();
      await new Promise((resolve) => { reader.onload = resolve; reader.readAsDataURL(data); });
      await window.saveChunk(reader.result.slice(reader.result.indexOf(",") + 1));
    });
  };
  // Chrome stops the recorder itself when the app tab closes, before anyone calls stopRecording.
  const stopped = new Promise((resolve) => { recorder.onstop = resolve; });
  window.stopRecording = async () => {
    if (recorder.state !== "inactive") recorder.stop();
    await stopped;
    await saved;
    for (const track of stream.getTracks()) track.stop();
  };
  const startedAt = Date.now();
  recorder.start(500);
  // A still page sends no frames, which would leave the recording empty, so repaint until data arrives.
  for (let attempt = 0; attempt < 50 && !recorded; attempt += 1) {
    await window.repaintApp();
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  video.srcObject = null;
  if (!recorded) throw new Error("Tab capture sent no frame after recording started");
  return { size, startedAt };
}

async function encode({ ffmpegPath, raw, output, size, skipSeconds, seconds }) {
  const ffmpeg = NodeChildProcess.spawn(ffmpegPath, [
    "-v", "error", "-y", "-i", raw,
    "-vf", fixedFrameFilter(size),
    "-ss", skipSeconds.toFixed(3), "-t", seconds.toFixed(3),
    // ffmpeg rebuilds the filters at each resize, which leaves gaps that only the output rate fills.
    "-r", String(MAX_FPS),
    // GitHub playback requires yuv420p.
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
    output,
  ], { stdio: ["ignore", "ignore", "inherit"] });
  const [code] = await NodeEvents.once(ffmpeg, "exit");
  if (code !== 0) throw new Error(`ffmpeg exited with code ${code} while writing ${output}; the raw recording is ${raw}`);
}
