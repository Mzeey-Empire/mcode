import { createElement, use, type ComponentProps, type ReactElement } from "react";

type MarkdownContentComponent = typeof import("./MarkdownContent").default;

let load: Promise<void> | undefined;
let Loaded: MarkdownContentComponent | undefined;

/**
 * Starts loading the markdown renderer (react-markdown, remark, link tokens) and resolves once it can render. Repeat
 * calls share one load. The app calls it at boot and holds the chat surface until it resolves, so a streamed answer
 * is formatted from its first frame instead of painting as plain text and swapping when the chunk lands.
 */
export function preloadMarkdownContent(): Promise<void> {
  load ??= import("./MarkdownContent").then((module) => {
    Loaded = module.default;
  });
  return load;
}

/**
 * The one wrapper for {@link import("./MarkdownContent").default}, shared so every surface renders markdown at once
 * after the first load. `React.lazy` would suspend once per `lazy()` call even for a loaded module, flashing each
 * surface's raw-text fallback; this renders synchronously once {@link preloadMarkdownContent} has resolved.
 */
export function LazyMarkdownContent(props: ComponentProps<MarkdownContentComponent>): ReactElement {
  if (!Loaded) use(preloadMarkdownContent());
  return createElement(Loaded!, props);
}

/** Suspends its parent boundary until the markdown renderer is loaded, then renders nothing. */
export function AwaitMarkdownContent(): null {
  if (!Loaded) use(preloadMarkdownContent());
  return null;
}
