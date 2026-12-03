#!/usr/bin/env node
/**
 * Compares the built launch card with its prototype, element by element, and exits non-zero on any difference.
 *
 * It opens docs/prototypes/database-upgrade-screen/launch-window.html (?state=<s>&theme=<t>) and the web dev server's
 * ?surface=launch page (with a fake window.desktopBridge.launch that returns the matching LaunchState) in the
 * states running and saving, at 1280 and 480 wide, in light and dark. For each pair it reads the computed style of
 * every visible element in the card, plus the page background, pairs the elements by structure, and prints every
 * difference. It then checks the motion tokens, the bar's transition and the card's fade durations, and writes
 * stacked screenshots (prototype above built) to the output folder.
 *
 *   bun run --cwd apps/web dev --port 5189 --strictPort      # in the background
 *   node apps/web/scripts/launch-card-parity.mjs [--url http://localhost:5189] [--out <folder>] [--only visual|motion]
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

/** The prototype's states and the LaunchState the desktop would send for each. */
const STATES = {
  running: { kind: "updating", stage: "applying", done: 12, total: 20 },
  saving: { kind: "updating", stage: "saving", done: 0, total: 20 },
};
const VIEWPORTS = [
  { width: 1280, height: 560 },
  { width: 480, height: 240 },
];
const THEMES = ["light", "dark"];

/** Computed properties compared on every element. Sizes and positions come from the box, not from computed width. */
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
];
/** The bar's fill moves by a full-width fill sliding under the track, so its own width and transform are not compared; the visible extent is. */
const FILL_SKIPPED_PROPS = new Set(["transform"]);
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
const builtUrl = () => new URL("/?surface=launch", options.url).href;

/** Runs in the page: reads the card's visible element tree and the page background it sits on. */
function readCard([rootSelector, props, fillSkipped]) {
  const hidden = (cs) => cs.display === "none" || cs.visibility === "hidden";
  const ownText = (el) => [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).filter(Boolean).join(" ");
  function walk(el, parent) {
    const cs = getComputedStyle(el);
    const box = el.getBoundingClientRect();
    const node = {
      tag: el.tagName.toLowerCase(),
      role: el.getAttribute("role"),
      aria: ["aria-label", "aria-valuemin", "aria-valuemax", "aria-valuenow"].map((a) => a + "=" + el.getAttribute(a)).join(" "),
      text: ownText(el),
      rect: { x: box.x, y: box.y, w: box.width, h: box.height },
      style: {},
      children: [],
    };
    for (const prop of props) node.style[prop] = cs.getPropertyValue(prop);
    if (!parent) node.style["background-color"] = "(compared as page background)";
    if (parent?.getAttribute("role") === "progressbar") {
      const track = parent.getBoundingClientRect();
      node.fill = Math.max(0, Math.min(box.right, track.right) - Math.max(box.left, track.left)) / track.width;
      for (const prop of fillSkipped) delete node.style[prop];
    }
    for (const child of el.children) if (!hidden(getComputedStyle(child))) node.children.push(walk(child, el));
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
  kept["box-shadow"] = paintedShadows(kept["box-shadow"]);
  return kept;
}

/** Differences in what the element is: its tag, role, accessible values and text. */
function identityDifferences(proto, built, note) {
  for (const key of ["tag", "role", "aria", "text"]) {
    if (proto[key] !== built[key]) note(key, proto[key], built[key]);
  }
}

/** Differences in where the element sits and how big it is; a bar fill is compared by how much of its track it covers. */
function boxDifferences(proto, built, note) {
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
      // A spinner never finishes, so only animations with an end are awaited.
      const finite = document.getAnimations().filter((a) => a.effect.getComputedTiming().iterations !== Infinity);
      await Promise.all(finite.map((a) => a.finished.catch(() => undefined)));
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }
  });
}

async function openBuilt(context, state, theme) {
  const page = await context.newPage();
  await page.addInitScript(
    ({ launchState, themeName }) => {
      localStorage.setItem("mcode-theme", themeName);
      const listeners = new Set();
      window.__pushLaunchState = (next) => listeners.forEach((listener) => listener(next));
      window.desktopBridge = {
        launch: {
          getState: () => Promise.resolve(launchState),
          onState: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
          reportContentSize: (height) => { (window.__heights ??= []).push(height); },
          quit: () => Promise.resolve(),
        },
      };
    },
    { launchState: STATES[state], themeName: theme },
  );
  await page.goto(builtUrl());
  await page.waitForSelector("[role=progressbar][aria-valuenow]", { timeout: 90_000 });
  await settled(page);
  return page;
}

async function openPrototype(context, state, theme) {
  const page = await context.newPage();
  await page.goto(prototypeUrl(state, theme));
  // The draft chrome sits under the card's page and is not part of the design; hiding it leaves the page the card is centred on.
  await page.addStyleTag({ content: ".chrome { display: none !important; }" });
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

/** The transition an element really has: "none" when no property transitions, whatever its duration says. */
const effectiveTransition = (t) => (t.property === "none" ? "none" : t.property + " " + t.duration + " " + t.timing);

async function readFillTransition(page, selector) {
  return page.evaluate((sel) => {
    const cs = getComputedStyle(document.querySelector(sel));
    return { property: cs.transitionProperty, duration: cs.transitionDuration, timing: cs.transitionTimingFunction };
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
    await context.close();

    // The card fades in over --duration-overlay (--duration-fast when motion is reduced) and out over --duration-fast.
    const fresh = await browser.newContext({ viewport: { width: 480, height: 240 }, reducedMotion, colorScheme: "light" });
    const page = await fresh.newPage();
    await page.addInitScript(() => {
      const listeners = new Set();
      window.__pushLaunchState = (next) => listeners.forEach((listener) => listener(next));
      window.desktopBridge = { launch: { getState: () => Promise.resolve({ kind: "starting" }), onState: (l) => { listeners.add(l); return () => listeners.delete(l); }, reportContentSize() {}, quit: () => Promise.resolve() } };
    });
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

/** Opens the prototype and the built card in one state, width and theme, prints their differences, and saves the stacked screenshot. Returns the number of differences. */
async function compareStateCard(browser, state, viewport, theme) {
  const label = state + " " + viewport.width + "w " + theme;
  const context = await browser.newContext({ viewport, colorScheme: theme, deviceScaleFactor: 1 });
  const proto = await openPrototype(context, state, theme);
  const built = await openBuilt(context, state, theme);
  const protoCard = await proto.evaluate(readCard, ["body > main.desk", STYLE_PROPS, [...FILL_SKIPPED_PROPS]]);
  const builtCard = await built.evaluate(readCard, ["#root > main", STYLE_PROPS, [...FILL_SKIPPED_PROPS]]);
  const found = [];
  if (protoCard.background !== builtCard.background) {
    found.push("page background: prototype " + protoCard.background + ", built " + builtCard.background);
  }
  differences(protoCard.tree, builtCard.tree, "desk", found);
  const heights = await built.evaluate(() => window.__heights ?? []);
  console.log((found.length ? "FAIL " : "ok   ") + label + " (" + countNodes(protoCard.tree) + " elements, window height reports " + JSON.stringify(heights) + ")");
  for (const line of found) console.log("       " + line);
  const file = NodePath.join(outDir, state + "-" + viewport.width + "-" + theme + ".png");
  await stack(browser, await proto.screenshot(), await built.screenshot(), file, label);
  await context.close();
  return found.length;
}

const browser = await chromium.launch({ headless: true });
let failures = 0;
try {
  const states = options.only === "motion" ? [] : Object.keys(STATES);
  for (const [state, viewport, theme] of states.flatMap((s) => VIEWPORTS.flatMap((v) => THEMES.map((t) => [s, v, t])))) {
    failures += await compareStateCard(browser, state, viewport, theme);
  }
  const motion = options.only === "visual" ? [] : await motionChecks(browser);
  console.log(motion.length ? "FAIL motion" : "ok   motion (tokens, bar fill transition, fade-in, fade-out, reduced motion)");
  for (const line of motion) console.log("       " + line);
  failures += motion.length;
} finally {
  await browser.close();
}
console.log("screenshots: " + outDir);
console.log(failures === 0 ? "launch card matches the prototype" : failures + " difference(s) between the prototype and the built card");
process.exit(failures === 0 ? 0 : 1);
