import { createElement, memo, useState, type ReactNode } from "react";
import { ImageAttachmentLightbox, type ImageLightboxSlide } from "@/components/chat/ImageAttachmentLightbox";
import type { CommentHtmlNode } from "../lib/sanitize-comment-html";

const VOID_TAGS: ReadonlySet<string> = new Set(["br", "hr", "input", "source"]);
const REACT_ATTRIBUTE_NAMES: Readonly<Record<string, string>> = { colspan: "colSpan", rowspan: "rowSpan" };
const MEDIA_CLASS = "max-h-80 max-w-full rounded-md border border-border";

type ElementNode = Extract<CommentHtmlNode, { kind: "element" }>;

interface RenderContext {
  readonly onZoom: (slide: ImageLightboxSlide) => void;
  /** An image inside a link keeps the link's click, so it does not also open the lightbox. */
  readonly inLink: boolean;
}

function reactProps(attrs: ElementNode["attrs"]): Record<string, unknown> {
  const props: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(attrs)) props[REACT_ATTRIBUTE_NAMES[name] ?? name] = value;
  return props;
}

function renderImage(node: ElementNode, key: number, context: RenderContext): ReactNode {
  const src = String(node.attrs.src);
  const alt = String(node.attrs.alt ?? "");
  const picture = (
    <img
      src={src}
      alt={alt}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      className={`${MEDIA_CLASS} ${context.inLink ? "" : "cursor-zoom-in"}`}
    />
  );
  if (context.inLink) return <span key={key}>{picture}</span>;
  return (
    <button
      key={key}
      type="button"
      aria-label={alt ? `Open image: ${alt}` : "Open image"}
      className="block max-w-full cursor-zoom-in rounded-md p-0 text-left"
      onClick={() => context.onZoom({ src, title: alt || "Image" })}
    >
      {picture}
    </button>
  );
}

function renderMedia(node: ElementNode, key: number, children: ReactNode): ReactNode {
  const props = {
    key,
    controls: true,
    preload: "metadata",
    className: node.tag === "video" ? MEDIA_CLASS : "w-full max-w-md",
    ...(typeof node.attrs.src === "string" ? { src: node.attrs.src } : {}),
  };
  return createElement(node.tag, props, children);
}

function renderChildren(nodes: readonly CommentHtmlNode[], context: RenderContext): ReactNode[] {
  return nodes.map((node, index) => renderNode(node, index, context));
}

function renderElement(node: ElementNode, key: number, context: RenderContext): ReactNode {
  if (node.tag === "img") return renderImage(node, key, context);
  const childContext = node.tag === "a" ? { ...context, inLink: true } : context;
  const children = renderChildren(node.children, childContext);
  if (node.tag === "video" || node.tag === "audio") return renderMedia(node, key, children);
  const props: Record<string, unknown> = { key, ...reactProps(node.attrs) };
  if (node.tag === "a") Object.assign(props, { target: "_blank", rel: "noopener noreferrer nofollow" });
  if (node.tag === "input") Object.assign(props, { type: "checkbox", defaultChecked: node.attrs.checked === true, disabled: true });
  return VOID_TAGS.has(node.tag) ? createElement(node.tag, props) : createElement(node.tag, props, children);
}

function renderNode(node: CommentHtmlNode, key: number, context: RenderContext): ReactNode {
  return node.kind === "text" ? node.text : renderElement(node, key, context);
}

/** Renders a sanitised comment tree. Pictures open in a lightbox that closes on Escape. */
export const CommentHtml = memo(function CommentHtml({ nodes }: { readonly nodes: readonly CommentHtmlNode[] }) {
  const [zoomed, setZoomed] = useState<ImageLightboxSlide | null>(null);
  return (
    <>
      {renderChildren(nodes, { onZoom: setZoomed, inLink: false })}
      <ImageAttachmentLightbox
        open={zoomed !== null}
        onOpenChange={(open) => {
          if (!open) setZoomed(null);
        }}
        items={zoomed ? [zoomed] : []}
      />
    </>
  );
});

CommentHtml.displayName = "CommentHtml";
