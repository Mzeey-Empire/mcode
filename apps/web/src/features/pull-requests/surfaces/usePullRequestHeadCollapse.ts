import { useLayoutEffect, useRef, type RefObject } from "react";

/** The height the detail head keeps after the view has scrolled `scrollTop` pixels: it gives way one pixel per pixel. */
export function collapsedHeadHeight(naturalHeight: number, scrollTop: number): number {
  return Math.max(0, naturalHeight - Math.max(0, scrollTop));
}

/**
 * The least height the tab's content needs for its scroll to carry the whole head away. The viewport grows
 * by the head's height as the head collapses, so the content must be taller than the viewport by twice that.
 */
export function bodyMinHeight(paneHeight: number, fixedChromeHeight: number, headHeight: number): number {
  return Math.max(0, paneHeight - fixedChromeHeight + headHeight);
}

/** What {@link usePullRequestHeadCollapse} needs from the view. */
export interface HeadCollapseOptions {
  /** The pane root. The scroll of the tab inside it drives the head. */
  rootRef: RefObject<HTMLElement | null>;
  /** The clipped wrapper around the head. Its first child holds the head at its natural height. */
  headRef: RefObject<HTMLElement | null>;
  /** The tab body inside the root, whose first scroll area drives the head. */
  bodySelector: string;
  /** Changes whenever the view or the chrome around the body changes. The head starts fully shown again, and the sizes are measured again. */
  resetKey: string;
  /** A view without a collapsing head, such as Code, which needs the whole pane. */
  disabled: boolean;
}

/**
 * Scrolls the detail head away with the tab body: the head's wrapper shrinks as the body scrolls, while
 * the identity row and the tab row stay pinned. It writes styles straight to the elements instead of through
 * React state, so scrolling never re-renders the view. It also measures the content height a short tab needs
 * to scroll that far, and exposes it as `--pr-body-min` for pull-request-detail.css.
 */
export function usePullRequestHeadCollapse({ rootRef, headRef, bodySelector, resetKey, disabled }: HeadCollapseOptions): void {
  const naturalHeight = useRef(0);

  useLayoutEffect(() => {
    const root = rootRef.current;
    const head = headRef.current;
    if (!root || !head) return;
    const inner = head.firstElementChild;
    const body = (): Element | null => root.querySelector(bodySelector);
    const viewport = (): HTMLElement | null => body()?.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]') ?? null;
    const apply = (scrollTop: number): void => {
      head.style.height = scrollTop <= 0 ? "" : `${collapsedHeadHeight(naturalHeight.current, scrollTop)}px`;
    };
    const measure = (): void => {
      if (inner instanceof HTMLElement) naturalHeight.current = inner.offsetHeight;
      const fixed = [...root.children].reduce(
        (sum, child) => (child === head || child === body() ? sum : sum + (child instanceof HTMLElement ? child.offsetHeight : 0)),
        0,
      );
      root.style.setProperty("--pr-body-min", disabled ? "0px" : `${bodyMinHeight(root.clientHeight, fixed, naturalHeight.current)}px`);
    };
    const onScroll = (event: Event): void => {
      const target = event.target;
      if (disabled || !(target instanceof HTMLElement) || target !== viewport()) return;
      apply(target.scrollTop);
    };

    apply(0);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    if (inner) observer.observe(inner);
    for (const child of root.children) observer.observe(child);
    // Scroll does not bubble, but a capture listener on the root still hears the tab's scroll area.
    root.addEventListener("scroll", onScroll, true);
    return () => {
      observer.disconnect();
      root.removeEventListener("scroll", onScroll, true);
    };
  }, [rootRef, headRef, bodySelector, resetKey, disabled]);
}
