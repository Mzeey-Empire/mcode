import type { LucideIcon } from "lucide-react";
import { Spinner, type SpinnerSize } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";

/**
 * What a status mark shows. `attention` is a thread waiting on the user;
 * `running` is a neutral spinner; `info` is a notice with no outcome; the rest are settled outcomes.
 */
export type StatusMarkState = "running" | "attention" | "success" | "error" | "info";

const DOT_CLASS: Record<Exclude<StatusMarkState, "running">, string> = {
  attention: "border-[1.5px] border-primary",
  success: "bg-success",
  error: "bg-error",
  info: "bg-info",
};

/** The text colour role of each state, shared by an icon mark and any label set beside it. */
export const STATUS_MARK_TEXT_CLASS: Record<StatusMarkState, string> = {
  running: "text-muted",
  attention: "text-primary",
  success: "text-success",
  error: "text-error",
  info: "text-info",
};

/**
 * The text colour of a status label set beside its mark. Light mode darkens attention, success and
 * error so a small label keeps 4.5:1 on hover and selected row fills; the mark keeps its role colour.
 */
export const STATUS_LABEL_TEXT_CLASS: Record<StatusMarkState, string> = {
  ...STATUS_MARK_TEXT_CLASS,
  attention: "text-status-label-attention",
  success: "text-status-label-success",
  error: "text-status-label-error",
};

/** Props for {@link StatusMark}. */
export interface StatusMarkProps {
  state: StatusMarkState;
  /** Accessible name, for example "Running" or "Failed". The mark itself has no visible text. */
  label: string;
  /** Draws this 14px glyph in the state's colour instead of the dot. A running mark keeps its spinner. */
  icon?: LucideIcon;
  /**
   * `large` grows the spinner to 14px, the glyph to 16px and the slot to 18px, for a mark beside
   * 14px text. The dot keeps its 8px. Defaults to `default`.
   */
  size?: "default" | "large";
  /** Pixel size of the glyph, overriding the size's own; 12 inside a 16px avatar badge. */
  iconSize?: number;
  className?: string;
}

// Each size lists its slot class whole so Tailwind can see it.
const MARK_SIZE = {
  default: { slot: "size-4", spinner: 12, glyph: 14 },
  large: { slot: "size-4.5", spinner: 14, glyph: 16 },
} as const;

/**
 * The Paper status mark: an 8px dot or ring, or a neutral spinner, in a 16px slot.
 * `data-status-mark` exposes the state so a row can style itself, for example
 * a sidebar row reacting to its thread's status.
 */
export function StatusMark({ state, label, icon: Icon, size = "default", iconSize, className }: StatusMarkProps) {
  const { slot, spinner, glyph } = MARK_SIZE[size];
  return (
    <span
      role="img"
      aria-label={label}
      data-status-mark={state}
      className={cn("inline-flex shrink-0 items-center justify-center", slot, className)}
    >
      {markGlyph(state, Icon, spinner, iconSize ?? glyph)}
    </span>
  );
}

function markGlyph(state: StatusMarkState, Icon: LucideIcon | undefined, spinnerPx: SpinnerSize, glyphPx: number) {
  if (state === "running") return <Spinner size={spinnerPx} className="text-ink" />;
  if (Icon) return <Icon size={glyphPx} aria-hidden className={STATUS_MARK_TEXT_CLASS[state]} />;
  return <span aria-hidden className={cn("size-2 rounded-full", DOT_CLASS[state])} />;
}
