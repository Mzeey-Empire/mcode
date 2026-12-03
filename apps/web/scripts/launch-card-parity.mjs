#!/usr/bin/env node
/**
 * Compares the built launch card with its prototype, element by element, and exits non-zero on any difference.
 *
 * It opens docs/prototypes/database-upgrade-screen/launch-window.html (?state=<s>&theme=<t>) and the web dev server's
 * /launch.html page (with a fake window.desktopBridge.launch that returns the matching LaunchState) in the
 * states running, saving, failed (a failed update with no fix out), failed-details, failed-copied, failed-checking and
 * failed-fix (the newer-version check under way, and a newer version found), refused (data from a newer Mcode, with
 * Install latest version) and failed-disk (a retryable failure, which has Try again and Copy details in Details), at
 * 1280 and 480 wide, in light and dark. The state retry-running opens Details and
 * presses Copy details and then Try again on that built card, checks the desktop got copyDetails and one retry, pushes
 * the desktop's next state (running) and compares the result with the prototype's running state. The states
 * install-fix and install-latest press Install 0.14.1 or Install latest version, check the desktop got one installUpdate,
 * push its installing state and compare it with the screens the prototype builds in ?state=play (the "fix" path after
 * step 5, the "newer" path after step 2); the play window wraps its content in .pc and .rt, which the built card does
 * not have, so the prototype's tree is read through them. For each
 * pair it reads the computed style of every visible element in the card, plus the page background, pairs the
 * elements by structure, and prints every difference. It then checks the motion tokens, the transitions of the bar,
 * the Details panel and the chevron, the card's fade durations and the Details open and close curve against
 * ?state=play, and writes stacked screenshots (prototype above built) to the output folder.
 *
 * Two differences are known and reported apart from the failures: a glyph the prototype draws with a CSS mask
 * on ::before is a real <svg> in the built card, so both are read as an "icon" of the same size and colour; and the
 * prototype never wraps the backup's file name, but a real one (a timestamp and an id)
 * is wider than the 480 px window, so the built card moves it to a line of its own and lets it break there.
 * A fourth is kept on purpose: the prototype makes Copy details the primary button and the built card makes Quit
 * primary and keeps Copy details in the Details panel (#2779, #2781). In failed, failed-details and failed-copied only, the
 * prototype's primary Copy details button and the built Copy details tool are dropped, Quit is compared with the prototype's
 * primary button, and Open data folder with the position the dropped tool gives it; every other property still counts.
 * A closed Details panel is compared without its opacity: the prototype fades it only in play mode, which the
 * motion checks cover.
 *
 *   bun run --cwd apps/web dev -- --port 5189 --strictPort      # in the background
 *   node apps/web/scripts/launch-card-parity.mjs [--url http://localhost:5189] [--out <folder>] [--only visual|motion|capture]
 *
 * "capture" (and a full run) also records the prototype's ?state=play "nofix" path and the same sequence in the built
 * card as videos, and writes the Details open and close curves of both as JSON, to the output folder's motion folder.
 *
 * The prototype's draft chrome (state and theme links, notes, play bar) sits outside the card's page and is not read.
 * Playwright comes from the worktree's .dev/playwright-scratch, as in the Electron live-testing skill.
 */
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import { ensurePlaywright } from "../../../.agents/skills/electorn-live-testing/scripts/ensure-playwright.mjs";

const REPO_ROOT = NodePath.resolve(NodeURL.fileURLToPath(new URL("../../../", import.meta.url)));
const PROTOTYPE = NodePath.join(REPO_ROOT, "docs/prototypes/database-upgrade-screen/launch-window.html");

const DATABASE_PATH = "C:\\Users\\alex\\.mcode\\mcode.db";
const MIGRATION_FAILED = {
  kind: "refused",
  refusal: {
    kind: "migration-failed",
    databasePath: DATABASE_PATH,
    sqliteMessage: "UNIQUE constraint failed: thread_pr_links.thread_id, thread_pr_links.pr_number",
    backupPath: "C:\\Users\\alex\\.mcode\\mcode.db.bak-2026-12-03T10-41-07",
  },
};
const FIX_VERSION = "0.14.1";
const failedWith = (failure, fix) => ({ kind: "failed", failure, fix });
const FAILED = failedWith(MIGRATION_FAILED, { kind: "none" });
const PROGRESS_READY = "[role=progressbar][aria-valuenow]";
const FAILED_READY = "section[role=alert]";
const RUNNING = { kind: "updating", stage: "applying", done: 12, total: 20 };
const FAILED_DISK = failedWith(
  { kind: "refused", refusal: { kind: "disk-full", databasePath: DATABASE_PATH, detail: "SQLITE_FULL: database or disk is full" } },
  null,
);
const FAILED_CHECKING = failedWith(MIGRATION_FAILED, { kind: "checking" });
const FAILED_FIX = failedWith(MIGRATION_FAILED, { kind: "found", version: FIX_VERSION });
const REFUSED = failedWith(
  { kind: "refused", refusal: { kind: "database-newer", databasePath: DATABASE_PATH, raisedBy: "0118_drop_copilot_agent" } },
  { kind: "latest" },
);
const SPINNER_READY = "section[role=alert] [role=status]";
const STATES = {
  running: { launch: RUNNING, ready: PROGRESS_READY, press: [] },
  saving: { launch: { kind: "updating", stage: "saving", done: 0, total: 20 }, ready: PROGRESS_READY, press: [] },
  failed: { launch: FAILED, ready: FAILED_READY, press: [] },
  "failed-details": { launch: FAILED, ready: FAILED_READY, press: ["Details"] },
  // Copy details lives in the Details panel, so the card opens it, copies, and closes it again to match the prototype's closed card.
  "failed-copied": { launch: FAILED, ready: FAILED_READY, press: ["Details", "Copy details", "Details"] },
  "failed-disk": { launch: FAILED_DISK, ready: FAILED_READY, press: [] },
  "failed-checking": { launch: FAILED_CHECKING, ready: SPINNER_READY, press: [] },
  "failed-fix": { launch: FAILED_FIX, ready: FAILED_READY, press: [] },
  refused: { launch: REFUSED, ready: FAILED_READY, press: [] },
  // Pressing Install is answered by the desktop with its installing state, which the prototype draws only in ?state=play.
  "install-fix": {
    launch: FAILED_FIX,
    ready: FAILED_READY,
    press: [`Install ${FIX_VERSION}`],
    thenPush: failedWith(MIGRATION_FAILED, { kind: "installing", version: FIX_VERSION }),
    thenReady: SPINNER_READY,
    calls: ["installUpdate"],
    prototype: { state: "play", path: "fix", step: 5 },
  },
  "install-latest": {
    launch: REFUSED,
    ready: FAILED_READY,
    press: ["Install latest version"],
    thenPush: failedWith(REFUSED.failure, { kind: "installing", version: null }),
    thenReady: SPINNER_READY,
    calls: ["installUpdate"],
    prototype: { state: "play", path: "newer", step: 2 },
  },
  // Everything the failed card could leave behind (open Details, Copied) is pressed in first, then Try again.
  "retry-running": {
    launch: FAILED_DISK,
    ready: FAILED_READY,
    press: ["Details", "Copy details", "Try again"],
    thenPush: RUNNING,
    thenReady: PROGRESS_READY,
    calls: ["copyDetails", "retry"],
    prototype: { state: "running" },
  },
};
const BACKUP_FILE_NAME = FAILED.failure.refusal.backupPath.split("\\").pop();
const KNOWN_PRIMARY_STATES = new Set(["failed", "failed-details", "failed-copied"]);
const KNOWN_PRIMARY_REASON =
  "the prototype makes Copy details the primary button; the built card makes Quit primary, since only Install and Try again are ways forward (#2779, #2781), and keeps Copy details in the Details panel";
const KNOWN_FILE_NAME_WRAP = { display: "inline-block", "max-width": "100%", "white-space": "normal", "text-wrap-mode": "wrap", "overflow-wrap": "anywhere" };
const VIEWPORTS = [
  { width: 1280, height: 560 },
  { width: 480, height: 520 },
];
const THEMES = ["light", "dark"];

const STYLE_PROPS = [
  "display", "position", "box-sizing", "flex-direction", "flex-wrap", "align-items", "justify-content", "row-gap", "column-gap",
  "overflow-x", "overflow-y", "text-align", "white-space", "text-wrap-mode", "text-wrap-style", "vertical-align",
  "padding-top", "padding-right", "padding-bottom", "padding-left",
  "margin-top", "margin-right", "margin-bottom", "margin-left",
  "max-width",
  "font-family", "font-size", "font-weight", "font-style", "line-height", "letter-spacing", "font-variant-numeric", "font-variant-ligatures",
  "color", "background-color", "background-image",
  "border-top-width", "border-right-width", "border-bottom-width", "border-left-width",
  "border-top-style", "border-right-style", "border-bottom-style", "border-left-style",
  "border-top-color", "border-right-color", "border-bottom-color", "border-left-color",
  "border-top-left-radius", "border-top-right-radius", "border-bottom-right-radius", "border-bottom-left-radius",
  "box-shadow", "opacity", "transform",
  "overflow-wrap", "user-select", "cursor", "min-width", "flex-grow", "flex-shrink", "grid-template-rows",
  "mask-image",
];
const FILL_SKIPPED_PROPS = new Set(["transform"]);
/** A spinner turns, so its transform is whatever frame the screenshot caught; what must match is the animation that turns it. */
const SPINNER_PROPS = ["animation-name", "animation-duration", "animation-timing-function", "animation-iteration-count"];
/** Wrappers the prototype's ?state=play adds around the card's content (.pc) and around its footer buttons (.rt). */
const PLAY_WRAPPERS = ".pc, .rt";
const RECT_TOLERANCE_PX = 0.5;

const { values: options } = NodeUtil.parseArgs({
  options: {
    url: { type: "string", default: "http://localhost:5189" },
    out: { type: "string" },
    only: { type: "string" },
  },
  strict: true,
});
const outDir = NodePath.resolve(options.out ?? NodePath.join(REPO_ROOT, ".dev", "launch-card-parity", new Date().toISOString().replace(/[:.]/g, "-")));
NodeFS.mkdirSync(outDir, { recursive: true });

const scratchModules = ensurePlaywright(REPO_ROOT);
const scratchRequire = NodeModule.createRequire(NodePath.join(NodePath.dirname(scratchModules), "package.json"));
const { chromium } = scratchRequire("playwright");

const prototypeUrl = (state, theme) => NodeURL.pathToFileURL(PROTOTYPE).href + "?state=" + state + "&theme=" + theme;
const builtUrl = () => new URL("/launch.html", options.url).href;

function readCard([rootSelector, props, fillSkipped, spinnerProps, wrappers]) {
  const hidden = (cs) => cs.display === "none" || cs.visibility === "hidden";
  const ownText = (el) => [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).filter(Boolean).join(" ");
  const attributes = ["aria-label", "aria-valuemin", "aria-valuemax", "aria-valuenow", "aria-expanded"];
  /** A glyph is read as an icon whatever draws it, so a CSS-masked ::before and an <svg> compare by size and colour. */
  const icon = (width, height, color, inert) => ({
    tag: "icon", role: null, aria: "", text: "", rect: null, inert,
    style: { width, height, color }, children: [],
  });
  function maskedGlyph(el, inert) {
    const before = getComputedStyle(el, "::before");
    const masked = before.getPropertyValue("mask-image") !== "none" || before.getPropertyValue("-webkit-mask-image") !== "none";
    if (before.content === "none" || before.content === "normal" || before.display === "none" || !masked) return null;
    const glyph = icon(before.width, before.height, before.backgroundColor, inert);
    glyph.style.transform = before.transform;
    return glyph;
  }
  function describe(el, parent) {
    const cs = getComputedStyle(el);
    const box = el.getBoundingClientRect();
    const node = {
      tag: el.tagName.toLowerCase(),
      role: el.getAttribute("role"),
      aria: attributes.map((a) => a + "=" + el.getAttribute(a)).join(" "),
      text: ownText(el),
      rect: { x: box.x, y: box.y, w: box.width, h: box.height },
      inert: Boolean(el.closest("[inert]")),
      style: {},
      children: [],
    };
    for (const prop of props) node.style[prop] = cs.getPropertyValue(prop);
    if (el.classList.contains("spinner") || el.dataset.slot === "spinner") {
      for (const prop of spinnerProps) node.style[prop] = cs.getPropertyValue(prop);
      delete node.style.transform;
      // A turning box's bounding rect grows and shrinks with the frame; its centre and its own size do not.
      const [width, height] = [parseFloat(cs.width), parseFloat(cs.height)];
      node.rect = { x: box.x + box.width / 2 - width / 2, y: box.y + box.height / 2 - height / 2, w: width, h: height };
    }
    if (!parent) {
      node.style["background-color"] = "(compared as page background)";
      // The root is the page's own wrapper; its place in the page is compared by box, not by how the page lays it out.
      for (const prop of ["min-width", "flex-grow", "flex-shrink"]) delete node.style[prop];
    }
    if (parent?.getAttribute("role") === "progressbar") {
      const track = parent.getBoundingClientRect();
      node.fill = Math.max(0, Math.min(box.right, track.right) - Math.max(box.left, track.left)) / track.width;
      for (const prop of fillSkipped) delete node.style[prop];
    }
    return node;
  }
  function svgGlyph(svg) {
    const style = getComputedStyle(svg);
    const glyph = icon(style.width, style.height, style.color, Boolean(svg.closest("[inert]")));
    glyph.style.transform = style.transform;
    return glyph;
  }
  function readChildren(el, inert) {
    const nodes = [];
    const masked = maskedGlyph(el, inert);
    if (masked) nodes.push(masked);
    for (const child of el.children) {
      if (hidden(getComputedStyle(child))) continue;
      if (wrappers && child.matches(wrappers)) nodes.push(...readChildren(child, inert));
      else nodes.push(child instanceof SVGElement && child.tagName.toLowerCase() === "svg" ? svgGlyph(child) : walk(child, el));
    }
    return nodes;
  }
  function walk(el, parent) {
    const node = describe(el, parent);
    node.children = readChildren(el, node.inert);
    return node;
  }
  const root = document.querySelector(rootSelector);
  let background = "transparent";
  for (let el = root; el; el = el.parentElement) {
    const color = getComputedStyle(el).backgroundColor;
    if (color !== "rgba(0, 0, 0, 0)" && color !== "transparent") { background = color; break; }
  }
  return { background, tree: walk(root, null) };
}

/** A box-shadow without its empty layers: Tailwind always lists its four unused ring and inset slots, which paint nothing. */
function paintedShadows(shadow) {
  const layers = shadow.split(/,\s*(?![^(]*\))/).filter((layer) => layer !== "rgba(0, 0, 0, 0) 0px 0px 0px 0px" && layer !== "none");
  return layers.length ? layers.join(", ") : "none";
}

/** Drops what cannot paint: the style and colour of a border with no width (Tailwind's base sets "solid" there), and empty shadow layers. */
function paintable(style) {
  const kept = { ...style };
  for (const side of ["top", "right", "bottom", "left"]) {
    if (kept["border-" + side + "-width"] === "0px") {
      delete kept["border-" + side + "-style"];
      delete kept["border-" + side + "-color"];
    }
  }
  if (kept["box-shadow"] !== undefined) kept["box-shadow"] = paintedShadows(kept["box-shadow"]);
  return kept;
}

function identityDifferences(proto, built, note) {
  for (const key of ["tag", "role", "aria", "text"]) {
    if (proto[key] !== built[key]) note(key, proto[key], built[key]);
  }
}

function boxDifferences(proto, built, note) {
  if (!proto.rect || !built.rect) return;
  const isFill = proto.fill !== undefined;
  for (const key of ["x", "y", "w", "h"]) {
    if (isFill && (key === "x" || key === "w")) continue;
    if (Math.abs(proto.rect[key] - built.rect[key]) > RECT_TOLERANCE_PX) note("box " + key, proto.rect[key], built.rect[key]);
  }
  if (isFill && Math.abs(proto.fill - built.fill) > 0.005) note("visible fill", proto.fill, built.fill);
}

function styleDifferences(proto, built, note) {
  const protoStyle = paintable(proto.style);
  const builtStyle = paintable(built.style);
  // The prototype fades a closed panel only in play mode; the motion checks compare that.
  if (proto.inert || built.inert) {
    delete protoStyle.opacity;
    delete builtStyle.opacity;
  }
  for (const prop of new Set([...Object.keys(protoStyle), ...Object.keys(builtStyle)])) {
    if (protoStyle[prop] !== builtStyle[prop]) note(prop, protoStyle[prop], builtStyle[prop]);
  }
}

function differences(proto, built, path, out) {
  const here = path + ">" + proto.tag + (proto.role ? "[" + proto.role + "]" : "");
  const note = (what, p, b) => out.push(here + " " + what + ": prototype " + JSON.stringify(p) + ", built " + JSON.stringify(b));
  identityDifferences(proto, built, note);
  boxDifferences(proto, built, note);
  styleDifferences(proto, built, note);
  if (proto.children.length !== built.children.length) note("visible children", proto.children.length, built.children.length);
  const shared = Math.min(proto.children.length, built.children.length);
  for (let i = 0; i < shared; i += 1) differences(proto.children[i], built.children[i], here + "#" + i, out);
}

function countNodes(node) {
  return 1 + node.children.reduce((sum, child) => sum + countNodes(child), 0);
}

async function settled(page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    for (let i = 0; i < 3; i += 1) {
      const finite = document.getAnimations().filter((a) => a.effect.getComputedTiming().iterations !== Infinity);
      await Promise.all(finite.map((a) => a.finished.catch(() => undefined)));
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }
  });
}

function installBridge({ launchState, themeName, animatesResize }) {
  localStorage.setItem("mcode-theme", themeName);
  const listeners = new Set();
  window.__pushLaunchState = (next) => listeners.forEach((listener) => listener(next));
  window.__calls = [];
  window.desktopBridge = {
    launch: {
      getState: () => Promise.resolve(launchState),
      onState: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
      reportContentSize: (height) => { (window.__heights ??= []).push(height); },
      animatesResize,
      quit: () => { window.__calls.push("quit"); return Promise.resolve(); },
      copyDetails: () => { window.__calls.push("copyDetails"); return Promise.resolve(); },
      openDataFolder: () => { window.__calls.push("openDataFolder"); return Promise.resolve(); },
      retry: () => { window.__calls.push("retry"); return Promise.resolve(); },
      installUpdate: () => { window.__calls.push("installUpdate"); return Promise.resolve(); },
    },
  };
}

async function openBuilt(context, state, theme, { animatesResize = true } = {}) {
  const page = await context.newPage();
  await page.addInitScript(installBridge, { launchState: STATES[state].launch, themeName: theme, animatesResize });
  await page.goto(builtUrl());
  await page.waitForSelector(STATES[state].ready, { timeout: 90_000 });
  await settled(page);
  for (const name of STATES[state].press) {
    await page.getByRole("button", { name, exact: true }).click();
    await settled(page);
  }
  if (STATES[state].thenPush) {
    // The desktop answers Try again with its next state; the script plays that part.
    await page.evaluate((next) => window.__pushLaunchState(next), STATES[state].thenPush);
    await page.waitForSelector(STATES[state].thenReady, { timeout: 90_000 });
    await settled(page);
  }
  // The prototype's states are drawn without a pointer over them, so a pressed button must not stay hovered.
  await page.mouse.move(0, 0);
  await settled(page);
  return page;
}

/** Opens a prototype screen: a still one by name, or one of ?state=play's paths after a number of steps (play builds the installing screens at run time). */
async function openPrototype(context, { state, path, step }, theme) {
  const page = await context.newPage();
  await page.goto(prototypeUrl(state, theme));
  await page.addStyleTag({ content: ".chrome, .pbar { display: none !important; }" });
  if (state === "play") {
    await page.evaluate(([id, n]) => { window.craftPlay.start(id); window.craftPlay.jump(n); }, [path, step]);
    // The play window is a polite live region the player rewrites; the card it stands for is role=alert, so it is read as one.
    await page.evaluate(() => document.querySelector(".pwin").setAttribute("role", "alert"));
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  }
  await settled(page);
  return page;
}

async function stack(browser, protoPng, builtPng, file, label) {
  const page = await browser.newPage();
  const img = (png) => '<img style="display:block" src="data:image/png;base64,' + png.toString("base64") + '">';
  await page.setContent(
    '<body style="margin:0;background:#888;font:12px monospace;color:#fff"><div style="padding:4px">prototype ' + label + "</div>" +
      img(protoPng) + '<div style="padding:4px">built</div>' + img(builtPng) + "</body>",
  );
  await page.screenshot({ path: file, fullPage: true });
  await page.close();
}

const FAILED_TRANSITIONS = [
  ["Details panel height", '.win[data-s="failed"] .collapsible', "section[role=alert] > div:nth-child(2)"],
  ["Details panel fade", '.win[data-s="failed"] .collapsible > div', "section[role=alert] > div:nth-child(2) > div"],
  ["chevron", '.win[data-s="failed"] .chev', "section[role=alert] button[aria-expanded] svg"],
];

const effectiveTransition = (t) => (t.property === "none" ? "none" : t.property + " " + t.duration + " " + t.timing);

async function readFillTransition(page, selector) {
  return page.evaluate((sel) => {
    const cs = getComputedStyle(document.querySelector(sel));
    return { property: cs.transitionProperty, duration: cs.transitionDuration, timing: cs.transitionTimingFunction };
  }, selector);
}

/** What turns a spinner: its animation, and the properties that animation changes (only transform keeps it on the compositor). */
async function readSpinnerMotion(page, selector) {
  return page.evaluate((sel) => {
    const spinner = document.querySelector(sel);
    const cs = getComputedStyle(spinner);
    // Read from the stylesheets, because the prototype's spinner sits in a screen that is not displayed, so nothing plays on it.
    const rules = [...document.styleSheets].flatMap((sheet) => [...sheet.cssRules]);
    const turning = rules.filter((rule) => rule instanceof CSSKeyframesRule && rule.name === cs.animationName);
    const properties = [...new Set(turning.flatMap((rule) => [...rule.cssRules].flatMap((frame) => [...frame.style])))].sort();
    return JSON.stringify({ name: cs.animationName, duration: cs.animationDuration, timing: cs.animationTimingFunction, iterations: cs.animationIterationCount, properties });
  }, selector);
}

const toMs = (token) => (token.trim().endsWith("ms") ? parseFloat(token) : parseFloat(token) * 1000);

async function motionChecks(browser) {
  const problems = [];
  const expect = (what, proto, built) => {
    if (proto !== built) problems.push(what + ": prototype " + JSON.stringify(proto) + ", built " + JSON.stringify(built));
  };
  for (const reducedMotion of ["no-preference", "reduce"]) {
    const context = await browser.newContext({ viewport: { width: 480, height: 240 }, reducedMotion, colorScheme: "light" });
    const tag = "motion (" + reducedMotion + ")";
    const proto = await context.newPage();
    await proto.goto(prototypeUrl("play", "light"));
    const tokens = await proto.evaluate(() => {
      const cs = getComputedStyle(document.documentElement);
      return ["--duration-fast", "--duration-standard", "--duration-overlay", "--ease-standard"].map((name) => cs.getPropertyValue(name).trim());
    });
    const protoFill = await readFillTransition(proto, '.win[data-s="running"] .bar > div');

    const built = await openBuilt(context, "running", "light");
    const builtTokens = await built.evaluate(() => {
      const cs = getComputedStyle(document.documentElement);
      return ["--duration-fast", "--duration-standard", "--duration-overlay", "--ease-standard"].map((name) => cs.getPropertyValue(name).trim());
    });
    expect(tag + " tokens", tokens.join(" | "), builtTokens.join(" | "));
    expect(tag + " bar fill transition", effectiveTransition(protoFill), effectiveTransition(await readFillTransition(built, "[role=progressbar] > div")));
    const checkingPage = await openBuilt(context, "failed-checking", "light");
    expect(
      tag + " spinner animation",
      await readSpinnerMotion(proto, '.win[data-s="failed-checking"] .spinner'),
      await readSpinnerMotion(checkingPage, "[role=status]"),
    );
    const failedPage = await openBuilt(context, "failed", "light");
    for (const [what, protoSelector, builtSelector] of FAILED_TRANSITIONS) {
      const protoTransition = await readFillTransition(proto, protoSelector);
      expect(tag + " " + what + " transition", effectiveTransition(protoTransition), effectiveTransition(await readFillTransition(failedPage, builtSelector)));
    }
    await context.close();

    const fresh = await browser.newContext({ viewport: { width: 480, height: 240 }, reducedMotion, colorScheme: "light" });
    const page = await fresh.newPage();
    await page.addInitScript(installBridge, { launchState: { kind: "starting" }, themeName: "light", animatesResize: true });
    await page.goto(builtUrl());
    const enter = await page.waitForFunction(() => {
      const a = document.getAnimations().find((x) => x.animationName === "enter");
      return a ? a.effect.getComputedTiming().duration : false;
    }, null, { polling: "raf", timeout: 90_000 });
    expect(tag + " fade-in duration (ms)", toMs(reducedMotion === "reduce" ? tokens[0] : tokens[2]), await enter.jsonValue());
    await settled(page);
    await page.evaluate(() => window.__pushLaunchState({ kind: "ready" }));
    const leave = await page.waitForFunction(() => {
      const a = document.getAnimations().find((x) => x.transitionProperty === "opacity");
      return a ? a.effect.getComputedTiming().duration : false;
    }, null, { polling: "raf", timeout: 5_000 });
    expect(tag + " fade-out duration (ms)", toMs(tokens[0]), await leave.jsonValue());
    await settled(page);
    expect(tag + " opacity after ready", "0", await page.evaluate(() => getComputedStyle(document.querySelector("section")).opacity));
    await fresh.close();
  }
  return problems;
}

function traceDetailsToggle({ card, panel, toggle }) {
  const cardElement = document.querySelector(card);
  const panelElement = document.querySelector(panel);
  const toggleElement = document.querySelector(toggle);
  return new Promise((resolve) => {
    const samples = [];
    const start = performance.now();
    const sample = () => {
      const elapsed = performance.now() - start;
      samples.push({ ms: Math.round(elapsed * 10) / 10, height: cardElement.getBoundingClientRect().height, opacity: Number(getComputedStyle(panelElement).opacity) });
      if (elapsed < 600) requestAnimationFrame(sample);
      else resolve(samples);
    };
    toggleElement.click();
    sample();
  });
}

function settleMs(samples, pick, tolerance) {
  const final = pick(samples.at(-1));
  const firstUnsettled = samples.findLastIndex((sample) => Math.abs(pick(sample) - final) > tolerance);
  return samples[firstUnsettled + 1].ms;
}

const SETTLE_TOLERANCE_MS = 40;

async function detailsCurveChecks(browser) {
  const problems = [];
  for (const reducedMotion of ["no-preference", "reduce"]) {
    const tag = "Details curve (" + reducedMotion + ")";
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, reducedMotion, colorScheme: "light" });
    const proto = await context.newPage();
    await proto.goto(prototypeUrl("play", "light"));
    await proto.evaluate(() => { window.craftPlay.start("nofix"); window.craftPlay.jump(4); });
    await proto.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const built = await openBuilt(context, "failed", "light");
    const protoSelectors = { card: ".pwin", panel: ".pwin .collapsible > div", toggle: ".pwin .toggle" };
    const builtSelectors = { card: "section[role=alert]", panel: "section[role=alert] > div:nth-child(2) > div", toggle: "section[role=alert] button[aria-expanded]" };
    const curves = {};
    for (const change of ["open", "close"]) {
      const protoSamples = await proto.evaluate(traceDetailsToggle, protoSelectors);
      const builtSamples = await built.evaluate(traceDetailsToggle, builtSelectors);
      curves[change] = { prototype: protoSamples, built: builtSamples };
      const label = tag + " " + change;
      const finalHeights = [protoSamples.at(-1).height, builtSamples.at(-1).height];
      if (Math.abs(finalHeights[0] - finalHeights[1]) > RECT_TOLERANCE_PX) problems.push(label + " final card height: prototype " + finalHeights[0] + ", built " + finalHeights[1]);
      for (const [what, pick, tolerance] of [["height", (s) => s.height, RECT_TOLERANCE_PX], ["opacity", (s) => s.opacity, 0.01]]) {
        const protoMs = settleMs(protoSamples, pick, tolerance);
        const builtMs = settleMs(builtSamples, pick, tolerance);
        if (Math.abs(protoMs - builtMs) > SETTLE_TOLERANCE_MS) problems.push(label + " " + what + " settles: prototype " + protoMs + " ms, built " + builtMs + " ms");
      }
      await proto.waitForTimeout(100);
    }
    NodeFS.mkdirSync(NodePath.join(outDir, "motion"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(outDir, "motion", "details-curve-" + reducedMotion + ".json"), JSON.stringify(curves));
    await context.close();
  }
  return problems;
}

async function oneStepResizeChecks(browser) {
  const problems = [];
  const context = await browser.newContext({ viewport: { width: 480, height: 400 }, colorScheme: "light" });
  const proto = await context.newPage();
  await proto.goto(prototypeUrl("play", "light"));
  const fastMs = toMs(await proto.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--duration-fast")));
  const built = await openBuilt(context, "failed", "light", { animatesResize: false });
  const panel = await readFillTransition(built, "section[role=alert] > div:nth-child(2)");
  if (panel.property !== "none") problems.push("one-step resize: the Details panel still animates " + effectiveTransition(panel));
  await built.getByRole("button", { name: "Details", exact: true }).click();
  const fade = await built.waitForFunction(() => {
    const a = document.getAnimations().find((x) => x.animationName === "enter" && x.effect.target?.parentElement?.tagName === "SECTION");
    return a ? a.effect.getComputedTiming().duration : false;
  }, null, { polling: "raf", timeout: 3_000 }).then((handle) => handle.jsonValue(), () => null);
  if (fade !== fastMs) problems.push("one-step resize: fade of the contents after Details opens: prototype --duration-fast " + fastMs + " ms, built " + JSON.stringify(fade));
  await context.close();
  return problems;
}

const isCopyButton = (node) => node.tag === "button" && [node, ...node.children].some((part) => part.text === "Copy details" || part.text === "Copied");
const roundedPx = (value) => Math.round(Number.parseFloat(value)) + "px";

/**
 * Rewrites the prototype's failed card into what the built card draws instead of its primary Copy details button, and
 * drops the built card's Copy details tool, so the two trees pair up. Every other property of the button row and the
 * Details panel's tool row is still compared: Quit must look like the prototype's primary button and sit at the row's end,
 * and Open data folder must sit where the tool before it pushes it. Returns what does not hold, and the note to print.
 */
function takeKnownPrimaryButton(state, protoCard, builtCard) {
  if (!KNOWN_PRIMARY_STATES.has(state)) return { problems: [], note: null };
  const rows = (root) => {
    const card = root.children[0];
    const toolRow = card.children[1].children[0].children[0].children.at(-1);
    return { buttons: card.children.at(-1), tools: toolRow };
  };
  const proto = rows(protoCard);
  const built = rows(builtCard);
  const primary = proto.buttons.children.findIndex(isCopyButton);
  const copyTool = built.tools.children.findIndex(isCopyButton);
  if (primary < 0 || copyTool < 0) {
    return { problems: ["could not find the prototype's primary Copy details button or the built Copy details tool"], note: null };
  }
  const [protoPrimary] = proto.buttons.children.splice(primary, 1);
  const [builtCopy] = built.tools.children.splice(copyTool, 1);
  const [protoDetails, protoQuit] = proto.buttons.children;
  const [builtDetails] = built.buttons.children;
  for (const prop of ["color", "background-color"]) protoQuit.style[prop] = protoPrimary.style[prop];
  protoQuit.rect.x = protoPrimary.rect.x + protoPrimary.rect.w - protoQuit.rect.w;
  // Details pushes Quit and the primary button to the right with an automatic margin, so it absorbs the missing button's width.
  for (const details of [protoDetails, builtDetails]) details.style["margin-right"] = roundedPx(details.style["margin-right"]);
  protoDetails.style["margin-right"] = roundedPx(Number.parseFloat(protoDetails.style["margin-right"]) + protoPrimary.rect.w + Number.parseFloat(proto.buttons.style["column-gap"]));
  proto.tools.children[0].rect.x += builtCopy.rect.w + Number.parseFloat(built.tools.style["column-gap"]);
  return { problems: [], note: "known button difference (" + KNOWN_PRIMARY_REASON + ")" };
}

function takeKnownFileNameWrap(node) {
  if (node.text === BACKUP_FILE_NAME) {
    Object.assign(node.style, KNOWN_FILE_NAME_WRAP);
    // An inline block's box is its whole line and an inline's only its glyphs, so the boxes differ with the text in
    // the same place; the parent's box still catches a change in layout.
    node.rect = null;
    return [node.text];
  }
  return node.children.flatMap(takeKnownFileNameWrap);
}

async function callDifferences(built, expected) {
  if (!expected) return [];
  const calls = await built.evaluate(() => window.__calls);
  return JSON.stringify(calls) === JSON.stringify(expected)
    ? []
    : ["desktop calls: expected " + JSON.stringify(expected) + ", got " + JSON.stringify(calls)];
}

/** Where each page keeps the card, and what to read through: the prototype's ?state=play window is a bare .pwin wrapped in .pc and .rt. */
function cardReads(state) {
  const play = STATES[state].prototype?.state === "play";
  const common = [STYLE_PROPS, [...FILL_SKIPPED_PROPS], SPINNER_PROPS];
  return {
    path: play ? "win" : "desk",
    proto: [play ? ".pwin" : "main.desk", ...common, play ? PLAY_WRAPPERS : null],
    built: [play ? "section[role=alert]" : "#root > main", ...common, null],
  };
}

async function compareStateCard(browser, state, viewport, theme) {
  const label = state + " " + viewport.width + "w " + theme;
  const context = await browser.newContext({ viewport, colorScheme: theme, deviceScaleFactor: 1 });
  const proto = await openPrototype(context, STATES[state].prototype ?? { state }, theme);
  const built = await openBuilt(context, state, theme);
  const protoShot = await proto.screenshot({ fullPage: true });
  const builtShot = await built.screenshot({ fullPage: true });
  const reads = cardReads(state);
  const protoCard = await proto.evaluate(readCard, reads.proto);
  const builtCard = await built.evaluate(readCard, reads.built);
  const wrapped = takeKnownFileNameWrap(protoCard.tree);
  const found = [];
  const primary = takeKnownPrimaryButton(state, protoCard.tree, builtCard.tree);
  found.push(...primary.problems);
  if (protoCard.background !== builtCard.background) {
    found.push("page background: prototype " + protoCard.background + ", built " + builtCard.background);
  }
  differences(protoCard.tree, builtCard.tree, reads.path, found);
  found.push(...(await callDifferences(built, STATES[state].calls)));
  const heights = await built.evaluate(() => window.__heights ?? []);
  console.log((found.length ? "FAIL " : "ok   ") + label + " (" + countNodes(protoCard.tree) + " elements, window height reports " + JSON.stringify(heights) + ")");
  for (const line of found) console.log("       " + line);
  if (primary.note) console.log("       " + primary.note);
  for (const text of wrapped) console.log("       known wrap difference (a real backup name is wider than the window): the prototype keeps " + JSON.stringify(text) + " on one line");
  const file = NodePath.join(outDir, state + "-" + viewport.width + "-" + theme + ".png");
  await stack(browser, protoShot, builtShot, file, label);
  await context.close();
  return found.length;
}

const VIDEO_SIZE = { width: 1280, height: 720 };

async function captureVideos(browser) {
  const folder = NodePath.join(outDir, "motion");
  NodeFS.mkdirSync(folder, { recursive: true });
  const save = async (context, page, name) => {
    const video = page.video();
    await context.close();
    NodeFS.renameSync(await video.path(), NodePath.join(folder, name));
  };

  const protoContext = await browser.newContext({ viewport: VIDEO_SIZE, colorScheme: "light", recordVideo: { dir: folder, size: VIDEO_SIZE } });
  const proto = await protoContext.newPage();
  await proto.goto(prototypeUrl("play", "light"));
  await proto.evaluate(() => window.craftPlay.start("nofix"));
  await proto.waitForSelector(".closed-note.on", { timeout: 60_000 });
  await save(protoContext, proto, "prototype-play-nofix.webm");

  const builtContext = await browser.newContext({ viewport: VIDEO_SIZE, colorScheme: "light", recordVideo: { dir: folder, size: VIDEO_SIZE } });
  const built = await builtContext.newPage();
  await built.addInitScript(installBridge, { launchState: { kind: "starting" }, themeName: "light", animatesResize: true });
  await built.goto(builtUrl());
  await built.waitForSelector("section");
  const push = (state) => built.evaluate((next) => window.__pushLaunchState(next), state);
  await push({ kind: "updating", stage: "saving", done: 0, total: 20 });
  await built.waitForTimeout(1500);
  for (let done = 1; done <= 12; done += 1) {
    await push({ kind: "updating", stage: "applying", done, total: 20 });
    await built.waitForTimeout(90);
  }
  await built.waitForTimeout(1000);
  await push(FAILED);
  await built.waitForTimeout(2400);
  await built.getByRole("button", { name: "Details", exact: true }).click();
  await built.waitForTimeout(2400);
  await built.getByRole("button", { name: "Copy details", exact: true }).click();
  await built.waitForTimeout(1800);
  await built.getByRole("button", { name: "Quit", exact: true }).click();
  await built.waitForTimeout(500);
  await save(builtContext, built, "built-nofix.webm");
}

const browser = await chromium.launch({ headless: true });
let failures = 0;
const report = (name, problems) => {
  console.log(problems.length ? "FAIL " + name : "ok   " + name);
  for (const line of problems) console.log("       " + line);
  failures += problems.length;
};
try {
  if (!options.only || options.only === "visual") {
    for (const [state, viewport, theme] of Object.keys(STATES).flatMap((s) => VIEWPORTS.flatMap((v) => THEMES.map((t) => [s, v, t])))) {
      failures += await compareStateCard(browser, state, viewport, theme);
    }
  }
  if (!options.only || options.only === "motion") {
    report("motion (tokens, transitions, fade-in, fade-out, reduced motion)", await motionChecks(browser));
    report("Details open and close curve against ?state=play", await detailsCurveChecks(browser));
    report("one-step resize (no height glide, quick fade of the contents)", await oneStepResizeChecks(browser));
  }
  if (!options.only || options.only === "capture") {
    await captureVideos(browser);
    console.log("ok   motion videos: " + NodePath.join(outDir, "motion"));
  }
} finally {
  await browser.close();
}
console.log("screenshots: " + outDir);
console.log(failures === 0 ? "launch card matches the prototype" : failures + " difference(s) between the prototype and the built card");
process.exit(failures === 0 ? 0 : 1);
