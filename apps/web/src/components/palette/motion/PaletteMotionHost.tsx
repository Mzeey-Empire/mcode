import { Component, createRef, type ReactNode } from "react";
import { endInPlaceMotion, panelOf, setPanelMotion } from "./motion";
import { captureOutgoing, startViewChange, type ChangeDirection, type OutgoingView, type ViewChange } from "./view-change";

interface PaletteMotionHostProps {
  /** Names the view on screen. When it changes the old view clears, the panel's height glides, and the new view arrives. */
  readonly viewKey: string;
  /** How deep the view is. A view that is not as deep as the one before it is a step back. */
  readonly depth: number;
  /** The id of the project whose name glides from the list into the heading when this view replaces the list, else null. */
  readonly glideName: string | null;
  readonly children: ReactNode;
}

/**
 * Runs the transition between the palette's views. React renders the new view at once, with its state and focus as
 * they would be without any motion; this only decorates the swap: a picture of the old view fades out on top, the
 * panel's height glides, and the new view's parts fade in behind it.
 *
 * It is a class because `getSnapshotBeforeUpdate` is the one hook React calls while the old view's DOM is still on
 * screen, which is the moment the picture has to be taken.
 */
export class PaletteMotionHost extends Component<PaletteMotionHostProps> {
  private readonly root = createRef<HTMLDivElement>();
  private active: ViewChange | null = null;

  override componentDidMount(): void {
    const panel = this.panel();
    if (panel) setPanelMotion(panel, "ready");
  }

  override getSnapshotBeforeUpdate(previous: PaletteMotionHostProps): OutgoingView | null {
    const root = this.root.current;
    if (previous.viewKey === this.props.viewKey || !root) return null;
    // An interrupted change ends at its end state first, so the picture shows the view as it settled.
    this.active?.end();
    this.active = null;
    const before = this.panel();
    if (before) endInPlaceMotion(before);
    const direction: ChangeDirection = this.props.depth >= previous.depth ? 1 : -1;
    const glide = previous.depth === 0 && this.props.glideName !== null ? this.props.glideName : null;
    const outgoing = captureOutgoing(root, direction, glide);
    const panel = this.panel();
    // Blocks that mount or unmount inside this commit belong to the swap, so they leave their own motion alone.
    if (outgoing && panel) setPanelMotion(panel, "changing");
    return outgoing;
  }

  override componentDidUpdate(_previous: PaletteMotionHostProps, _state: unknown, outgoing: OutgoingView | null): void {
    const root = this.root.current;
    const panel = this.panel();
    if (panel) setPanelMotion(panel, "ready");
    if (!outgoing || !root) return;
    const change = startViewChange(outgoing, root);
    this.active = change;
    void change.finished.then(() => {
      if (this.active === change) this.active = null;
    });
  }

  override componentWillUnmount(): void {
    this.active?.end();
    this.active = null;
  }

  private panel(): HTMLElement | null {
    return this.root.current ? panelOf(this.root.current) : null;
  }

  override render(): ReactNode {
    return <div ref={this.root} data-palette-view className="flex min-h-0 flex-col">{this.props.children}</div>;
  }
}
