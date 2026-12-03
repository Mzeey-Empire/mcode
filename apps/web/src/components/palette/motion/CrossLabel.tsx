import { Component, createRef, type ReactNode } from "react";
import { allSettled, cancelAll, exitMs, inPlaceMotionAllowed, panelOf, play, prefersReducedMotion, readMotionTokens, trackInPlace } from "./motion";

interface CrossLabelProps {
  readonly label: string;
}

interface Before {
  readonly text: string;
  readonly labelBox: DOMRect;
  readonly buttonBox: DOMRect;
  readonly panel: HTMLElement;
}

/**
 * A button's label. When the words change (Move to Try again, and back), the old label fades out where it was, the new
 * one fades in once it has gone, and the button's width glides across both, so one label never draws over the other.
 *
 * A class, for `getSnapshotBeforeUpdate`: the old label's place and the button's old width exist only until React commits.
 */
export class CrossLabel extends Component<CrossLabelProps> {
  private readonly span = createRef<HTMLSpanElement>();

  override getSnapshotBeforeUpdate(previous: CrossLabelProps): Before | null {
    const span = this.span.current;
    const button = span?.closest("button");
    const panel = span ? panelOf(span) : null;
    if (previous.label === this.props.label || !span || !button || !inPlaceMotionAllowed(panel)) return null;
    return { text: previous.label, labelBox: span.getBoundingClientRect(), buttonBox: button.getBoundingClientRect(), panel };
  }

  override componentDidUpdate(_previous: CrossLabelProps, _state: unknown, before: Before | null): void {
    const span = this.span.current;
    const button = span?.closest("button");
    if (!before || !span || !button) return;
    const tokens = readMotionTokens();
    const reduced = prefersReducedMotion();
    const out = exitMs(tokens);
    const ghost = document.createElement("span");
    ghost.textContent = before.text;
    ghost.setAttribute("aria-hidden", "true");
    Object.assign(ghost.style, {
      position: "absolute",
      pointerEvents: "none",
      top: `${before.labelBox.top - before.buttonBox.top - button.clientTop}px`,
      left: `${before.labelBox.left - before.buttonBox.left - button.clientLeft}px`,
    });
    const hadPosition = button.style.position;
    button.style.position = "relative";
    button.appendChild(ghost);
    const animations = [
      play(ghost, [{ opacity: 1 }, { opacity: 0 }], out, tokens, { fill: "forwards" }),
      play(span, [{ opacity: 0 }, { opacity: 1 }], tokens.fast, tokens, { delay: out, fill: "backwards" }),
    ];
    const width = button.getBoundingClientRect().width;
    if (!reduced && Math.abs(width - before.buttonBox.width) > 1) {
      animations.push(play(button, [{ width: `${before.buttonBox.width}px` }, { width: `${width}px` }], out + tokens.fast, tokens));
    }
    let ended = false;
    let forget = () => {};
    const end = () => {
      if (ended) return;
      ended = true;
      forget();
      cancelAll(animations);
      ghost.remove();
      button.style.position = hadPosition;
    };
    forget = trackInPlace(before.panel, end);
    void allSettled(animations).then(end);
  }

  override render(): ReactNode {
    return <span ref={this.span} data-action-label>{this.props.label}</span>;
  }
}
