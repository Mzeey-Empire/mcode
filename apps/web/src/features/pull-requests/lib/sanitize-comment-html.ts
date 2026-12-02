/**
 * Allowlist sanitiser for the `bodyHTML` GitHub renders for a comment.
 *
 * The result is a plain tree the caller turns into React elements, so no string of HTML is ever handed to
 * `innerHTML` and nothing the sender wrote can run. A document made by `DOMParser` is inert: scripts do not
 * execute and images, video, and audio are not fetched while the markup is read.
 */

/** One node of sanitised comment HTML. */
export type CommentHtmlNode =
  | { readonly kind: "text"; readonly text: string }
  | {
    readonly kind: "element";
    readonly tag: CommentHtmlTag;
    readonly attrs: Readonly<Record<string, string | true>>;
    readonly children: readonly CommentHtmlNode[];
  };

const ALLOWED_TAGS = [
  "a", "b", "blockquote", "br", "code", "del", "details", "div", "em", "h1", "h2", "h3", "h4", "h5", "h6",
  "hr", "i", "img", "input", "ins", "kbd", "li", "ol", "p", "pre", "s", "span", "strong", "sub", "summary",
  "sup", "table", "tbody", "td", "tfoot", "th", "thead", "tr", "ul", "video", "audio", "source",
] as const;

/** Tag names the sanitiser lets through. */
export type CommentHtmlTag = (typeof ALLOWED_TAGS)[number];

const ALLOWED_TAG_SET: ReadonlySet<string> = new Set(ALLOWED_TAGS);

/** Elements removed together with everything inside them, because their content is code or foreign markup. */
const DROPPED_WITH_CONTENT: ReadonlySet<string> = new Set([
  "script", "style", "iframe", "frame", "frameset", "object", "embed", "applet", "noscript", "template",
  "svg", "math", "form", "select", "textarea", "button", "link", "meta", "base", "title", "head", "canvas",
  "dialog", "portal", "slot",
]);

const MAX_DEPTH = 24;
const MAX_NODES = 4_000;
const NUMBER_PATTERN = /^\d{1,5}$/;
const MEDIA_TYPE_PATTERN = /^(?:audio|video)\/[a-z0-9.+-]{1,40}$/i;
const GITHUB_REPOSITORY_ASSET_PATH = /^\/[^/]+\/[^/]+\/(?:assets|raw|blob)\//;

function parseHttpsUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    return url;
  } catch {
    return null;
  }
}

/**
 * Whether a media source stays on GitHub's own hosts. GitHub rewrites a sender's image to its camo proxy or
 * a signed `private-user-images` URL, so anything else is a sender-controlled host and must never be requested.
 */
export function isAllowedMediaUrl(value: string): boolean {
  const url = parseHttpsUrl(value);
  if (!url) return false;
  if (url.hostname === "github.com") {
    return url.pathname.startsWith("/user-attachments/") || GITHUB_REPOSITORY_ASSET_PATH.test(url.pathname);
  }
  return url.hostname.endsWith(".githubusercontent.com");
}

function isSafeLinkUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password;
  } catch {
    return false;
  }
}

interface Budget {
  nodes: number;
}

type Attrs = Record<string, string | true>;

/** Reads the attributes one tag may keep, or null when the element cannot stand without a valid one. */
type AttributeReader = (element: Element) => Attrs | null;

function numberAttr(element: Element, name: string, into: Attrs): void {
  const value = element.getAttribute(name);
  if (value !== null && NUMBER_PATTERN.test(value)) into[name] = value;
}

function mediaSource(element: Element): string | null {
  const src = element.getAttribute("src");
  return src && isAllowedMediaUrl(src) ? src : null;
}

const readLink: AttributeReader = (element) => {
  const href = element.getAttribute("href");
  const attrs: Attrs = {};
  if (href && isSafeLinkUrl(href)) attrs.href = href;
  return attrs;
};

const readImage: AttributeReader = (element) => {
  const src = mediaSource(element);
  if (!src) return null;
  const attrs: Attrs = { src, alt: element.getAttribute("alt") ?? "" };
  numberAttr(element, "width", attrs);
  numberAttr(element, "height", attrs);
  return attrs;
};

const readVideo: AttributeReader = (element) => {
  const attrs: Attrs = {};
  const src = mediaSource(element);
  if (src) attrs.src = src;
  numberAttr(element, "width", attrs);
  numberAttr(element, "height", attrs);
  return attrs;
};

const readAudio: AttributeReader = (element) => {
  const src = mediaSource(element);
  const attrs: Attrs = {};
  if (src) attrs.src = src;
  return attrs;
};

const readSource: AttributeReader = (element) => {
  const src = mediaSource(element);
  if (!src) return null;
  const attrs: Attrs = { src };
  const type = element.getAttribute("type");
  if (type && MEDIA_TYPE_PATTERN.test(type)) attrs.type = type;
  return attrs;
};

const readCell: AttributeReader = (element) => {
  const attrs: Attrs = {};
  numberAttr(element, "colspan", attrs);
  numberAttr(element, "rowspan", attrs);
  return attrs;
};

const readOrderedList: AttributeReader = (element) => {
  const attrs: Attrs = {};
  numberAttr(element, "start", attrs);
  return attrs;
};

const readDetails: AttributeReader = (element) => {
  const attrs: Attrs = {};
  if (element.hasAttribute("open")) attrs.open = true;
  return attrs;
};

// Only GitHub's task-list checkbox survives, and it is always inert.
const readCheckbox: AttributeReader = (element) => {
  if (element.getAttribute("type")?.toLowerCase() !== "checkbox") return null;
  const attrs: Attrs = { type: "checkbox" };
  if (element.hasAttribute("checked")) attrs.checked = true;
  return attrs;
};

const ATTRIBUTE_READERS: Partial<Record<CommentHtmlTag, AttributeReader>> = {
  a: readLink,
  img: readImage,
  video: readVideo,
  audio: readAudio,
  source: readSource,
  td: readCell,
  th: readCell,
  ol: readOrderedList,
  details: readDetails,
  input: readCheckbox,
};

function keptAttributes(tag: CommentHtmlTag, element: Element): Attrs | null {
  const read = ATTRIBUTE_READERS[tag];
  return read ? read(element) : {};
}

function significant(children: readonly CommentHtmlNode[]): CommentHtmlNode[] {
  return children.filter((child) => child.kind !== "text" || child.text.trim() !== "");
}

function isMediaTag(tag: CommentHtmlTag): boolean {
  return tag === "video" || tag === "audio";
}

function hasMediaSource(attrs: Attrs, children: readonly CommentHtmlNode[]): boolean {
  return Boolean(attrs.src) || children.some((child) => child.kind === "element" && child.tag === "source");
}

/** A removed image keeps its description, so the sentence around it still reads. */
function removedImageText(tag: CommentHtmlTag, element: Element): CommentHtmlNode[] {
  const alt = tag === "img" ? (element.getAttribute("alt") ?? "") : "";
  return alt ? [{ kind: "text", text: alt }] : [];
}

/** A picture wrapped in a link to its own file shows once, as the picture that opens the lightbox. */
function loneLinkedImage(tag: CommentHtmlTag, attrs: Attrs, children: readonly CommentHtmlNode[]): CommentHtmlNode | null {
  if (tag !== "a" || typeof attrs.href !== "string" || !isAllowedMediaUrl(attrs.href)) return null;
  const only = significant(children);
  const [first] = only;
  return only.length === 1 && first?.kind === "element" && first.tag === "img" ? first : null;
}

function buildElement(
  tag: CommentHtmlTag,
  element: Element,
  children: CommentHtmlNode[],
  budget: Budget,
): CommentHtmlNode[] {
  const attrs = keptAttributes(tag, element);
  if (!attrs) return removedImageText(tag, element);
  if (tag === "a" && !attrs.href) return children;
  if (isMediaTag(tag) && !hasMediaSource(attrs, children)) return [];
  budget.nodes -= 1;
  return [loneLinkedImage(tag, attrs, children) ?? { kind: "element", tag, attrs, children }];
}

function convertChildren(parent: Node, depth: number, budget: Budget): CommentHtmlNode[] {
  const out: CommentHtmlNode[] = [];
  for (const child of Array.from(parent.childNodes)) {
    if (budget.nodes <= 0) break;
    out.push(...convertNode(child, depth, budget));
  }
  return out;
}

function convertElement(element: Element, depth: number, budget: Budget): CommentHtmlNode[] {
  const name = element.tagName.toLowerCase();
  if (DROPPED_WITH_CONTENT.has(name)) return [];
  if (depth >= MAX_DEPTH) return [{ kind: "text", text: element.textContent ?? "" }];
  const children = convertChildren(element, depth + 1, budget);
  if (!ALLOWED_TAG_SET.has(name)) return children;
  return buildElement(name as CommentHtmlTag, element, children, budget);
}

function convertNode(node: Node, depth: number, budget: Budget): CommentHtmlNode[] {
  if (node.nodeType === 3) {
    budget.nodes -= 1;
    return [{ kind: "text", text: node.textContent ?? "" }];
  }
  if (node.nodeType !== 1) return [];
  return convertElement(node as Element, depth, budget);
}

/**
 * Turn GitHub's rendered comment HTML into a tree that holds only allowlisted elements and attributes.
 * Scripts, event handlers, styles, frames, and any media source outside GitHub's hosts are gone.
 */
export function sanitizeCommentHtml(html: string): CommentHtmlNode[] {
  const document = new DOMParser().parseFromString(html, "text/html");
  return convertChildren(document.body, 0, { nodes: MAX_NODES });
}

function isVisibleMedia(tag: CommentHtmlTag): boolean {
  return tag === "img" || isMediaTag(tag);
}

/** Whether a sanitised tree shows nothing, so the caller can fall back to the Markdown source. */
export function isEmptyCommentHtml(nodes: readonly CommentHtmlNode[]): boolean {
  return nodes.every((node) =>
    node.kind === "text" ? node.text.trim() === "" : !isVisibleMedia(node.tag) && isEmptyCommentHtml(node.children));
}
