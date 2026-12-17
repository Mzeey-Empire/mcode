import { useEffect, type RefObject } from "react";

/** A notice's primary action carries this attribute, so a click can tell whether focus was on it. */
const PRIMARY_ACTION_ATTRIBUTE = "data-turn-end-primary";

/**
 * How long after a Retry click the next Retry may take its focus. A recording's Retry replaces the thread the
 * notice lives in, so the button the reader pressed is destroyed and a new one appears a moment later.
 */
const HANDOFF_MS = 10_000;

let handoffUntil = 0;

/** Call as Retry is clicked: remembers whether focus was on the notice's primary action. */
export function noteRetryFocus(): void {
  const focused = document.activeElement?.hasAttribute(PRIMARY_ACTION_ATTRIBUTE) ?? false;
  handoffUntil = focused ? Date.now() + HANDOFF_MS : 0;
}

/**
 * Moves focus to this Retry when it mounts, if the Retry before it held focus and nothing else has taken it
 * since. A destroyed focused element leaves focus on the body, so anything else holding it means the reader moved on.
 * The thread switch also hides the outgoing transcript, and the browser moves focus off a hidden one a frame later,
 * so focus still on a removed or inert element counts as free. A placeholder passes `final: false` so the handoff survives until the real notice returns.
 */
export function useRetryFocusHandoff(button: RefObject<HTMLElement | null>, final: boolean): void {
  useEffect(() => {
    const held = document.activeElement;
    const free = !held || held === document.body || !held.isConnected || held.closest("[inert]") !== null;
    if (Date.now() >= handoffUntil || !free || !button.current) return;
    button.current.focus();
    if (final) handoffUntil = 0;
  }, [button, final]);
}
