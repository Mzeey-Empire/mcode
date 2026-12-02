import type { ReactNode, Ref } from "react";
import { CrossLabel } from "@/components/palette/motion/CrossLabel";
import { COVERED_BUTTON_FADE_CSS } from "@/components/palette/motion/use-popover-cover";
import { Button } from "@/components/ui/button";

interface MoveActionButtonProps {
  readonly label: string;
  /** The key hint after the label, such as a `ShortcutKeys`. It is hidden on a narrow palette, where keys are not in reach. */
  readonly shortcut: ReactNode;
  readonly enabled: boolean;
  readonly onClick: () => void;
  readonly buttonRef?: Ref<HTMLButtonElement>;
  /** The accessible name when the visible label is shorter than what the button does. */
  readonly ariaLabel?: string;
  /** The key that presses it from anywhere on the step, as `aria-keyshortcuts` names it. */
  readonly keyShortcuts?: string;
  /** A popover is over the button: it fades out before the popover fades in, and back once the popover has cleared. */
  readonly covered?: boolean;
}

/**
 * The footer's one action: Move, Create, Create here. While it cannot act it stays focusable and says so with
 * `aria-disabled`: a button that vanished would lose the focus, and one that lost its label would jump.
 */
export function MoveActionButton({ label, shortcut, enabled, onClick, buttonRef, ariaLabel, keyShortcuts = "Enter", covered = false }: MoveActionButtonProps) {
  return (
    <Button
      ref={buttonRef}
      type="button"
      variant="secondary"
      disabled={!enabled}
      focusableWhenDisabled
      aria-label={ariaLabel}
      aria-keyshortcuts={keyShortcuts}
      className="transition-[opacity,color,background-color,box-shadow] ease-(--ease-standard) data-disabled:opacity-50 data-disabled:hover:bg-button-secondary data-disabled:active:inset-ring-0 max-[560px]:h-10"
      // Inline, because the disabled style sets an opacity of its own. It leaves with the popover's open and returns after its close.
      style={covered ? { opacity: 0, transitionDuration: COVERED_BUTTON_FADE_CSS } : { transitionDuration: "var(--duration-fast)", transitionDelay: "calc(var(--duration-fast) * 0.6)" }}
      // Held Enter would repeat on this button as soon as Enter on a project put focus here, and press it in one go.
      onKeyDown={(event) => {
        if (event.key === "Enter" && event.repeat) event.preventDefault();
      }}
      onClick={onClick}
    >
      <CrossLabel label={label} />
      <span aria-hidden className="inline-flex max-[560px]:hidden">
        {shortcut}
      </span>
    </Button>
  );
}
