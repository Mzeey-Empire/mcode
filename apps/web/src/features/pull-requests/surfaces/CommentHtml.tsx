import { createElement, memo, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Pause, Play } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  ImageAttachmentLightbox,
  type ImageLightboxSlide,
  type LightboxVideoSource,
} from "@/components/chat/ImageAttachmentLightbox";
import { CODE_LANGUAGE_ATTRIBUTE, type CommentHtmlNode } from "../lib/sanitize-comment-html";
import { RemoteCodeBlock } from "./RemoteCodeBlock";

const VOID_TAGS: ReadonlySet<string> = new Set(["br", "hr", "input", "source"]);
const REACT_ATTRIBUTE_NAMES: Readonly<Record<string, string>> = { colspan: "colSpan", rowspan: "rowSpan" };
// object-contain: a picture sized by attributes and taller than max-h-80 shrinks inside its box instead of squashing.
const MEDIA_CLASS = "h-auto max-h-80 max-w-full object-contain rounded-md border border-border";

type ElementNode = Extract<CommentHtmlNode, { kind: "element" }>;

interface RenderContext {
  readonly onZoom: (index: number) => void;
  /** Where each picture and video sits among the comment's viewer slides. */
  readonly slideIndex: ReadonlyMap<ElementNode, number>;
  /** An image inside a link keeps the link's click, so it does not also open the lightbox. */
  readonly inLink: boolean;
  /** The language GitHub named on the block's wrapper, or empty when the sender gave none. */
  readonly codeLanguage: string;
}

interface CommentSlides {
  readonly slides: ImageLightboxSlide[];
  readonly indexOf: ReadonlyMap<ElementNode, number>;
}

/**
 * A video or audio element's formats, in document order: its own `src`, else every permitted child `source`.
 * An element with a `src` ignores its children, as a browser does.
 */
function mediaElementSources(node: ElementNode): LightboxVideoSource[] {
  if (typeof node.attrs.src === "string") return [{ src: node.attrs.src }];
  const sources: LightboxVideoSource[] = [];
  for (const child of node.children) {
    if (child.kind !== "element" || child.tag !== "source" || typeof child.attrs.src !== "string") continue;
    sources.push({ src: child.attrs.src, ...(typeof child.attrs.type === "string" ? { type: child.attrs.type } : {}) });
  }
  return sources;
}

function mediaElementSource(node: ElementNode): string | undefined {
  return mediaElementSources(node)[0]?.src;
}

/**
 * The viewer's slides in document order: every image that opens it (one not inside a link) and every
 * video with a source. A video stays playable inline and joins the viewer only for stepping through.
 */
function collectSlides(nodes: readonly CommentHtmlNode[]): CommentSlides {
  const slides: ImageLightboxSlide[] = [];
  const indexOf = new Map<ElementNode, number>();
  const visit = (list: readonly CommentHtmlNode[], inLink: boolean) => {
    for (const node of list) {
      if (node.kind !== "element") continue;
      const src = node.attrs.src;
      if (node.tag === "img" && !inLink) {
        indexOf.set(node, slides.length);
        slides.push({ kind: "image", src: String(src), title: String(node.attrs.alt ?? "") || "Image" });
      } else if (node.tag === "video") {
        const [first, ...rest] = mediaElementSources(node);
        if (first) {
          indexOf.set(node, slides.length);
          slides.push({ kind: "video", sources: [first, ...rest], title: "Video" });
        }
      }
      visit(node.children, inLink || node.tag === "a");
    }
  };
  visit(nodes, false);
  return { slides, indexOf };
}

function reactProps(attrs: ElementNode["attrs"]): Record<string, unknown> {
  const props: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(attrs)) props[REACT_ATTRIBUTE_NAMES[name] ?? name] = value;
  return props;
}

/**
 * The size GitHub gives a picture with `width` and `height` attributes. Without them an image drawn at
 * 129x28 renders at its natural size, which for a retina asset is several times larger. `h-auto` in
 * {@link MEDIA_CLASS} keeps the aspect ratio when `max-w-full` shrinks it. That same `h-auto` overrides the
 * `height` attribute, so a picture given a height alone also carries it as an inline style (which beats the
 * class) with `width: auto`, and its width follows the aspect ratio.
 */
function sizeProps(node: ElementNode): { width?: string; height?: string; style?: CSSProperties } {
  const { width, height } = node.attrs;
  return {
    ...(typeof width === "string" ? { width } : {}),
    ...(typeof height === "string" ? { height } : {}),
    ...(typeof height === "string" && typeof width !== "string" ? { style: { height: `${height}px`, width: "auto" } } : {}),
  };
}

function renderImage(node: ElementNode, key: number, context: RenderContext): ReactNode {
  const src = String(node.attrs.src);
  const alt = String(node.attrs.alt ?? "");
  const index = context.inLink ? undefined : context.slideIndex.get(node);
  const picture = (
    <img
      src={src}
      alt={alt}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      {...sizeProps(node)}
      className={`${MEDIA_CLASS} ${index === undefined ? "" : "cursor-zoom-in"}`}
    />
  );
  if (index === undefined) return <span key={key}>{picture}</span>;
  return (
    <button
      key={key}
      type="button"
      aria-label={alt ? `Open image: ${alt}` : "Open image"}
      className="block max-w-full cursor-zoom-in rounded-md p-0 text-left"
      onClick={() => context.onZoom(index)}
    >
      {picture}
    </button>
  );
}

function renderMedia(node: ElementNode, key: number, children: ReactNode): ReactNode {
  if (node.tag === "audio") return <CommentAudio key={key} node={node}>{children}</CommentAudio>;
  const props = {
    key,
    controls: true,
    preload: "metadata",
    className: node.tag === "video" ? MEDIA_CLASS : "w-full max-w-md",
    ...(typeof node.attrs.src === "string" ? { src: node.attrs.src } : {}),
    ...(node.tag === "video" ? sizeProps(node) : {}),
  };
  return createElement(node.tag, props, children);
}

function audioName(src: string | undefined): string {
  // The sanitiser keeps only absolute GitHub media URLs, but a malformed one must not break the whole comment.
  if (!src || !URL.canParse(src)) return "Audio attachment";
  return new URL(src).pathname.split("/").at(-1) || "Audio attachment";
}

function CommentAudio({ node, children }: { node: ElementNode; children: ReactNode }) {
  const audio = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [duration, setDuration] = useState(0);
  const [position, setPosition] = useState(0);
  const [failed, setFailed] = useState(false);
  const name = audioName(mediaElementSource(node));
  const seconds = Math.floor(duration);
  const time = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  return <span className="my-2 flex min-w-0 items-center gap-2 rounded-lg bg-hover px-2 py-1.5">
    <audio ref={audio} src={typeof node.attrs.src === "string" ? node.attrs.src : undefined} preload="metadata"
      onLoadedMetadata={() => setDuration(Number.isFinite(audio.current?.duration) ? audio.current?.duration ?? 0 : 0)}
      onTimeUpdate={() => setPosition(audio.current?.currentTime ?? 0)}
      onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)}
      onError={() => setFailed(true)}>{children}</audio>
    <Button type="button" variant="ghost" size="icon-compact" aria-label={`${playing ? "Pause" : "Play"} ${name}`} disabled={failed}
      onClick={() => {
        if (!audio.current) return;
        if (playing) audio.current.pause();
        else void audio.current.play().catch(() => setFailed(true));
      }}>
      {playing ? <Pause aria-hidden className="size-3" /> : <Play aria-hidden className="size-3" />}
    </Button>
    <input type="range" aria-label={`Seek ${name}`} min={0} max={duration} step="any" value={position} disabled={duration === 0 || failed}
      className="min-w-0 flex-1 accent-muted" onChange={(event) => {
        if (audio.current) audio.current.currentTime = Number(event.target.value);
        setPosition(Number(event.target.value));
      }} />
    <span className="shrink-0 font-mono text-caption text-muted">{duration > 0 ? time : "--:--"}</span>
    <span className="text-fade min-w-0 font-mono text-caption text-muted">{name}</span>
    {failed ? <span role="alert" className="text-caption text-error">Audio unavailable</span> : null}
  </span>;
}

function renderChildren(nodes: readonly CommentHtmlNode[], context: RenderContext): ReactNode[] {
  return nodes.map((node, index) => renderNode(node, index, context));
}

function plainText(nodes: readonly CommentHtmlNode[]): string {
  return nodes.map((node) => (node.kind === "text" ? node.text : plainText(node.children))).join("");
}

/**
 * A `pre` is a fenced block, so it goes through the chat's code block for syntax colours and a copy button.
 * GitHub's own highlight spans are not kept; the highlighter colours the text again.
 */
function renderCodeBlock(node: ElementNode, key: number, context: RenderContext): ReactNode {
  return <RemoteCodeBlock key={key} code={plainText(node.children).replace(/\n$/, "")} fenceLanguage={context.codeLanguage} />;
}

function renderElement(node: ElementNode, key: number, context: RenderContext): ReactNode {
  if (node.tag === "img") return renderImage(node, key, context);
  if (node.tag === "pre") return renderCodeBlock(node, key, context);
  const language = node.attrs[CODE_LANGUAGE_ATTRIBUTE];
  const childContext: RenderContext = {
    ...context,
    ...(node.tag === "a" ? { inLink: true } : {}),
    ...(typeof language === "string" ? { codeLanguage: language } : {}),
  };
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

/**
 * Renders a sanitised comment tree. A picture opens a lightbox on its own slide, and the lightbox steps
 * through every picture and video in the comment. It closes on Escape.
 */
export const CommentHtml = memo(function CommentHtml({ nodes }: { readonly nodes: readonly CommentHtmlNode[] }) {
  const [openIndex, setOpenIndex] = useState<number | null>(null);
  const { slides, indexOf } = useMemo(() => collectSlides(nodes), [nodes]);
  return (
    <>
      {renderChildren(nodes, { onZoom: setOpenIndex, slideIndex: indexOf, inLink: false, codeLanguage: "" })}
      <ImageAttachmentLightbox
        open={openIndex !== null}
        onOpenChange={(open) => {
          if (!open) setOpenIndex(null);
        }}
        items={slides}
        initialIndex={openIndex ?? 0}
      />
    </>
  );
});

CommentHtml.displayName = "CommentHtml";
