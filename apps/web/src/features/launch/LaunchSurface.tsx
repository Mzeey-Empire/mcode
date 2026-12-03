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
const NO_BRIDGE: FailureControls = { animatesResize: false, quit: noBridge, copyDetails: noBridge, openDataFolder: noBridge };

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
 * What the card hides while it is held to the window's height: the height it would have with nothing scrolled, minus
 * the height it has. That is what overflows the card itself, such as the button row of a failure card with nothing to
 * scroll, plus what its scrolling regions hide. A collapsed panel squeezes its region to nothing, but what it holds is
 * not part of the card.
 */
function scrolledAwayHeight(card: HTMLElement): number {
  let hidden = Math.max(0, card.scrollHeight - card.clientHeight);
  for (const region of card.querySelectorAll<HTMLElement>("[data-launch-scroll]")) {
    if (!region.closest("[inert]")) hidden += Math.max(0, region.scrollHeight - region.clientHeight);
  }
  return hidden;
}

/** Watches what a scrolling region holds: the region keeps its height while its content grows, so it cannot report that. */
function observeScrollContent(observer: ResizeObserver, card: HTMLElement): void {
  for (const region of card.querySelectorAll("[data-launch-scroll]")) {
    for (const content of region.children) observer.observe(content);
  }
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
    const observer = new ResizeObserver(() => {
      const shownHeight = box.getBoundingClientRect().height;
      if (!shownHeight) return;
      // The desktop sizes the window to the card's whole height, up to the work area; only a card taller than its
      // window scrolls its Details, so the window grows first and nothing scrolls until it cannot.
      const height = shownHeight + scrolledAwayHeight(box);
      box.toggleAttribute("data-scrolling", height > window.innerHeight);
      observeScrollContent(observer, box);
      // The window resizes in one step here, so the card fades its contents in to hide the jump.
      if (!bridge.animatesResize && lastHeight !== undefined && height !== lastHeight) replayFade(box);
      lastHeight = height;
      bridge.reportContentSize(Math.ceil(height));
    });
    observer.observe(box);
    return () => observer.disconnect();
  }, [bridge]);

  return (
    <main className="flex min-h-screen items-center justify-center bg-(--neutral-200) text-body px-4 py-8 max-[520px]:items-start max-[520px]:p-0 dark:bg-(--neutral-700)">
      <LaunchCard ref={card} state={shown.card} controls={bridge ?? NO_BRIDGE} leaving={shown.leaving} />
    </main>
  );
}
