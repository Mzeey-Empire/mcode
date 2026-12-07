import type { LaunchState } from "@mcode/contracts/launch";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { LaunchCard, type LaunchCardState } from "./LaunchCard";
import type { FailureControls } from "./LaunchFailure";

interface Shown {
  readonly card: LaunchCardState;
  readonly leaving: boolean;
}

const STARTING: Shown = { card: { kind: "starting" }, leaving: false };

const noBridge = () => Promise.reject(new Error("The launch card has no desktop bridge"));
const NO_BRIDGE: FailureControls = {
  animatesResize: false,
  quit: noBridge,
  copyDetails: noBridge,
  openDataFolder: noBridge,
  retry: noBridge,
  installUpdate: noBridge,
};

const FADE_IN = ["animate-in", "fade-in", "fill-mode-backwards", "duration-(--duration-fast)", "ease-(--ease-standard)"] as const;

/** Plays a quick fade-in on each of the card's direct children, restarting one that is already playing. */
function replayFade(card: HTMLElement): void {
  for (const child of card.children) {
    child.classList.remove(...FADE_IN);
    child.getBoundingClientRect();
    child.classList.add(...FADE_IN);
  }
}

/**
 * The card's own height and whether it must be held to the window: the card is measured with the hold lifted, because
 * a held card squeezes its Details panel and hides what overflows, so its held height says nothing about what it needs.
 */
function measureCard(card: HTMLElement): number {
  card.removeAttribute("data-scrolling");
  const height = card.getBoundingClientRect().height;
  // The desktop sizes the window to this height, up to the work area; the card is held to the window, and its Details
  // scroll, only while the window is shorter than the card: until the window grows, or for good when it cannot.
  card.toggleAttribute("data-scrolling", height > window.innerHeight);
  return height;
}

function show(previous: Shown, next: LaunchState): Shown {
  return next.kind === "ready" ? { card: previous.card, leaving: true } : { card: next, leaving: false };
}

/**
 * The launch card's whole page, the page of launch.html, which the desktop opens in its own small window. It draws the
 * state the desktop pushes and reports its height so the window can fit the card. It never opens the transport:
 * the server is still starting while this window is up.
 */
export function LaunchSurface() {
  const bridge = window.desktopBridge?.launch;
  const [shown, setShown] = useState<Shown>(STARTING);
  const card = useRef<HTMLElement>(null);
  const animatesResize = bridge?.animatesResize ?? false;
  const failed = shown.card.kind === "failed";
  const lastFailed = useRef(failed);

  // Where the window glides (macOS), the card's contents fade in as it grows into the failure.
  useLayoutEffect(() => {
    const changed = lastFailed.current !== failed;
    lastFailed.current = failed;
    if (changed && animatesResize && card.current) replayFade(card.current);
  }, [failed, animatesResize]);

  useEffect(() => {
    if (!bridge) return;
    let snapshotSuperseded = false;
    let active = true;
    const unsubscribe = bridge.onState((next) => {
      snapshotSuperseded = true;
      setShown((previous) => show(previous, next));
    });
    void bridge.getState().then((next) => {
      if (active && !snapshotSuperseded) setShown((previous) => show(previous, next));
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [bridge]);

  useEffect(() => {
    const box = card.current;
    if (!bridge || !box) return;
    let lastHeight: number | undefined;
    const fit = () => {
      const height = measureCard(box);
      if (!height || height === lastHeight) return;
      // The window resizes in one step here, so the card fades its contents in to hide the jump.
      if (!bridge.animatesResize && lastHeight !== undefined) replayFade(box);
      lastHeight = height;
      bridge.reportContentSize(Math.ceil(height));
    };
    const observer = new ResizeObserver(fit);
    observer.observe(box);
    // Whether the card is held depends on the window's height too, and holding it can return it to the size the observer
    // last saw: a card that grows as the window shrinks to the last report is held back to that size, so the observer
    // stays silent and only the window's resize can report the new height.
    window.addEventListener("resize", fit);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", fit);
    };
  }, [bridge]);

  return (
    <main className="flex min-h-screen items-center justify-center bg-(--neutral-200) text-body px-4 py-8 max-[520px]:items-start max-[520px]:p-0 dark:bg-(--neutral-700)">
      <LaunchCard ref={card} state={shown.card} controls={bridge ?? NO_BRIDGE} leaving={shown.leaving} />
    </main>
  );
}
