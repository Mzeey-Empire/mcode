import { isHiddenPlanFenceLanguage } from "@/lib/plan-fences";
import { createContext, memo, useContext, useMemo, useState, lazy, Suspense } from "react";
import Markdown, { defaultUrlTransform, type Components, type UrlTransform } from "react-markdown";
import { BLOCK_REVEAL_CLASS, blockRevealMarkdown } from "@/features/conversation/narrative/block-reveal-markdown";
import type { BlockEntrance } from "@/features/conversation/narrative/useBlockReveal";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import { Globe } from "lucide-react";
import { isMcodeWorkspacePreviewUrl, mcodeWorkspacePreviewHref, looksLikeWorkspaceRelativeFileRef } from "@mcode/contracts/models/workspace-preview-uri";
import { CodeBlock } from "./CodeBlock";
import { FileTypeIcon } from "@/components/ui/file-type-icon";
import { SiteFavicon } from "@/components/ui/favicon";
import { Tooltip, TooltipTrigger, TooltipContent } from "@/components/ui/tooltip";
import { resolveCodeBlockLanguage } from "@/lib/resolve-code-block-language";
import { isMac } from "@/lib/platform";
import {
  isModifierClick,
  isPreviewableUrl,
  openUrlInPreview,
} from "@/features/preview/navigation/open-url-in-preview";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import {
  destinationOf,
  hasInAppBrowser,
  isWebLink,
  linkKindOf,
  type LinkDestination,
  type LinkSettings,
} from "@/features/links/link-destinations";
import { useLinkContextMenu } from "@/features/links/link-context-menu";
import { pullRequestOfUrl } from "@/features/pull-requests/pull-request-url";
import { PullRequestToken } from "@/features/pull-requests/tokens/PullRequestToken";
import { openLink } from "@/features/links/open-link";
import { useSettingsStore } from "@/stores/settingsStore";
import { EntityToken, type EntityKind } from "./EntityToken";
import { MarkdownTreeCache, type MarkdownRemarkPlugins } from "./markdown-tree-cache";
import { InlineVisualMarker } from "@/features/conversation/html-visual/InlineVisualMarker";
import { visualMarkerMessageId } from "@/features/conversation/html-visual/visual-marker";

/** Pass through workspace preview URLs and visual markers; otherwise use react-markdown's default sanitizer. */
const markdownUrlTransform: UrlTransform = (value, key) => {
  const trimmed = value.trim();
  if (isPreviewableUrl(trimmed)) return trimmed;
  if (key === "src" && visualMarkerMessageId(trimmed)) return trimmed;
  return defaultUrlTransform(value);
};

/** Props for {@link MarkdownContent}. */
interface MarkdownContentProps {
  /** Raw markdown string to render. */
  content: string;
  /** Blocks still entering, as ranges of `content`; each gets the entrance animation. */
  blockEntrances?: readonly BlockEntrance[];
  /** When true, code blocks skip syntax highlighting. Defaults to false. */
  isStreaming?: boolean;
  /**
   * Controls prose styling. 'user' adapts colors for the accent-surfaced user bubble.
   * Defaults to 'assistant'.
   */
  variant?: "assistant" | "user";
  /** Optional react-markdown component overrides merged on top of defaults. */
  componentOverrides?: Partial<Components>;
  /** Thread that owns the rendered Markdown. */
  threadId?: string | null;
  /** Uses the chat coordinator for settled assistant Markdown. */
  chatHighlighting?: boolean;
}

/** GFM for assistant bubbles; user bubbles also enable single-newline line breaks. */
const ASSISTANT_REMARK_PLUGINS = [remarkGfm];
const USER_REMARK_PLUGINS = [remarkGfm, remarkBreaks];

// Holds the visible messages of recent thread views (about 180 prose messages of 1k characters)
// in at most 4 MiB of estimated heap.
const markdownTreeCache = new MarkdownTreeCache(markdownUrlTransform, { maxEntries: 256, maxBytes: 4 * 1024 * 1024 });

/** Lazy-loaded MermaidBlock - only fetched when a mermaid fence is encountered. */
const LazyMermaidBlock = lazy(() => import("./MermaidBlock"));

/** Matches a standalone HTTP(S) URL (used to detect URLs inside inline code spans). */
const HTTP_URL_RE = /^https?:\/\/\S+$/;

/** Schemes that should keep site-style link chrome rather than file chrome. */
const EXTERNAL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;

/** Common basename shape for a file reference shown in Markdown. */
const FILE_BASENAME_RE = /^[^/\\]+\.[A-Za-z0-9][A-Za-z0-9-]*$/;

/** Explicit inline-code syntax that safely identifies an app-side entity. */
function resolveInlineEntity(value: string): { kind: EntityKind; label: string } | null {
  if (/^\$[a-z][a-z0-9_-]*$/i.test(value)) {
    return { kind: "skill", label: value };
  }
  if (/^(?:plugin:|plugin\/)[a-z][a-z0-9:_-]*$/i.test(value)) {
    return { kind: "plugin", label: value };
  }
  if (/^@[a-z][a-z0-9_-]*$/i.test(value)) {
    return { kind: "agent", label: value };
  }
  if (/^\/m:[a-z][a-z0-9:_-]*$/i.test(value)) {
    return { kind: "mcode", label: value };
  }
  if (/^\/[a-z][a-z0-9:_-]*$/i.test(value)) {
    return { kind: "command", label: value };
  }
  return null;
}

const MODIFIER_LABEL = isMac ? "\u2318" : "Ctrl";

const previewHint = `${MODIFIER_LABEL}+click to open in preview`;

const DESTINATION_PHRASE: Record<LinkDestination, string> = {
  panel: "in the right panel",
  browser: "in the in-app Browser",
  system: "in the system browser",
};


/**
 * The tooltip for a link's Ctrl/Cmd+click, or null when it says nothing a person could not already see: in the
 * web app the in-app Browser and the system browser are both a new tab. A project file keeps its preview hint.
 */
function modifiedClickHint(url: string, links: LinkSettings): string | null {
  if (!isWebLink(url)) return hasInAppBrowser() ? previewHint : null;
  const destination = destinationOf(linkKindOf(url), "modifiedClick", links);
  if (destination !== "panel" && !hasInAppBrowser()) return null;
  return `${MODIFIER_LABEL}+click to open ${DESTINATION_PHRASE[destination]}`;
}

/** Active workspace path for resolving preview URLs. */
function getActiveWorkspacePath(): string | null {
  const { activeWorkspaceId, workspaces } = useWorkspaceStore.getState();
  if (!activeWorkspaceId) return null;
  return workspaces.find((w) => w.id === activeWorkspaceId)?.path ?? null;
}

/**
 * Handles a click on a previewable URL. A web link follows the Links settings. A project file keeps its own
 * rule: Ctrl/Cmd+click opens a new embedded preview tab when available, and a normal click opens the system
 * default browser.
 */
function handleLinkClick(e: React.MouseEvent | React.KeyboardEvent, url: string): void {
  e.preventDefault();

  if (isWebLink(url)) {
    openLink({ url, threadId: useWorkspaceStore.getState().activeThreadId, event: e });
    return;
  }

  const workspacePath = getActiveWorkspacePath();

  if (isModifierClick(e) && hasInAppBrowser()) {
    const threadId = useWorkspaceStore.getState().activeThreadId;
    if (threadId) {
      // No workspacePath: the preview scope resolves against the thread's own
      // workspace, which can differ from the active workspace.
      openUrlInPreview({ url, threadId });
      return;
    }
  }

  if (window.desktopBridge?.openExternalUrl) {
    if (isMcodeWorkspacePreviewUrl(url)) {
      void window.desktopBridge.openExternalUrl(url, workspacePath ?? null);
    } else {
      void window.desktopBridge.openExternalUrl(url);
    }
  } else if (!isMcodeWorkspacePreviewUrl(url)) {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

function resolveMarkdownHref(href: string | undefined, workspacePath: string | null): string | undefined {
  if (!href) return undefined;
  const raw = href.trim();
  if (workspacePath && looksLikeWorkspaceRelativeFileRef(raw)) {
    return mcodeWorkspacePreviewHref(raw);
  }
  if (isPreviewableUrl(raw)) return raw;

  try {
    const { protocol } = new URL(raw);
    if (protocol === "mailto:") {
      return raw;
    }
  } catch {
    /* invalid URL */
  }
  return undefined;
}

/** Extracts plain text from link children when it is a single string node. */
function getPlainTextChild(children: React.ReactNode): string | null {
  if (typeof children === "string") return children;
  if (Array.isArray(children) && children.length === 1 && typeof children[0] === "string") {
    return children[0];
  }
  return null;
}

function getLinkFaviconUrl(href: string | undefined): string | null {
  if (!href) return null;
  try {
    const url = new URL(href);
    if (url.protocol !== "https:") return null;
    return `${url.origin}/favicon.ico`;
  } catch {
    return null;
  }
}

function workspacePreviewPath(href: string): string | null {
  if (!isMcodeWorkspacePreviewUrl(href)) return null;
  try {
    const url = new URL(href);
    return decodeURIComponent(url.pathname.replace(/^\/+/, ""));
  } catch {
    return null;
  }
}

function looksLikeDisplayFileRef(value: string | undefined): boolean {
  if (!value) return false;
  const trimmed = value.trim().replace(/^<|>$/g, "");
  if (!trimmed) return false;
  if (isMcodeWorkspacePreviewUrl(trimmed)) return true;
  if (EXTERNAL_SCHEME_RE.test(trimmed)) return false;

  const normalized = trimmed.replace(/\\/g, "/");
  const basename = normalized.split("/").filter(Boolean).at(-1) ?? normalized;
  if (!FILE_BASENAME_RE.test(basename)) return false;
  return normalized.includes("/") || normalized.startsWith(".") || trimmed.startsWith("/");
}

function getMarkdownFileIconPath(args: {
  href: string | undefined;
  safeHref: string | undefined;
  childText: string | null;
}): string | null {
  const previewPath = args.safeHref ? workspacePreviewPath(args.safeHref) : null;
  if (previewPath) return previewPath;

  if (looksLikeDisplayFileRef(args.href)) return args.href!.trim().replace(/^<|>$/g, "");
  if (looksLikeDisplayFileRef(args.childText ?? undefined)) return args.childText!.trim();
  return null;
}

interface MarkdownLinkProps {
  href?: string;
  children?: React.ReactNode;
  workspacePath: string | null;
  tone: "assistant" | "user";
}

interface MarkdownLinkAnchorProps {
  safeHref: string | undefined;
  isPreviewable: boolean;
  faviconUrl: string | null;
  fileIconPath: string | null;
  label: React.ReactNode;
  /** What Ctrl/Cmd+click does here, or null when it says nothing the link does not already. */
  hint: string | null;
}

function handleMarkdownAnchorClick(
  event: React.MouseEvent<HTMLAnchorElement>,
  safeHref: string | undefined,
  isPreviewable: boolean,
): void {
  if (!safeHref) return;
  if (isPreviewable) {
    handleLinkClick(event, safeHref);
    return;
  }

  event.preventDefault();
  if (window.desktopBridge?.openExternalUrl) {
    void window.desktopBridge.openExternalUrl(safeHref);
    return;
  }
  window.open(safeHref, "_blank", "noopener,noreferrer");
}

function MarkdownLinkAnchor({
  safeHref,
  isPreviewable,
  faviconUrl,
  fileIconPath,
  label,
  hint,
}: MarkdownLinkAnchorProps) {
  const threadId = useWorkspaceStore((state) => state.activeThreadId);
  const { onContextMenu, menu } = useLinkContextMenu(safeHref, threadId);
  return (
    <>
    <Tooltip>
      <TooltipTrigger
        render={
          <a
            href={safeHref}
            onContextMenu={onContextMenu}
            className="inline-flex max-w-full items-center gap-1 align-baseline text-link no-underline transition-colors hover:underline"
            target="_blank"
            rel="noopener noreferrer"
            data-testid="markdown-link"
            onClick={(event) => handleMarkdownAnchorClick(event, safeHref, isPreviewable)}
          >
            {fileIconPath ? (
              <span data-testid="markdown-link-file-icon" className="inline-flex shrink-0">
                <FileTypeIcon filePath={fileIconPath} size={13} />
              </span>
            ) : (
              <SiteFavicon
                src={faviconUrl}
                fallback={<Globe size={12} aria-hidden className="shrink-0 text-muted" />}
                frameTestId="markdown-link-favicon-frame"
                imageTestId="markdown-link-favicon"
              />
            )}
            <span className="min-w-0 text-fade">{label}</span>
          </a>
        }
      />
      <TooltipContent>
        {safeHref}
        {hint && <div className="text-xs text-muted">{hint}</div>}
      </TooltipContent>
    </Tooltip>
    {menu}
    </>
  );
}

function isBarePullRequestLink(href: string | undefined, childText: string | null): href is string {
  return !!href && childText !== null && childText.trim() === href.trim() && pullRequestOfUrl(href) !== null;
}

function MarkdownLink({ href, children, workspacePath, tone }: MarkdownLinkProps) {
  if (isBarePullRequestLink(href, getPlainTextChild(children))) return <PullRequestToken url={href.trim()} tone={tone} />;
  return <TextMarkdownLink href={href} workspacePath={workspacePath}>{children}</TextMarkdownLink>;
}

function TextMarkdownLink({ href, children, workspacePath }: Omit<MarkdownLinkProps, "tone">) {
  const safeHref = resolveMarkdownHref(href, workspacePath);
  const isPreviewable = !!safeHref && isPreviewableUrl(safeHref);
  const links = useSettingsStore((state) => state.settings.links);
  const hint = safeHref && isPreviewable ? modifiedClickHint(safeHref, links) : null;
  const faviconUrl = getLinkFaviconUrl(safeHref);
  const childText = getPlainTextChild(children);
  const fileIconPath = getMarkdownFileIconPath({ href, safeHref, childText });
  return (
    <MarkdownLinkAnchor
      safeHref={safeHref}
      isPreviewable={isPreviewable}
      faviconUrl={faviconUrl}
      fileIconPath={fileIconPath}
      label={children}
      hint={hint}
    />
  );
}

/** The props a block that may be entering receives; every other class react-markdown computes stays out of the DOM, as before. */
interface RevealableProps {
  children?: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
}

/** The block's own classes, plus the entrance when `blockRevealMarkdown` marked it. */
function revealable(base: string, { className, style }: RevealableProps) {
  return className?.split(" ").includes(BLOCK_REVEAL_CLASS) ? { className: `${base} ${BLOCK_REVEAL_CLASS}`, style } : { className: base };
}

/**
 * Builds the static component overrides that depend on `variant` and workspace context.
 * Elements whose colors differ between assistant and user bubble are variant-conditional.
 */
function makeStaticComponents(variant: "assistant" | "user", workspacePath: string | null) {
  const isUser = variant === "user";

  return {
    h1: (props: RevealableProps) => <h1 {...revealable("text-xl font-bold mt-4 mb-2", props)}>{props.children}</h1>,
    h2: (props: RevealableProps) => <h2 {...revealable("text-lg font-semibold mt-3 mb-2", props)}>{props.children}</h2>,
    h3: (props: RevealableProps) => <h3 {...revealable("text-base font-semibold mt-2 mb-1", props)}>{props.children}</h3>,
    p: (props: RevealableProps) => <p {...revealable("mb-2 leading-relaxed", props)}>{props.children}</p>,
    ul: ({ children }: { children?: React.ReactNode }) => <ul className="list-disc pl-5 mb-2 space-y-1">{children}</ul>,
    ol: ({ children }: { children?: React.ReactNode }) => <ol className="list-decimal pl-5 mb-2 space-y-1">{children}</ol>,
    li: (props: RevealableProps) => (
      // A loose list wraps each item in <p class="mb-2">; dropping the last margin keeps an item the same height whether the list is tight or loose, so a revealed item does not grow when the next item turns the list loose.
      <li {...revealable("leading-relaxed [&>p:last-child]:mb-0", props)}>{props.children}</li>
    ),
    strong: ({ children }: { children?: React.ReactNode }) => <strong className="font-semibold">{children}</strong>,
    em: ({ children }: { children?: React.ReactNode }) => <em className="italic">{children}</em>,
    a: ({ href, children }: { href?: string; children?: React.ReactNode }) => (
      <MarkdownLink href={href} workspacePath={workspacePath} tone={variant}>
        {children}
      </MarkdownLink>
    ),
    blockquote: (props: RevealableProps) => (
      <blockquote {...revealable("border-l-2 border-border pl-3 my-2 text-muted italic", props)}>
        {props.children}
      </blockquote>
    ),
    pre: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
    hr: (props: RevealableProps) => <hr {...revealable("my-4 border-border", props)} />,
    table: (props: RevealableProps) => (
      <div {...revealable("overflow-x-auto my-2", props)}>
        <table className="min-w-full border border-border rounded">{props.children}</table>
      </div>
    ),
    th: ({ children }: { children?: React.ReactNode }) => (
      <th
        className={
          isUser
            ? "border border-border bg-ink/10 px-3 py-1.5 text-left text-sm font-semibold"
            : "border border-border bg-hover/50 px-3 py-1.5 text-left text-sm font-semibold"
        }
      >
        {children}
      </th>
    ),
    td: ({ children }: { children?: React.ReactNode }) => (
      <td className="border border-border px-3 py-1.5 text-sm">{children}</td>
    ),
  };
}

interface MarkdownCodeProps {
  children?: React.ReactNode;
  className?: string;
  isStreaming: boolean;
  variant: "assistant" | "user";
  workspacePath: string | null;
}

interface ChatHighlightScope {
  threadId: string | null;
  chatHighlighting: boolean;
  /** Thread whose visuals an inline image marker resolves against. */
  ownerThreadId: string | null;
}

/**
 * Carries chat highlighting and the owning thread down to code blocks and images. It lives in context, not in the `components` map,
 * because a new component function remounts every block: a streamed answer would be rebuilt
 * the moment it settles and gains a thread id and highlighting.
 */
const ChatHighlightScopeContext = createContext<ChatHighlightScope>({ threadId: null, chatHighlighting: false, ownerThreadId: null });

interface InlineMarkdownCodeProps {
  children?: React.ReactNode;
  rawContent: string;
  isUser: boolean;
  workspacePath: string | null;
}

function PreviewHint({ url, children }: { url: string; children: React.ReactElement }) {
  const links = useSettingsStore((state) => state.settings.links);
  const hint = modifiedClickHint(url, links);
  if (!hint) return children;
  return (
    <Tooltip>
      <TooltipTrigger render={children} />
      <TooltipContent side="top" className="text-xs">{hint}</TooltipContent>
    </Tooltip>
  );
}

function InlineUrlCode({ children, text, codeClass }: { children?: React.ReactNode; text: string; codeClass: string }) {
  const threadId = useWorkspaceStore((state) => state.activeThreadId);
  const { onContextMenu, menu } = useLinkContextMenu(text, threadId);
  const code = (
    <code
      role="link"
      tabIndex={0}
      onContextMenu={onContextMenu}
      className={`${codeClass} text-link underline decoration-dotted hover:opacity-80 cursor-pointer whitespace-nowrap`}
      onClick={(event) => handleLinkClick(event, text)}
      onKeyDown={(event) => { if (event.key === "Enter") handleLinkClick(event, text); }}
    >
      {children}
    </code>
  );
  return (
    <>
      <PreviewHint url={text}>{code}</PreviewHint>
      {menu}
    </>
  );
}

function InlineWorkspaceFileCode({
  text,
  previewUrl,
  isUser,
}: {
  text: string;
  previewUrl: string;
  isUser: boolean;
}) {
  const file = (
    <EntityToken
      kind="file"
      label={text}
      filePath={text}
      tone={isUser ? "user" : "assistant"}
      role="link"
      tabIndex={0}
      className="cursor-pointer hover:underline focus-visible:outline-none focus-visible:ring-focus"
      onClick={(event) => handleLinkClick(event, previewUrl)}
      onKeyDown={(event) => { if (event.key === "Enter") handleLinkClick(event, previewUrl); }}
    />
  );
  return <PreviewHint url={previewUrl}>{file}</PreviewHint>;
}

function InlineMarkdownCode({ children, rawContent, isUser, workspacePath }: InlineMarkdownCodeProps) {
  const codeClass = isUser
    ? "bg-ink/10 rounded px-1.5 py-0.5 text-sm font-mono"
    : "bg-hover rounded px-1.5 py-0.5 text-sm font-mono";
  const text = rawContent.trim();

  if (HTTP_URL_RE.test(text)) return <InlineUrlCode codeClass={codeClass} text={text}>{children}</InlineUrlCode>;

  const inlineEntity = resolveInlineEntity(text);
  if (inlineEntity) {
    return <EntityToken kind={inlineEntity.kind} label={inlineEntity.label} tone={isUser ? "user" : "assistant"} />;
  }

  if (workspacePath && looksLikeWorkspaceRelativeFileRef(text)) {
    return <InlineWorkspaceFileCode text={text} previewUrl={mcodeWorkspacePreviewHref(text)} isUser={isUser} />;
  }

  if (looksLikeWorkspaceRelativeFileRef(text)) {
    return <EntityToken kind="file" label={text} filePath={text} tone={isUser ? "user" : "assistant"} />;
  }

  return <code className={codeClass} onMouseDown={selectWholeSpanOnDoubleClick}>{children}</code>;
}

// Runs on mousedown rather than dblclick because dblclick fires after the native
// word highlight has painted, so one word would flash before the span is selected.
function selectWholeSpanOnDoubleClick(event: React.MouseEvent<HTMLElement>): void {
  if (event.detail !== 2 || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
  const selection = window.getSelection();
  if (!selection) return;
  event.preventDefault();
  selection.selectAllChildren(event.currentTarget);
}

function FencedMarkdownCode({
  children,
  className,
  isStreaming,
  isUser,
}: Omit<MarkdownCodeProps, "variant" | "workspacePath"> & { isUser: boolean }) {
  const { threadId, chatHighlighting } = useContext(ChatHighlightScopeContext);
  const langMatch = className?.match(/language-(\S+)/);
  const rawFence = langMatch ? langMatch[1] : "";

  const code = String(children).replace(/\n$/, "");
  if (rawFence === "mermaid") {
    return (
      <Suspense fallback={<pre className="bg-hover/30 rounded-lg p-4 overflow-x-auto"><code>{code}</code></pre>}>
        <LazyMermaidBlock code={code} isStreaming={isStreaming} />
      </Suspense>
    );
  }

  const { language, label } = resolveCodeBlockLanguage(rawFence, code);
  return (
    <CodeBlock
      code={code}
      language={language}
      languageLabel={label}
      isStreaming={isStreaming}
      disableHighlighting={isUser}
      threadId={threadId}
      chatHighlighting={chatHighlighting && !isUser}
    />
  );
}

function MarkdownCode({
  children,
  className,
  isStreaming,
  variant,
  workspacePath,
}: MarkdownCodeProps) {
  const rawContent = String(children);
  const isInline = !className && !rawContent.includes("\n");
  if (isInline) {
    return <InlineMarkdownCode children={children} rawContent={rawContent} isUser={variant === "user"} workspacePath={workspacePath} />;
  }
  return <FencedMarkdownCode children={children} className={className} isStreaming={isStreaming} isUser={variant === "user"} />;
}

/**
 * Builds the `code` override that depends on `isStreaming`, `variant`, and workspace path.
 * Only recreated when those props change; static overrides are reused.
 * Nothing that flips when an answer settles may be a parameter here: see `ChatHighlightScopeContext`.
 */
function makeComponents(
  isStreaming: boolean,
  variant: "assistant" | "user",
  workspacePath: string | null,
  componentOverrides?: Partial<Components>,
) {
  const codeRenderer = ({ children, className }: { children?: React.ReactNode; className?: string }) => {
    if (isHiddenPlanFenceLanguage(className?.match(/language-(\S+)/)?.[1] ?? "")) return null;
    return (
      <MarkdownCode
        children={children}
        className={className}
        isStreaming={isStreaming}
        variant={variant}
        workspacePath={workspacePath}
      />
    );
  };

  return {
    ...makeStaticComponents(variant, workspacePath),
    ...(variant === "assistant" && { img: MarkdownImage }),
    ...componentOverrides,
    code: codeRenderer,
  };
}

/** A module-level component so its identity never changes; the thread comes from context. */
function MarkdownImage({ src, alt, node: _node, ...rest }: React.ComponentProps<"img"> & { node?: unknown }) {
  const { ownerThreadId } = useContext(ChatHighlightScopeContext);
  const messageId = typeof src === "string" ? visualMarkerMessageId(src) : undefined;
  if (messageId) return <InlineVisualMarker threadId={ownerThreadId} messageId={messageId} alt={alt ?? ""} />;
  return <img src={src} alt={alt} {...rest} />;
}

function useMarkdownTree(
  content: string,
  blockEntrances: readonly BlockEntrance[] | undefined,
  remarkPlugins: MarkdownRemarkPlugins,
  components: Components,
) {
  // Only the text a block mounted with is stored: a remount (thread switch, virtual scroll)
  // repeats it, while each streamed update replaces the last and would only evict settled trees.
  const [mountedContent] = useState(content);

  if (blockEntrances?.length) {
    return Markdown({ children: content, remarkPlugins, components, urlTransform: markdownUrlTransform, rehypePlugins: [blockRevealMarkdown(blockEntrances)] });
  }
  return markdownTreeCache.render({ content, remarkPlugins, components, admit: content === mountedContent });
}

/** Renders a markdown string with GFM support. Memoized to skip re-renders when content is unchanged. */
export const MarkdownContent = memo(function MarkdownContent({
  content,
  blockEntrances,
  isStreaming = false,
  variant = "assistant",
  componentOverrides,
  threadId,
  chatHighlighting = false,
}: MarkdownContentProps) {
  const workspacePath = useWorkspaceStore((s) => {
    const id = s.activeWorkspaceId;
    if (!id) return null;
    return s.workspaces.find((w) => w.id === id)?.path ?? null;
  });
  const activeThreadId = useWorkspaceStore((s) => s.activeThreadId);
  const highlightThreadId = chatHighlighting
    ? (threadId === undefined ? activeThreadId : threadId)
    : threadId ?? null;

  // Streamed replies render without a thread id; they belong to the active thread, where their visuals live.
  const ownerThreadId = threadId ?? activeThreadId;
  const components = useMemo(
    () => makeComponents(isStreaming, variant, workspacePath, componentOverrides),
    [isStreaming, variant, workspacePath, componentOverrides],
  );
  const highlightScope = useMemo(
    () => ({ threadId: highlightThreadId, chatHighlighting, ownerThreadId }),
    [highlightThreadId, chatHighlighting, ownerThreadId],
  );

  const remarkPlugins = variant === "user" ? USER_REMARK_PLUGINS : ASSISTANT_REMARK_PLUGINS;
  const tree = useMarkdownTree(content, blockEntrances, remarkPlugins, components);
  return <ChatHighlightScopeContext.Provider value={highlightScope}>{tree}</ChatHighlightScopeContext.Provider>;
});

export default MarkdownContent;
