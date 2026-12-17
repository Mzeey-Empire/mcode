import { createVList, type PluginContext, type VList } from "vlist";
import { prefersReducedMotion } from "@/hooks/usePrefersReducedMotion";

/** A stable row identity and its provisional height. */
export type VirtualRow = {
  readonly id: string;
  readonly height: number;
};

/**
 * The DOM id of a row's wrapper. A row that groups others (a disclosure and the rows it opens) names them through
 * `aria-owns`, since rows are siblings in the list and cannot be nested. Encoded so a row key never splits the id list.
 */
export function virtualRowElementId(prefix: string, rowId: string): string {
  return `${prefix}-row-${encodeURIComponent(rowId)}`;
}

/** A React-owned host inside a vlist-owned row wrapper. */
export interface VirtualHost {
  readonly id: string;
  readonly element: HTMLDivElement;
}

/** Reading positions use row identity so prepends cannot change their meaning. */
export type ViewportPosition =
  | { readonly kind: "offset"; readonly top: number }
  | { readonly kind: "end" }
  | { readonly kind: "reading"; readonly key: string; readonly offset: number }
  | { readonly kind: "target"; readonly key: string; readonly align: "start" | "center" };

/** Scroller space covered by floating chrome at each end. */
export interface ViewportInsets {
  readonly top: number;
  readonly bottom: number;
}

/** Configuration for a measured list, independent of any feature's scroll policy. */
export interface VirtualViewportOptions {
  readonly classPrefix?: string;
  readonly ariaLabel: string;
  readonly initialPosition?: ViewportPosition;
  readonly positionOnScroll?: (anchor: ViewportPosition, atEnd: boolean) => ViewportPosition;
  /**
   * Sticky row id rendered in normal flow. Include it in the rows and portal its content into
   * {@link VirtualViewport.flowHost}.
   */
  readonly flowHostId?: string;
  /**
   * Hold a reading row's screen position even when the rows after it no longer fill the
   * scroller, by padding the end with blank space. Chat needs this so history prepended into a
   * short page does not jump. A list whose rows can vanish below the reader leaves it off, so the
   * scroller shrinks back to its rows.
   */
  readonly padBelowReadingRow?: boolean;
}

/** Options for {@link VirtualViewport.setRows}. */
export interface SetRowsOptions {
  /**
   * Slide hosts that stay visible from their old offset to their new one. Hosts entering view do
   * not animate, and reduced motion animates nothing.
   */
  readonly flip?: boolean;
  /**
   * Take this position as part of the install, so the rows land once instead of at the old position
   * first and then moving. An `offset` position scrolls to that offset and then becomes the reading
   * row it landed in.
   */
  readonly position?: ViewportPosition;
}

/** Options for {@link VirtualViewport.moveTo}. */
export interface MoveOptions {
  /**
   * Hand the position to the reading row once the move lands. Later row changes then hold the
   * visible rows still instead of chasing the target again.
   */
  readonly release?: boolean;
}

/**
 * Where the reader is, held by identity: the reading row, the content node inside it that crossed the
 * reading line, and the screen tops both had when the reader last positioned the view. A tall row
 * rewraps when the width changes, so only the node keeps the same words in view.
 */
interface PinnedAnchor {
  readonly key: string;
  readonly node: Element;
  readonly top: number;
  readonly hostTop: number;
}

/** The deepest descendant of `host` whose box crosses `line`, found by bisecting each level's children in flow order. */
function contentAtLine(host: Element, line: number): Element {
  let node = host;
  for (;;) {
    const children = node.children;
    let low = 0;
    let high = children.length - 1;
    let next: Element | undefined;
    while (low <= high) {
      const middle = (low + high) >> 1;
      const rect = children[middle].getBoundingClientRect();
      if (rect.bottom <= line) low = middle + 1;
      else if (rect.top > line) high = middle - 1;
      else { next = children[middle]; break; }
    }
    if (!next) return node;
    node = next;
  }
}

/**
 * A limit on following the end: the view stops following once the end lies past the point where the
 * row `key` starts `top` px below the top inset's edge, and holds that row there instead.
 */
export interface EndCap {
  readonly key: string;
  readonly top: number;
}

/**
 * A floor under where following the end may rest. When the end would leave the bottom edge of row `key` less than
 * `reach` px below `top` (measured from the top inset's edge) with the row's start already above `top`, only a
 * sliver of its tail shows under the floating chrome. The view rests the row's bottom edge at `top` instead, so what
 * follows the row opens right under the chrome. The end is padded with blank space to allow it.
 */
export interface EndFloor {
  readonly key: string;
  readonly top: number;
  readonly reach: number;
}

/** Measured heights kept for rows that left the list, beyond the rows it holds now. */
const DETACHED_HEIGHT_LIMIT = 1000;
const FLIP_DURATION_MS = 180;
const FLIP_EASING = "cubic-bezier(0.2, 0, 0, 1)";

/** Owns virtual rows, continuous measurement, and one explicit scroll position. */
export class VirtualViewport {
  readonly viewport: HTMLElement;
  private readonly list: VList<VirtualRow>;
  private context!: PluginContext<VirtualRow>;
  private rows: readonly VirtualRow[] = [];
  private readonly hosts = new Map<string, HTMLDivElement>();
  private publishedHosts: readonly VirtualHost[] = [];
  private readonly heights = new Map<string, number>();
  private readonly rowIndexes = new Map<string, number>();
  private readonly observer: ResizeObserver;
  private position: ViewportPosition;
  private readonly prefix: string;
  private expectedScrollTop = 0;
  private disposed = false;
  private animating = false;
  private pinnedAnchor: PinnedAnchor | undefined;
  private endCap: EndCap | undefined;
  private endFloors: readonly EndFloor[] = [];
  // The rows whose floors lifted the end on the last pass, so a rest that held keeps holding while rows below it shrink.
  private floorsHeld: ReadonlySet<string> = new Set();
  // A rest the end may not fall below, armed by holdEndRest and dropped once the rows grow past it or the view leaves the end.
  private heldRest: number | undefined;
  // Set while a cap, not the reader, is what stopped the view following the end.
  private heldAtCap = false;
  private insets: ViewportInsets = { top: 0, bottom: 0 };
  private flow: { prefix: HTMLDivElement; host: HTMLDivElement; suffix: HTMLDivElement } | undefined;
  private flowFill = 0;
  private readonly layoutListeners = new Set<() => void>();
  private layoutFramePending = false;
  // Fed by the resize observer so commits never force a layout just to learn the scroller's height.
  private viewportHeight = 0;

  constructor(
    container: HTMLElement,
    private readonly publish: (hosts: readonly VirtualHost[]) => void,
    private readonly onPosition: (position: ViewportPosition) => void,
    private readonly options: VirtualViewportOptions,
  ) {
    this.prefix = options.classPrefix ?? "virtual";
    this.position = options.initialPosition ?? { kind: "offset", top: 0 };
    this.observer = new ResizeObserver((entries) => this.measure(entries));
    // vlist reads its viewport height once, inside createVList, before the root below gets its height. A grid
    // container stretches that root to full height already, so the first rows render on the mounting commit
    // instead of after vlist's deferred resize observer.
    container.style.display = "grid";
    this.list = createVList<VirtualRow>({
      container,
      classPrefix: this.prefix,
      ariaLabel: options.ariaLabel,
      overscan: 8,
      scroll: { wheel: false },
      item: {
        height: (index) => {
          const row = this.rows[index];
          if (!row) return 80;
          const height = this.heights.get(row.id) ?? row.height;
          return row.id === this.options.flowHostId ? height + this.flowFill : height;
        },
        template: () => "",
      },
    }, [{
      name: "react-hosts",
      setup: (context) => {
        this.context = context;
        context.setScrollFns(
          () => context.dom.viewport.scrollTop,
          (top) => {
            const viewport = context.dom.viewport;
            const maximum = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
            const target = Math.min(maximum, Math.max(0, top));
            if (target !== viewport.scrollTop) viewport.scrollTop = target;
            // Native scroll events arrive after the synchronous row calculation.
            context.getState().scrollPosition = viewport.scrollTop;
            this.expectedScrollTop = viewport.scrollTop;
          },
        );
      },
      hooks: {
        onCommit: () => this.publishVisible(),
        onResize: () => this.applyPosition(true),
      },
    }]);
    this.viewport = this.context.dom.viewport;
    this.viewport.dataset.testid = `${this.prefix}-viewport`;
    this.viewport.classList.add("overflow-y-auto");
    this.list.element.style.cssText = "height:100%;position:relative;overflow:hidden";
    this.viewport.style.cssText = "height:100%;overflow:auto;overflow-anchor:none";
    this.context.dom.content.style.position = "relative";
    this.context.dom.liveRegion.style.display = "none";
    if (options.flowHostId !== undefined) this.mountFlowHost(options.flowHostId);
    this.viewportHeight = this.viewport.clientHeight;
    this.observer.observe(this.viewport);
    this.viewport.addEventListener("scroll", this.onScroll, { passive: true });
    this.viewport.addEventListener("wheel", this.onWheel, { passive: true });
    this.viewport.addEventListener("touchstart", this.interrupt, { passive: true });
    this.viewport.addEventListener("pointerdown", this.onPointerDown);
    this.viewport.addEventListener("keydown", this.onKeyDown);
  }

  private host(id: string): HTMLDivElement {
    const existing = this.hosts.get(id);
    if (existing) return existing;
    const element = document.createElement("div");
    element.setAttribute(`data-${this.prefix}-key`, id);
    element.style.display = "flow-root";
    this.hosts.set(id, element);
    this.observer.observe(element);
    return element;
  }

  // vlist removes only wrappers it tracks and skips content children without data-index, so these
  // three nodes survive recycling. vlist still renders an empty wrapper at the host's index.
  private mountFlowHost(id: string): void {
    const prefix = document.createElement("div");
    const suffix = document.createElement("div");
    const host = this.host(id);
    host.style.position = "sticky";
    host.style.bottom = "0";
    // vlist appends absolute wrappers after the host, which would otherwise paint over it.
    host.style.zIndex = "1";
    this.context.dom.content.prepend(prefix, host, suffix);
    this.flow = { prefix, host, suffix };
  }

  /** The persistent sticky host element, when `flowHostId` was configured. */
  get flowHost(): HTMLDivElement | undefined {
    return this.flow?.host;
  }

  /** The scroll content that holds every row wrapper; children placed here scroll with the rows. */
  get content(): HTMLElement {
    return this.context.dom.content;
  }

  /** Visible height of the scroller. */
  get clientHeight(): number {
    return this.viewportHeight;
  }

  private layoutFlowHost(): void {
    if (!this.flow || this.options.flowHostId === undefined) return;
    const index = this.rowIndexes.get(this.options.flowHostId);
    const { prefix, host, suffix } = this.flow;
    const display = index === undefined ? "none" : "";
    host.style.display = index === undefined ? "none" : "flow-root";
    prefix.style.display = display;
    suffix.style.display = display;
    if (index === undefined) return;
    const cache = this.context.sizeCache;
    const offset = cache.getOffset(index);
    const size = cache.getSize(index);
    prefix.style.height = `${offset}px`;
    suffix.style.height = `${Math.max(0, cache.getTotalSize() - offset - size)}px`;
  }

  /**
   * Calls `listener` after commits, scroll frames and measured resizes, at most once per frame.
   * Returns an unsubscribe function.
   */
  onLayout(listener: () => void): () => void {
    this.layoutListeners.add(listener);
    return () => this.layoutListeners.delete(listener);
  }

  private scheduleLayout(): void {
    if (this.layoutListeners.size === 0 || this.layoutFramePending) return;
    this.layoutFramePending = true;
    requestAnimationFrame(() => {
      this.layoutFramePending = false;
      if (this.disposed) return;
      for (const listener of this.layoutListeners) listener();
    });
  }

  private publishedOffsets(): Map<string, number> {
    const offsets = new Map<string, number>();
    for (const { id } of this.publishedHosts) {
      const index = this.rowIndexes.get(id);
      if (index !== undefined) offsets.set(id, this.context.sizeCache.getOffset(index));
    }
    return offsets;
  }

  // Animates the React-owned host, never the vlist wrapper, whose transform vlist owns.
  private playFlip(before: ReadonlyMap<string, number>): void {
    for (const { id, element } of this.publishedHosts) {
      const from = before.get(id);
      const index = this.rowIndexes.get(id);
      if (from === undefined || index === undefined || typeof element.animate !== "function") continue;
      const delta = from - this.context.sizeCache.getOffset(index);
      if (delta === 0) continue;
      element.animate(
        [{ transform: `translateY(${delta}px)` }, { transform: "translateY(0)" }],
        { duration: FLIP_DURATION_MS, easing: FLIP_EASING },
      );
    }
  }

  /**
   * vlist appends the wrapper of a row that enters view after the wrappers already there, so scrolling back up
   * leaves the DOM out of row order. Screen readers walk the DOM, and would read the first prompt last.
   * `wrappers` is in row order; each one is moved only when it is not already followed by its successor.
   */
  private orderWrappers(wrappers: readonly HTMLElement[]): void {
    const focused = document.activeElement;
    let moved = false;
    for (let index = wrappers.length - 2; index >= 0; index -= 1) {
      const successor = wrappers[index + 1];
      if (wrappers[index].nextElementSibling === successor) continue;
      successor.before(wrappers[index]);
      moved = true;
    }
    // Moving a node drops focus from anything inside it.
    if (moved && focused instanceof HTMLElement && focused !== document.activeElement && focused.isConnected) {
      focused.focus({ preventScroll: true });
    }
  }

  private publishVisible(): void {
    const state = this.context.getState();
    const visible: VirtualHost[] = [];
    const wrappers: HTMLElement[] = [];
    for (let slot = 0; slot < state.visibleCount; slot += 1) {
      const row = this.rows[state.visibleIndices[slot]];
      const wrapper = this.context.getRenderedElement(state.visibleIndices[slot]);
      if (!row || !wrapper) continue;
      wrappers.push(wrapper);
      // The flow host's empty wrapper too: left in flow, it stacks below the prefix and suffix that
      // already span the list, then its transform pushes it down again, doubling the scroll height.
      wrapper.style.position = "absolute";
      wrapper.style.top = "0";
      wrapper.style.left = "0";
      wrapper.style.width = "100%";
      if (row.id === this.options.flowHostId) continue;
      // Wrappers are recycled by index, so the id follows the row each pass.
      wrapper.id = virtualRowElementId(this.prefix, row.id);
      const element = this.host(row.id);
      // Reconcile keyed hosts after vlist finishes recycling its index-based wrappers.
      if (element.parentElement !== wrapper) wrapper.replaceChildren(element);
      visible.push({ id: row.id, element });
    }
    this.orderWrappers(wrappers.sort((a, b) => Number(a.dataset.index) - Number(b.dataset.index)));
    if (visible.length === this.publishedHosts.length && visible.every((host, index) =>
      host.id === this.publishedHosts[index].id && host.element === this.publishedHosts[index].element)) return;
    this.publishedHosts = visible;
    this.publish(visible);
  }

  /** Reconciles identities without replacing React content on streaming updates. */
  setRows(rows: readonly VirtualRow[], options: SetRowsOptions = {}): void {
    const before = options.flip && !prefersReducedMotion() ? this.publishedOffsets() : undefined;
    const focused = document.activeElement;
    const restoreFocus = focused instanceof HTMLElement && this.viewport.contains(focused);
    this.reconcileRows(rows);
    this.list.setItems([...this.rows]);
    if (options.position) this.land(options.position);
    else this.applyPosition(true);
    if (before) this.playFlip(before);
    if (restoreFocus && focused.isConnected && document.activeElement !== focused) {
      focused.focus({ preventScroll: true });
    }
  }

  /** An explicit move, as `moveTo` makes it, so the anchor correction a content change needs must not undo it. */
  private land(position: ViewportPosition): void {
    this.endCap = undefined;
    this.heldRest = undefined;
    this.heldAtCap = false;
    this.context.cancelScroll();
    this.animating = false;
    this.position = position;
    this.applyPosition();
    if (position.kind === "offset") {
      this.position = this.readingPosition();
      this.onPosition(this.position);
    }
    this.pinReadingAnchor();
  }

  private reconcileRows(rows: readonly VirtualRow[]): void {
    const previous = new Map(this.rows.map((row) => [row.id, row]));
    // A descriptor is reused only while its estimate still holds; a changed estimate must reach the size cache.
    this.rows = rows.map((row) => {
      const kept = previous.get(row.id);
      return kept?.height === row.height ? kept : row;
    });
    this.rowIndexes.clear();
    this.rows.forEach((row, index) => this.rowIndexes.set(row.id, index));
    // A row that leaves keeps its measured height: history windows trim and page back in, and a
    // returning row laid out at its estimate overlaps its neighbours until it is measured again.
    // The oldest detached heights go first once the limit is reached.
    let excess = this.heights.size - this.rows.length - DETACHED_HEIGHT_LIMIT;
    for (const key of this.heights.keys()) {
      if (excess <= 0) break;
      if (this.rowIndexes.has(key)) continue;
      this.heights.delete(key);
      excess -= 1;
    }
  }

  /** Releases detached hosts only after React has removed their portals. */
  releaseHosts(visible: readonly VirtualHost[]): void {
    const retained = new Set(visible.map((host) => host.id));
    for (const [id, element] of this.hosts) {
      if (retained.has(id) || element.isConnected) continue;
      this.observer.unobserve(element);
      this.hosts.delete(id);
    }
  }

  private measure(entries: readonly ResizeObserverEntry[]): void {
    let changed = false;
    for (const entry of entries) {
      if (entry.target === this.viewport ? this.updateViewportHeight() : this.updateHeight(entry)) changed = true;
    }
    if (!changed || this.disposed) return;
    // Observer callbacks run after layout and before paint, so rows are moved here, not in a later frame.
    // Deferring to rAF painted one frame with every row below a growing one still at its old offset: a
    // streaming answer drew over the status row beneath it. Moving rows only changes transforms and the
    // scroll height, never a host's own size, so this does not re-trigger the observer in the same delivery;
    // a scroller that gains or loses its scrollbar would, which is why chat reserves a stable gutter.
    this.context.rebuildSizeCache();
    this.applyPosition(true);
  }

  /**
   * Measures published hosts that have no height yet. Call it once React has filled them, before the
   * frame paints: the resize observer reports a new row a frame late, and until then the row sits at its
   * estimate, so a transcript opening at its end shows the wrong place for that frame. Rows measured
   * before are left to the observer, so a streaming commit forces no layout here.
   */
  measureNewHosts(): void {
    if (this.disposed) return;
    let changed = false;
    for (const { id, element } of this.publishedHosts) {
      if (this.heights.has(id)) continue;
      const height = element.getBoundingClientRect().height;
      if (height <= 0) continue;
      this.heights.set(id, height);
      changed = true;
    }
    if (!changed) return;
    this.context.rebuildSizeCache();
    this.applyPosition(true);
  }

  private updateViewportHeight(): boolean {
    const height = this.viewport.clientHeight;
    if (height === this.viewportHeight) return false;
    this.viewportHeight = height;
    this.heldRest = undefined;
    return true;
  }

  private updateHeight(entry: ResizeObserverEntry): boolean {
    if (!(entry.target instanceof HTMLElement)) return false;
    const key = entry.target.getAttribute(`data-${this.prefix}-key`);
    const height = entry.borderBoxSize[0]?.blockSize ?? entry.target.getBoundingClientRect().height;
    // The fill is padding the host carries, not content, so the cache keeps the natural height.
    const natural = key === this.options.flowHostId ? height - this.flowFill : height;
    if (!key || !this.rowIndexes.has(key) || natural <= 0 || this.heights.get(key) === natural) return false;
    this.heights.set(key, natural);
    return true;
  }

  // Sticky only lifts a host that would fall below the bottom edge, so a short list pads above the
  // host until the host and every row after it end on that edge. Computed from the total without
  // the current fill, the fill cannot feed back into itself.
  private fitFlowFill(): void {
    if (!this.flow || this.options.flowHostId === undefined) return;
    const natural = this.context.sizeCache.getTotalSize() - this.flowFill;
    const available = this.viewportHeight - this.insets.top - this.insets.bottom;
    const fill = this.rowIndexes.has(this.options.flowHostId) ? Math.max(0, available - natural) : 0;
    if (fill === this.flowFill) return;
    this.flowFill = fill;
    this.flow.host.style.paddingTop = `${fill}px`;
    this.context.rebuildSizeCache();
  }

  /**
   * Limits how far following the end may carry a row off the top. Rows added after the capped row then extend
   * below it, and the reader keeps what they were about to read. The cap lasts until the reader or a
   * `moveTo` takes the position, and it applies on the next layout pass, not at once.
   */
  capEnd(cap: EndCap | undefined): void {
    this.endCap = cap;
  }

  /**
   * Sets the floors under following the end, see {@link EndFloor}; none clears them. The end rests at the highest lift
   * any of them asks for. Unlike a cap they are not dropped when the reader moves: they only shape where the end rests,
   * so reaching the end again lands in the same place.
   */
  floorEnd(floors: readonly EndFloor[]): void {
    const keys = new Set(floors.map((floor) => floor.key));
    // A hold armed over floors belongs to their rows; once none of those remain it has nothing to hold. A hold armed
    // with no floor belongs to no row, so a pass that still has none leaves it.
    if (this.endFloors.length > 0 && !this.endFloors.some((floor) => keys.has(floor.key))) this.heldRest = undefined;
    this.floorsHeld = new Set([...this.floorsHeld].filter((key) => keys.has(key)));
    this.endFloors = floors;
  }

  /**
   * From now until the rows below grow past it, following the end rests no lower than it does now. The owner arms it
   * when it knows rows are about to shrink and others are on their way: a finished tile closing before a continuation's
   * answer lands, or a turn's live work collapsing into its fold before the work it outlived arrives. Judged afresh, the
   * shrink would pull the view down and the arrival would push it back up. The hold needs no floor, and a floor that
   * lifts the rest higher raises it.
   */
  holdEndRest(): void {
    if (this.position.kind !== "end" || this.heldRest !== undefined) return;
    this.heldRest = this.restingEndScrollTop();
  }

  /**
   * Where the end rests: the end of the rows, or the floor's row edge when only a sliver of that row's tail would show.
   * A rest armed by {@link holdEndRest} stays where it was while the rows shrink, and gives way only to rows that grow
   * past it. The blank space below, until they do, is what keeps the reader's text from dipping and returning.
   */
  private restingEndScrollTop(): number {
    const end = this.endScrollTop();
    // A page whose rows fit has nothing scrolled under the chrome to lift. With no floor and no hold, the end is the end.
    if (end <= 0 || (this.endFloors.length === 0 && this.heldRest === undefined)) {
      this.floorsHeld = new Set();
      this.heldRest = undefined;
      return end;
    }
    const cache = this.context.sizeCache;
    let rest = end;
    const held = new Set<string>();
    for (const floor of this.endFloors) {
      const index = this.rowIndexes.get(floor.key);
      if (index === undefined) continue;
      const start = cache.getOffset(index);
      const lifted = start + cache.getSize(index) - floor.top;
      const lift = lifted - end;
      const sliver = start - end < floor.top && lift <= floor.reach;
      if (lift <= 0 || !(sliver || this.floorsHeld.has(floor.key))) continue;
      held.add(floor.key);
      rest = Math.max(rest, lifted);
    }
    this.floorsHeld = held;
    return this.notBelowHeld(rest, end);
  }

  /**
   * The rest, raised to the armed hold. Only the rows' own end growing past the hold retires it: a pass that leaves the
   * rest where the hold was armed must not, or the shrink the hold was armed for would arrive unheld. A floor that
   * lifts the rest above the hold (one that joined after it was armed) is not growth either; the hold moves up to that
   * rest, so the tile closing under the lifted row cannot pull the view back down by its lift.
   */
  private notBelowHeld(rest: number, end: number): number {
    if (this.heldRest === undefined) return rest;
    if (end > this.heldRest) {
      this.heldRest = undefined;
      return rest;
    }
    this.heldRest = Math.max(this.heldRest, rest);
    return this.heldRest;
  }

  /** The first time the end lies past the cap, following stops and the capped row becomes the reading row. */
  private holdEndAtCap(): void {
    const cap = this.endCap;
    if (!cap || this.position.kind !== "end") return;
    const index = this.rowIndexes.get(cap.key);
    if (index === undefined) return;
    if (this.endScrollTop() <= this.context.sizeCache.getOffset(index) - cap.top) return;
    this.endCap = undefined;
    this.heldAtCap = true;
    this.position = { kind: "reading", key: cap.key, offset: -cap.top };
  }

  /**
   * Follows the end again when a cap, not the reader, stopped it, so the reply it held has had its moment and
   * what arrived below comes into view. A reader who scrolled or moved since the hold is left where they are.
   * Returns whether it followed.
   */
  followEndIfHeld(smooth = true): boolean {
    if (!this.heldAtCap) return false;
    this.moveTo({ kind: "end" }, smooth);
    return true;
  }

  private applyPosition(correctAnchor = false): void {
    if (this.disposed || !this.viewport) return;
    // The floor shapes only a view that follows the end; a reader who leaves it starts afresh on return.
    if (this.position.kind !== "end") {
      this.floorsHeld = new Set();
      this.heldRest = undefined;
    }
    this.fitFlowFill();
    this.holdEndAtCap();
    const anchor = correctAnchor ? this.readingAnchorHost() : undefined;
    const target = Math.max(0, this.targetScrollTop());
    this.context.updateContentSize(this.paddedContentSize(target));
    if (!this.animating) this.context.scrollTo(target);
    this.context.forceRender();
    // Rows sit at their new offsets only after the render, so drift is read from there.
    if (!this.animating && this.correctAnchorDrift(anchor)) this.context.forceRender();
    this.expectedScrollTop = this.viewport.scrollTop;
    this.layoutFlowHost();
    this.scheduleLayout();
    this.onPosition(this.position);
  }

  /**
   * The rows' height, or more when the target lies past the rows' end: a reading row held on a short page, or an end
   * rested on a floor, needs blank space below to scroll to.
   */
  private paddedContentSize(target: number): number {
    const reading = this.position.kind === "reading" && this.options.padBelowReadingRow === true;
    const floored = this.position.kind === "end" && target > this.endScrollTop();
    const padded = reading || floored ? target + this.viewportHeight - this.insets.top - this.insets.bottom : 0;
    return Math.max(this.context.sizeCache.getTotalSize(), padded);
  }

  /** The element that must hold still on screen, and the screen top it must keep. */
  private readingAnchorHost(): { element: Element; top: number } | undefined {
    if (this.position.kind !== "reading") return undefined;
    const host = this.hosts.get(this.position.key);
    if (!host?.isConnected) return undefined;
    // Content changes push the anchored row between measurement passes, so the
    // pin must come from the user's last scroll, not the current drifted rect.
    const pinned = this.pinnedAnchor;
    if (pinned?.key !== this.position.key) return { element: host, top: host.getBoundingClientRect().top };
    return pinned.node !== host && host.contains(pinned.node)
      ? { element: pinned.node, top: pinned.top }
      : { element: host, top: pinned.hostTop };
  }

  /**
   * Sizes resolve through provisional heights and rows rewrap at new widths; the pinned element's real
   * rect is truth. Rebases the reading offset on the corrected scroll so later passes and remembered
   * positions agree with what is on screen. Returns whether the scroll moved.
   */
  private correctAnchorDrift(anchor: { element: Element; top: number } | undefined): boolean {
    if (!anchor?.element.isConnected) return false;
    const drift = anchor.element.getBoundingClientRect().top - anchor.top;
    if (drift === 0) return false;
    this.context.scrollTo(this.viewport.scrollTop + drift);
    const index = this.position.kind === "reading" ? this.rowIndexes.get(this.position.key) : undefined;
    if (this.position.kind === "reading" && index !== undefined) {
      this.position = { ...this.position, offset: this.viewport.scrollTop - this.context.sizeCache.getOffset(index) };
    }
    return true;
  }

  private endScrollTop(): number {
    return this.insets.top + this.context.sizeCache.getTotalSize() + this.insets.bottom - this.viewportHeight;
  }

  private targetScrollTop(): number {
    const cache = this.context.sizeCache;
    const { top: insetTop, bottom: insetBottom } = this.insets;
    const height = this.viewportHeight;
    if (this.position.kind === "offset") return this.position.top;
    if (this.position.kind === "end") return this.restingEndScrollTop();
    const index = this.rowIndexes.get(this.position.key);
    if (index === undefined) return this.viewport.scrollTop;
    const offset = cache.getOffset(index);
    if (this.position.kind === "reading") return offset + this.position.offset;
    return this.position.align === "center"
      ? offset + (insetTop + cache.getSize(index) + insetBottom - height) / 2
      : offset;
  }

  private readingPosition(): ViewportPosition {
    const top = this.viewport.scrollTop;
    const index = this.context.sizeCache.indexAtOffset(top);
    const row = this.rows[index];
    return row
      ? { kind: "reading", key: row.id, offset: top - this.context.sizeCache.getOffset(index) }
      : { kind: "offset", top };
  }

  private readonly interrupt = (): void => {
    this.endCap = undefined;
    this.heldRest = undefined;
    this.heldAtCap = false;
    this.context.cancelScroll();
    this.animating = false;
    // Input cannot move rows that fit the scroller, so the reader has not left the end. Taking the
    // first row as the reading position would stop a short page from following rows added below it.
    if (this.viewport.scrollHeight <= this.viewport.clientHeight) return;
    this.position = this.readingPosition();
    this.pinReadingAnchor();
    this.onPosition(this.position);
  };

  private readonly onWheel = (event: WheelEvent): void => {
    if (event.deltaY < 0 || event.deltaY !== 0 && this.animating) this.interrupt();
  };

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (event.target instanceof HTMLElement && event.target.closest("input, textarea, select, button, [contenteditable=true]")) return;
    if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) {
      this.interrupt();
    }
  };

  private readonly onPointerDown = (event: PointerEvent): void => {
    if (event.target === this.viewport) this.interrupt();
  };

  private readonly onScroll = (): void => {
    this.scheduleLayout();
    const top = this.viewport.scrollTop;
    if (Math.abs(top - this.expectedScrollTop) < 1) return;
    this.endCap = undefined;
    this.heldRest = undefined;
    this.heldAtCap = false;
    // A taller window pulls scrollTop in, and that scroll can arrive before the resize observer
    // updates the cached height. The live height reads the clamp as still at the end.
    const atEnd = this.viewport.scrollHeight - this.viewport.clientHeight - top <= 2;
    const anchor = this.readingPosition();
    this.position = this.options.positionOnScroll?.(anchor, atEnd) ?? anchor;
    this.pinReadingAnchor();
    this.expectedScrollTop = top;
    this.onPosition(this.position);
  };

  private pinReadingAnchor(): void {
    const host = this.position.kind === "reading" ? this.hosts.get(this.position.key) : undefined;
    if (this.position.kind !== "reading" || !host?.isConnected) {
      this.pinnedAnchor = undefined;
      return;
    }
    const line = this.viewport.getBoundingClientRect().top + this.insets.top;
    const node = contentAtLine(host, line);
    this.pinnedAnchor = {
      key: this.position.key,
      node,
      top: node.getBoundingClientRect().top,
      hostTop: host.getBoundingClientRect().top,
    };
  }

  /** Captures the first visible row independently of React's commit timing. */
  getReadingAnchor(): { key: string; offset: number } | undefined {
    const position = this.readingPosition();
    return position.kind === "reading" ? { key: position.key, offset: position.offset } : undefined;
  }

  /** Restores an anchor, follows the end, or keeps a navigation target centered. */
  moveTo(position: ViewportPosition, smooth = false, options: MoveOptions = {}): void {
    this.endCap = undefined;
    this.heldRest = undefined;
    this.heldAtCap = false;
    this.context.cancelScroll();
    this.position = position;
    this.animating = smooth && !prefersReducedMotion();
    if (this.animating) {
      this.context.smoothScrollTo(() => Math.max(0, this.targetScrollTop()), 250, undefined, () => {
        this.animating = false;
        this.settle(options.release === true);
      });
    }
    this.settle(!this.animating && options.release === true);
  }

  private settle(release: boolean): void {
    this.applyPosition();
    if (release) {
      this.position = this.readingPosition();
      this.applyPosition();
    }
    this.pinReadingAnchor();
  }

  /**
   * Pads the scroller so rows pass under floating chrome mid-scroll but rest clear of it at either end.
   * Reading offsets and row edges are measured from the top inset's edge, so a reading row follows the
   * chrome when it resizes. vlist still sizes its range from the raw scrollTop, so rows behind the top
   * inset render through overscan.
   */
  setInsets(insets: ViewportInsets): void {
    const shift = insets.top - this.insets.top;
    if (shift === 0 && insets.bottom === this.insets.bottom) return;
    this.insets = insets;
    this.heldRest = undefined;
    this.viewport.style.paddingTop = `${insets.top}px`;
    this.viewport.style.paddingBottom = `${insets.bottom}px`;
    if (this.pinnedAnchor) {
      this.pinnedAnchor = { ...this.pinnedAnchor, top: this.pinnedAnchor.top + shift, hostTop: this.pinnedAnchor.hostTop + shift };
    }
    this.applyPosition();
  }

  /**
   * Height of rows below the bottom inset's edge. Blank space padded below a reading row does not
   * count, so a reader who is not following the end but can see the last row reads 0.
   */
  contentBelow(): number {
    return Math.max(0, this.endScrollTop() - this.viewport.scrollTop);
  }

  /** Whether a cap, not the reader, is what stopped the view following the end. */
  isHeldAtCap(): boolean {
    return this.heldAtCap;
  }

  /** Height of the scroller between its insets, which a row must overlap to be seen. */
  visibleHeight(): number {
    return Math.max(0, this.viewportHeight - this.insets.top - this.insets.bottom);
  }

  /** Returns a row's measured or estimated top, measured from the top inset's edge. */
  rowTop(key: string): number | undefined {
    const index = this.rowIndexes.get(key);
    return index === undefined ? undefined : this.context.sizeCache.getOffset(index) - this.viewport.scrollTop;
  }

  /** Returns a row's measured or estimated bottom, measured from the top inset's edge. */
  rowBottom(key: string): number | undefined {
    const index = this.rowIndexes.get(key);
    return index === undefined ? undefined
      : this.context.sizeCache.getOffset(index) + this.context.sizeCache.getSize(index) - this.viewport.scrollTop;
  }

  /** Disconnects observers and input handlers before releasing the list. */
  destroy(): void {
    this.disposed = true;
    this.layoutListeners.clear();
    this.observer.disconnect();
    this.viewport.removeEventListener("scroll", this.onScroll);
    this.viewport.removeEventListener("wheel", this.onWheel);
    this.viewport.removeEventListener("touchstart", this.interrupt);
    this.viewport.removeEventListener("pointerdown", this.onPointerDown);
    this.viewport.removeEventListener("keydown", this.onKeyDown);
    this.list.destroy();
    this.hosts.clear();
    this.publishedHosts = [];
  }
}
