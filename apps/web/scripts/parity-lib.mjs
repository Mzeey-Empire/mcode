/**
 * What the launch card parity script and the update pill parity script share: reading the computed style of every
 * visible element under a root, pairing two trees by structure, reporting each difference, and stacking screenshots.
 * Playwright comes from the worktree's .dev/playwright-scratch, as in the Electron live-testing skill.
 */
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { ensurePlaywright } from "../../../.agents/skills/electorn-live-testing/scripts/ensure-playwright.mjs";

export const REPO_ROOT = NodePath.resolve(NodeURL.fileURLToPath(new URL("../../../", import.meta.url)));
export const PROTOTYPE = NodePath.join(REPO_ROOT, "docs/prototypes/database-upgrade-screen/launch-window.html");

/** The prototype page for a state and theme. */
export const prototypeUrl = (state, theme) => NodeURL.pathToFileURL(PROTOTYPE).href + "?state=" + state + "&theme=" + theme;

/** Playwright's Chromium, installed in the worktree's scratch folder on first use. */
export function loadChromium() {
  const scratchModules = ensurePlaywright(REPO_ROOT);
  const scratchRequire = NodeModule.createRequire(NodePath.join(NodePath.dirname(scratchModules), "package.json"));
  return scratchRequire("playwright").chromium;
}

export const STYLE_PROPS = [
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
export const FILL_SKIPPED_PROPS = new Set(["transform"]);
/** A spinner turns, so its transform is whatever frame the screenshot caught; what must match is the animation that turns it. */
export const SPINNER_PROPS = ["animation-name", "animation-duration", "animation-timing-function", "animation-iteration-count"];
export const PLAY_WRAPPERS = ".pc, .rt";
export const RECT_TOLERANCE_PX = 0.5;


/**
 * Reads the computed style of every visible element under `rootSelector`. `options.keepRootStyle` keeps the root's own
 * background and flex facts (a pill or a popover card is compared whole, not as the page's wrapper), and
 * `options.pseudoDots` reads a ::before box that draws a list dot, which the launch card never has.
 */
export function readCard([rootSelector, props, fillSkipped, spinnerProps, wrappers, options = {}]) {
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
    if (before.content === "none" || before.content === "normal" || before.display === "none") return null;
    if (!masked) return options.pseudoDots ? dot(before, inert) : null;
    const glyph = icon(before.width, before.height, before.backgroundColor, inert);
    glyph.style.transform = before.transform;
    return glyph;
  }
  // Tailwind's rounded-full computes to calc(infinity * 1px), 3.35544e+07px; a hand-written pill uses 9999px. Both are a circle.
  const fullyRound = (radius) => (parseFloat(radius) >= 9999 ? "9999px" : radius);
  /** A ::before box with its own size and fill, such as a list dot, read as an element of its own. */
  function dot(before, inert) {
    const glyph = icon(before.width, before.height, before.backgroundColor, inert);
    glyph.tag = "dot";
    Object.assign(glyph.style, {
      "margin-top": before.marginTop, "margin-right": before.marginRight, "border-top-left-radius": fullyRound(before.borderTopLeftRadius),
      "flex-shrink": before.flexShrink, display: before.display,
    });
    return glyph;
  }
  function readSpinner(node, cs, box) {
    for (const prop of spinnerProps) node.style[prop] = cs.getPropertyValue(prop);
    delete node.style.transform;
    // A turning box's bounding rect grows and shrinks with the frame; its centre and its own size do not.
    const [width, height] = [parseFloat(cs.width), parseFloat(cs.height)];
    node.rect = { x: box.x + box.width / 2 - width / 2, y: box.y + box.height / 2 - height / 2, w: width, h: height };
  }
  function readAsPage(node) {
    node.style["background-color"] = "(compared as page background)";
    // The root is the page's own wrapper; its place in the page is compared by box, not by how the page lays it out.
    for (const prop of ["min-width", "flex-grow", "flex-shrink"]) delete node.style[prop];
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
    if (el.classList.contains("spinner") || el.dataset.slot === "spinner") readSpinner(node, cs, box);
    if (!parent && !options.keepRootStyle) readAsPage(node);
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
export function paintedShadows(shadow) {
  const layers = shadow.split(/,\s*(?![^(]*\))/).filter((layer) => layer !== "rgba(0, 0, 0, 0) 0px 0px 0px 0px" && layer !== "none");
  return layers.length ? layers.join(", ") : "none";
}

/** Drops what cannot paint: the style and colour of a border with no width (Tailwind's base sets "solid" there), and empty shadow layers. */
export function paintable(style) {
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

export function identityDifferences(proto, built, note) {
  for (const key of ["tag", "role", "aria", "text"]) {
    if (proto[key] !== built[key]) note(key, proto[key], built[key]);
  }
}

export function boxDifferences(proto, built, note) {
  if (!proto.rect || !built.rect) return;
  const isFill = proto.fill !== undefined;
  for (const key of ["x", "y", "w", "h"]) {
    if (isFill && (key === "x" || key === "w")) continue;
    if (Math.abs(proto.rect[key] - built.rect[key]) > RECT_TOLERANCE_PX) note("box " + key, proto.rect[key], built.rect[key]);
  }
  if (isFill && Math.abs(proto.fill - built.fill) > 0.005) note("visible fill", proto.fill, built.fill);
}

export function styleDifferences(proto, built, note) {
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

export function differences(proto, built, path, out) {
  const here = path + ">" + proto.tag + (proto.role ? "[" + proto.role + "]" : "");
  const note = (what, p, b) => out.push(here + " " + what + ": prototype " + JSON.stringify(p) + ", built " + JSON.stringify(b));
  identityDifferences(proto, built, note);
  boxDifferences(proto, built, note);
  styleDifferences(proto, built, note);
  if (proto.children.length !== built.children.length) note("visible children", proto.children.length, built.children.length);
  const shared = Math.min(proto.children.length, built.children.length);
  for (let i = 0; i < shared; i += 1) differences(proto.children[i], built.children[i], here + "#" + i, out);
}

export function countNodes(node) {
  return 1 + node.children.reduce((sum, child) => sum + countNodes(child), 0);
}

export async function settled(page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    for (let i = 0; i < 3; i += 1) {
      // A scroll-driven animation (text and list fades) ends only when its scroller does, so it is not waited for.
      const finite = document.getAnimations().filter((a) => a.effect.getComputedTiming().iterations !== Infinity && a.timeline instanceof DocumentTimeline);
      await Promise.all(finite.map((a) => a.finished.catch(() => undefined)));
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }
  });
}


export async function stack(browser, protoPng, builtPng, file, label) {
  const page = await browser.newPage();
  const img = (png) => '<img style="display:block" src="data:image/png;base64,' + png.toString("base64") + '">';
  await page.setContent(
    '<body style="margin:0;background:#888;font:12px monospace;color:#fff"><div style="padding:4px">prototype ' + label + "</div>" +
      img(protoPng) + '<div style="padding:4px">built</div>' + img(builtPng) + "</body>",
  );
  await page.screenshot({ path: file, fullPage: true });
  await page.close();
}

