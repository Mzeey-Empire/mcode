#!/usr/bin/env node
/**
 * Compares the built "Updated to" pill and its "What's new" card with the prototype's `updated` state, element by
 * element, and exits non-zero on any difference.
 *
 * It opens docs/prototypes/database-upgrade-screen/launch-window.html (?state=updated&theme=<t>) and the web dev
 * server's /update-pill.html page: the real sidebar frame and footer with the update slot, for a fake
 * window.desktopBridge that reports a launch after 0.13.0 with six release notes. The built card is opened the way a
 * user opens it: the pointer rests on the pill until the card shows, then moves into the card. For each width, height
 * and theme it reads the computed style and box of every visible element of the pill and of the card, pairs them by
 * structure and prints every difference. The card's own checks: it is centred on the pill, or kept 8px inside the
 * window's edges when centring would leave it; it sits 8px above the pill; its list scrolls with fade edges at a short
 * window height and does not when the list fits. It writes stacked screenshots (prototype above built) to the output
 * folder.
 *
 * Only the pill and the card are compared: the prototype's draft chrome (state and theme links, notes, play bar) and the
 * rest of its main window are not part of the product being checked. The prototype draws the sidebar as a full-width
 * drawer below 700px; the product has no drawer, so the prototype's sidebar is set to the width the built sidebar has.
 *
 *   bun run --cwd apps/web dev -- --port 5189 --strictPort      # in the background
 *   node apps/web/scripts/update-pill-parity.mjs [--url http://localhost:5189] [--out <folder>]
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import {
  FILL_SKIPPED_PROPS, REPO_ROOT, SPINNER_PROPS, STYLE_PROPS,
  countNodes, differences, loadChromium, prototypeUrl, readCard, settled, stack,
} from "./parity-lib.mjs";

const VERSION = "0.14.0";
const NOTES = [
  "Archived threads now live under \u201CArchived\u201D",
  "Move a thread to another project from the keyboard",
  "Create a project from a thread\u2019s folder",
  "Copy a new project\u2019s folder to another drive, with progress",
  "Long threads scroll more smoothly",
  "Fixed a crash when a worktree folder was deleted",
].map((item) => "- " + item).join("\n");
const RELEASE_URL = "https://github.com/mzeey-empire/mcode/releases/tag/v" + VERSION;
const EDGE_PX = 8;
const GAP_PX = 8;
const GEOMETRY_TOLERANCE_PX = 0.5;
const SCROLL_PROBE_PX = 60;

const PILL = { proto: ".slot .pill", built: '[data-testid="sidebar-update-slot"] > button' };
const CARD = { proto: "#card", built: '[data-testid="release-notes-card"]' };
const LIST_BODY = { proto: "#card .body", built: '[data-testid="release-notes-card"] > .scroll-fade-y' };

const VIEWPORTS = [
  { name: "tall", width: 1280, height: 720 },
  { name: "tall", width: 480, height: 720 },
  { name: "short", width: 1280, height: 300 },
  { name: "short", width: 480, height: 300 },
];
const THEMES = ["light", "dark"];

/**
 * Differences kept on purpose, dropped from the comparison and printed with their reason. The prototype positions its
 * card with position:absolute inside its window; the built card is a child of a floating-ui positioner, so its own
 * position is static and the placement is compared by its box instead.
 */
const KNOWN_CARD_ROOT = {
  props: ["position", "max-width"],
  reason: "the built card sits inside a positioner, so its placement is compared by its box; the prototype caps its width with a percentage and the built card with the positioner's resolved available width, and the edge checks cover both",
};

const { values: options } = NodeUtil.parseArgs({
  options: { url: { type: "string", default: "http://localhost:5189" }, out: { type: "string" } },
  strict: true,
});
const outDir = NodePath.resolve(options.out ?? NodePath.join(REPO_ROOT, ".dev", "update-pill-parity", new Date().toISOString().replace(/[:.]/g, "-")));
NodeFS.mkdirSync(outDir, { recursive: true });
const chromium = loadChromium();

function installBridge({ notes, version, themeName }) {
  localStorage.setItem("mcode-theme", themeName);
  localStorage.removeItem("mcode-whats-new-seen-version");
  window.__opened = [];
  // The page must never reach a server on this machine.
  window.WebSocket = class {
    constructor(url) {
      // Vite's hot-reload socket goes to the dev server that serves this page; any other target is a leak.
      if (new URL(String(url), location.href).host !== location.host) window.__socketAttempts = (window.__socketAttempts ?? 0) + 1;
      throw new Error("the parity page must not open a socket");
    }
  };
  window.desktopBridge = {
    openExternalUrl: (url) => { window.__opened.push(url); return Promise.resolve(); },
    app: {
      getVersion: () => Promise.resolve(version),
      getPreviousLaunchVersion: () => Promise.resolve("0.13.0"),
      getInstalledReleaseNotes: () => Promise.resolve(notes),
      getUpdateStatus: () => Promise.resolve({ state: "idle" }),
      checkForUpdates: () => Promise.resolve({ state: "idle" }),
      downloadUpdate: () => Promise.resolve(),
      installUpdate: () => Promise.resolve({ kind: "started" }),
      installWhenIdle: () => Promise.resolve(),
      cancelInstallWhenIdle: () => Promise.resolve(),
      onUpdateStatus: () => () => undefined,
      offUpdateStatus: () => undefined,
    },
  };
}

async function openBuilt(context, theme) {
  const page = await context.newPage();
  await page.addInitScript(installBridge, { notes: NOTES, version: VERSION, themeName: theme });
  await page.goto(new URL("/update-pill.html", options.url).href);
  const pill = page.locator(PILL.built);
  await pill.waitFor({ timeout: 90_000 });
  await settled(page);
  const sidebarWidth = await page.evaluate(() => document.querySelector('[data-testid="sidebar"]').getBoundingClientRect().width);
  await pill.hover();
  await page.waitForSelector(CARD.built, { timeout: 10_000 });
  const card = await page.locator(CARD.built).boundingBox();
  // The card stays open while the pointer is inside it; resting on its padding keeps every control unhovered.
  await page.mouse.move(card.x + 6, card.y + 6);
  await settled(page);
  return { page, sidebarWidth };
}

async function openPrototype(context, theme, sidebarWidth) {
  const page = await context.newPage();
  await page.goto(prototypeUrl("updated", theme));
  await page.addStyleTag({ content: ".chrome, .pbar { display: none !important; } .sb { width: " + sidebarWidth + "px !important; }" });
  await page.evaluate(() => window.placeCard());
  await settled(page);
  return page;
}

const readOf = (selector) => [selector, STYLE_PROPS, [...FILL_SKIPPED_PROPS], SPINNER_PROPS, null, { keepRootStyle: true, pseudoDots: true }];

async function readPair(proto, built, which) {
  const [protoRead, builtRead] = await Promise.all([proto.evaluate(readCard, readOf(which.proto)), built.evaluate(readCard, readOf(which.built))]);
  return [protoRead.tree, builtRead.tree];
}

function dropKnown(trees, known) {
  for (const tree of trees) for (const prop of known.props) delete tree.style[prop];
}

async function geometry(page, which) {
  return page.evaluate(([card, pill, body]) => {
    const rect = (selector) => document.querySelector(selector).getBoundingClientRect();
    const list = document.querySelector(body);
    return {
      pill: rect(pill).toJSON(), card: rect(card).toJSON(), viewport: { width: innerWidth, height: innerHeight },
      scrolls: list.scrollHeight > list.clientHeight + 1,
    };
  }, [CARD[which], PILL[which], LIST_BODY[which]]);
}

function placementProblems(g) {
  const problems = [];
  const expect = (what, actual, wanted) => {
    if (Math.abs(actual - wanted) > GEOMETRY_TOLERANCE_PX) problems.push("placement: " + what + " " + actual + ", expected " + wanted);
  };
  const centre = g.pill.x + g.pill.width / 2;
  const centred = centre - g.card.width / 2;
  const left = Math.min(Math.max(centred, EDGE_PX), g.viewport.width - EDGE_PX - g.card.width);
  expect("card left", g.card.x, left);
  expect("card bottom above the pill", g.card.bottom, g.pill.top - GAP_PX);
  if (g.card.top < EDGE_PX - GEOMETRY_TOLERANCE_PX) problems.push("placement: card top " + g.card.top + " is inside the " + EDGE_PX + "px edge");
  return problems;
}

function geometryProblems(viewport, protoGeometry, builtGeometry) {
  const problems = [...placementProblems(builtGeometry).map((p) => "built " + p), ...placementProblems(protoGeometry).map((p) => "prototype " + p)];
  if (protoGeometry.scrolls !== builtGeometry.scrolls) problems.push("list scrolls: prototype " + protoGeometry.scrolls + ", built " + builtGeometry.scrolls);
  if (viewport.name === "short" && !builtGeometry.scrolls) problems.push("the short window did not make the built list scroll; lower its height");
  if (viewport.name === "tall" && builtGeometry.scrolls) problems.push("the built list scrolls in a tall window");
  return problems;
}

async function scrollTo(page, which, top) {
  await page.evaluate(([selector, y]) => { document.querySelector(selector).scrollTop = y; }, [LIST_BODY[which], top]);
  await settled(page);
}

async function compareOne(browser, viewport, theme) {
  const label = viewport.name + " " + viewport.width + "x" + viewport.height + " " + theme;
  const context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height }, colorScheme: theme, deviceScaleFactor: 1 });
  const { page: built, sidebarWidth } = await openBuilt(context, theme);
  const proto = await openPrototype(context, theme, sidebarWidth);
  const found = [];
  const note = (where, trees) => {
    dropKnown(trees, KNOWN_CARD_ROOT);
    differences(trees[0], trees[1], where, found);
    return countNodes(trees[0]);
  };
  const [protoPill, builtPill] = await readPair(proto, built, PILL);
  const pillCount = note("pill", [protoPill, builtPill]);
  const cardCount = note("card", await readPair(proto, built, CARD));
  const [protoGeometry, builtGeometry] = [await geometry(proto, "proto"), await geometry(built, "built")];
  found.push(...geometryProblems(viewport, protoGeometry, builtGeometry));
  const shots = [await proto.screenshot({ fullPage: true }), await built.screenshot({ fullPage: true })];
  if (builtGeometry.scrolls) {
    await Promise.all([scrollTo(proto, "proto", SCROLL_PROBE_PX), scrollTo(built, "built", SCROLL_PROBE_PX)]);
    const scrolled = await readPair(proto, built, CARD);
    note("card scrolled", scrolled);
  }
  const sockets = await built.evaluate(() => window.__socketAttempts ?? 0);
  if (sockets !== 0) found.push("the built page tried to open " + sockets + " socket(s)");
  console.log((found.length ? "FAIL " : "ok   ") + label + " (" + pillCount + " pill + " + cardCount + " card elements, list " + (builtGeometry.scrolls ? "scrolls" : "fits") + ")");
  for (const line of found) console.log("       " + line);
  await stack(browser, shots[0], shots[1], NodePath.join(outDir, viewport.name + "-" + viewport.width + "x" + viewport.height + "-" + theme + ".png"), label);
  await context.close();
  return found.length;
}

const browser = await chromium.launch({ headless: true });
let failures = 0;
try {
  for (const viewport of VIEWPORTS) for (const theme of THEMES) failures += await compareOne(browser, viewport, theme);
} finally {
  await browser.close();
}
console.log("known difference kept on purpose: card root " + KNOWN_CARD_ROOT.props.join(", ") + " (" + KNOWN_CARD_ROOT.reason + ")");
console.log("link target the card opens: " + RELEASE_URL);
console.log("screenshots: " + outDir);
console.log(failures === 0 ? "the update pill and its card match the prototype" : failures + " difference(s) between the prototype and the built pill and card");
process.exit(failures === 0 ? 0 : 1);
