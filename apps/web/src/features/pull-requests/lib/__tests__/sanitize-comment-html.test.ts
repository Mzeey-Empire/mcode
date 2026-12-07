// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  isAllowedMediaUrl,
  isEmptyCommentHtml,
  sanitizeCommentHtml,
  type CommentHtmlNode,
} from "../sanitize-comment-html";

const SIGNED_IMAGE =
  "https://private-user-images.githubusercontent.com/1/2-abc.png?jwt=eyJ0";
const ATTACHMENT_VIDEO = "https://github.com/user-attachments/assets/1234-abcd";

function tags(nodes: readonly CommentHtmlNode[]): string[] {
  return nodes.flatMap((node) => (node.kind === "text" ? [] : [node.tag, ...tags(node.children)]));
}

function textOf(nodes: readonly CommentHtmlNode[]): string {
  return nodes.map((node) => (node.kind === "text" ? node.text : textOf(node.children))).join("");
}

function firstElement(nodes: readonly CommentHtmlNode[]) {
  const node = nodes.find((candidate) => candidate.kind === "element");
  if (!node || node.kind !== "element") throw new Error("expected an element");
  return node;
}

describe("sanitizeCommentHtml", () => {
  it("removes scripts, frames, styles, and forms together with their content", () => {
    const nodes = sanitizeCommentHtml(
      "<p>kept</p><script>alert(1)</script><iframe src='https://evil.test'></iframe><style>p{}</style><form><input name=x></form>",
    );

    expect(tags(nodes)).toEqual(["p"]);
    expect(textOf(nodes)).toBe("kept");
  });

  it("drops event handlers, inline styles, classes, and non-http links", () => {
    const nodes = sanitizeCommentHtml(
      "<p onclick='x()' style='color:red' class='big'><a href='javascript:alert(1)' onmouseover='x()'>bad</a> <a href='https://example.com/x'>good</a></p>",
    );

    const paragraph = firstElement(nodes);
    expect(paragraph.attrs).toEqual({});
    const links = paragraph.children.filter((child) => child.kind === "element");
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ tag: "a", attrs: { href: "https://example.com/x" } });
    expect(textOf(nodes)).toContain("bad");
  });

  it("keeps an image on a GitHub host", () => {
    const nodes = sanitizeCommentHtml(`<p><img src="${SIGNED_IMAGE}" alt="shot" width="300"></p>`);

    expect(firstElement(firstElement(nodes).children)).toMatchObject({
      tag: "img",
      attrs: { src: SIGNED_IMAGE, alt: "shot", width: "300" },
    });
  });

  it("removes an image on any other host and keeps its description as text", () => {
    const nodes = sanitizeCommentHtml(`<p><img src="https://tracker.example.com/pixel.png?u=1" alt="pixel"></p>`);

    expect(tags(nodes)).toEqual(["p"]);
    expect(textOf(nodes)).toBe("pixel");
  });

  it("keeps GitHub-hosted video and audio and drops one with no usable source", () => {
    const nodes = sanitizeCommentHtml(
      `<video src="${ATTACHMENT_VIDEO}" controls></video>` +
        `<audio><source src="https://github.com/user-attachments/assets/aud" type="audio/mpeg"></audio>` +
        `<video src="https://evil.test/v.mp4"></video>`,
    );

    expect(tags(nodes)).toEqual(["video", "audio", "source"]);
  });

  it("collapses a link around an image on a GitHub host into the image", () => {
    const nodes = sanitizeCommentHtml(`<a href="${SIGNED_IMAGE}"><img src="${SIGNED_IMAGE}" alt="x"></a>`);

    expect(tags(nodes)).toEqual(["img"]);
  });

  it("keeps a task-list checkbox and nothing else of an input", () => {
    const nodes = sanitizeCommentHtml("<li><input type='checkbox' checked disabled> done</li><input type='text'>");

    expect(tags(nodes)).toEqual(["li", "input"]);
    expect(firstElement(firstElement(nodes).children).attrs).toEqual({ type: "checkbox", checked: true });
  });

  it("stops at the depth limit instead of recursing forever", () => {
    const deep = "<div>".repeat(200) + "core" + "</div>".repeat(200);

    expect(textOf(sanitizeCommentHtml(deep))).toBe("core");
  });
});

describe("isAllowedMediaUrl", () => {
  it.each([
    [SIGNED_IMAGE, true],
    [ATTACHMENT_VIDEO, true],
    ["https://github.com/octo/repo/assets/1/abc", true],
    ["https://camo.githubusercontent.com/abc", true],
    ["http://private-user-images.githubusercontent.com/x.png", false],
    ["https://github.com/octo/repo/issues/1", false],
    ["https://evil.test/github.com/user-attachments/x", false],
    ["https://githubusercontent.com.evil.test/x.png", false],
    ["https://user:pw@camo.githubusercontent.com/x.png", false],
    ["data:image/png;base64,AAAA", false],
    ["not a url", false],
  ])("%s -> %s", (url, allowed) => {
    expect(isAllowedMediaUrl(url)).toBe(allowed);
  });
});

describe("sanitizeCommentHtml fenced code blocks", () => {
  it("keeps the language GitHub names on a fenced block's wrapper and no other class", () => {
    const nodes = sanitizeCommentHtml(
      '<div class="highlight highlight-source-diff notranslate position-relative overflow-auto" dir="auto" onclick="x()">'
        + '<pre class="notranslate">-old\n+new</pre></div>',
    );

    expect(firstElement(nodes).attrs).toEqual({ "data-code-language": "diff" });
  });

  it.each([
    ["highlight-source-<img src=x onerror=alert(1)>"],
    ['highlight-source-diff" onmouseover="x()'],
    [`highlight-source-${"a".repeat(33)}`],
    ["highlight-source-DIFF"],
    ["highlight-source-"],
    ["notranslate"],
  ])("never carries %s into the tree", (className) => {
    const nodes = sanitizeCommentHtml(`<div class='${className.replace(/'/g, "&#39;")}'><pre>x</pre></div>`);

    expect(firstElement(nodes).attrs).toEqual({});
  });
});

describe("isEmptyCommentHtml", () => {
  it("is empty for markup that shows nothing and not for text or media", () => {
    expect(isEmptyCommentHtml(sanitizeCommentHtml("<script>x()</script><p> </p>"))).toBe(true);
    expect(isEmptyCommentHtml(sanitizeCommentHtml("<p>hello</p>"))).toBe(false);
    expect(isEmptyCommentHtml(sanitizeCommentHtml(`<img src="${SIGNED_IMAGE}" alt="">`))).toBe(false);
  });
});
