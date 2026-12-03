import type { LaunchState } from "@mcode/contracts/launch";
import { useEffect, useRef, useState } from "react";
import { LaunchCard, type LaunchCardState } from "./LaunchCard";

interface Shown {
  /** What the card draws. "ready" keeps the last content so the leave fade does not flash another state. */
  readonly card: LaunchCardState;
  readonly leaving: boolean;
}

const STARTING: Shown = { card: { kind: "starting" }, leaving: false };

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

  useEffect(() => {
    if (!bridge) return;
    // A push that lands before getState resolves is newer than the answer, so the answer must not overwrite it.
    let pushed = false;
    let active = true;
    const unsubscribe = bridge.onState((next) => {
      pushed = true;
      setShown((previous) => show(previous, next));
    });
    void bridge.getState().then((next) => {
      if (active && !pushed) setShown((previous) => show(previous, next));
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [bridge]);

  useEffect(() => {
    const box = card.current;
    if (!bridge || !box) return;
    const observer = new ResizeObserver((entries) => {
      const height = entries[0]?.borderBoxSize[0]?.blockSize;
      if (height) bridge.reportContentSize(Math.ceil(height));
    });
    observer.observe(box);
    return () => observer.disconnect();
  }, [bridge]);

  return (
    // Above 520px (a browser tab, never the 480px window) the card sits centred on a desk, as in the prototype.
    <main className="flex min-h-screen items-center justify-center bg-(--neutral-200) text-body px-4 py-8 max-[520px]:items-start max-[520px]:p-0 dark:bg-(--neutral-700)">
      <LaunchCard ref={card} state={shown.card} leaving={shown.leaving} />
    </main>
  );
}
