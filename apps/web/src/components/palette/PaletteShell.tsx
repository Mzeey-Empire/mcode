import { createContext, useContext, useLayoutEffect, useRef, useState, type ComponentProps, type KeyboardEvent, type KeyboardEventHandler, type MouseEvent, type ReactNode } from "react";
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { Command as CommandPrimitive } from "cmdk";
import { ArrowLeft, SearchIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Command } from "@/components/ui/command";
import { DIALOG_FADE_CLASS, POPOVER_SURFACE_CLASS } from "@/components/ui/overlay-surface";
import { isMac } from "@/lib/platform";
import { cn } from "@/lib/utils";

/**
 * Paper's 02a list styling, applied from the palette root so every view's groups and rows match
 * without changing the shared `Command` primitives other pickers use. The extra attribute in each
 * selector outranks the primitives' own `[cmdk-group-heading]` and `aria-selected` utilities.
 */
const PALETTE_LIST_CLASS = cn(
  "[&_[cmdk-group][data-slot]]:p-0",
  "[&_[cmdk-group]_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group]_[cmdk-group-heading]]:pt-0.5 [&_[cmdk-group]_[cmdk-group-heading]]:pb-1 [&_[cmdk-group]_[cmdk-group-heading]]:font-normal",
  "[&_[cmdk-item][data-slot]]:rounded-badge [&_[cmdk-item][aria-selected=true]]:bg-hover",
);

type PaletteCommandProps = Pick<ComponentProps<typeof Command>, "value" | "onValueChange">;

/** How the input row tells the shell which field the user is in, so the shell can name the input after it. */
const PaletteFieldLabelContext = createContext<(label: string | null) => void>(() => {});

/**
 * cmdk acts on the highlighted row for an Enter that bubbles to its root, from any element inside it. Enter on a
 * button, such as Back or Create here, must only press that button, so it stops here unless it came from the input.
 */
function keepEnterOnControls(event: KeyboardEvent): void {
  if (event.key !== "Enter") return;
  if (event.target instanceof Element && event.target.closest("[cmdk-input]")) return;
  event.stopPropagation();
}

interface PaletteShellProps {
  readonly open: boolean;
  readonly onOpenChange: DialogPrimitive.Root.Props["onOpenChange"];
  /** Names the dialog for assistive technology. */
  readonly label: string;
  readonly testId?: string;
  /** A controlled highlight, for a host that restores it when the user steps back. */
  readonly commandProps?: PaletteCommandProps;
  readonly children: ReactNode;
}

/**
 * The palette's floating surface: a fading backdrop and a top-anchored panel holding a cmdk root. The command
 * palette and the move dialog both draw it, so they stay one look and the panel keeps its place while its list grows
 * and shrinks. Callers do their own filtering, so cmdk's is off; the list wraps at its ends.
 */
export function PaletteShell({ open, onOpenChange, label, testId, commandProps, children }: PaletteShellProps) {
  const [fieldLabel, setFieldLabel] = useState<string | null>(null);
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange} modal="trap-focus">
      <DialogPrimitive.Portal>
        <DialogPrimitive.Backdrop data-slot="palette-backdrop" className={cn("fixed inset-0 z-(--layer-modal) bg-page/60", DIALOG_FADE_CLASS)} />
        <DialogPrimitive.Popup
          data-testid={testId}
          aria-label={label}
          className={cn("fixed left-1/2 top-20 z-(--layer-modal) w-[60rem] max-w-[calc(100vw-3.2rem)] -translate-x-1/2 outline-none", DIALOG_FADE_CLASS)}
        >
          <Command
            // The panel clips and positions what the move dialog's transitions draw over it. Its own layer from the start keeps
            // text on one antialiasing mode before, during and after a transition.
            data-palette-panel=""
            className={cn(POPOVER_SURFACE_CLASS, "relative gap-px overflow-hidden p-1.5 will-change-transform", PALETTE_LIST_CLASS)}
            // Callers rank and filter themselves: cmdk's filter would hide matches whose text is not in an item's
            // value, such as a `>` or `~/` prefix.
            shouldFilter={false}
            // cmdk names its input by this label and ignores the input's own aria-label, so the label follows the
            // field the user is in; one fixed for every view would name a Folder path "Move to project".
            label={fieldLabel ?? label}
            loop
            {...commandProps}
          >
            <PaletteFieldLabelContext.Provider value={setFieldLabel}>
              {/* A wrapper that adds no box, so Enter pressed on a control can be told apart before cmdk reads it. */}
              <div className="contents" onKeyDown={keepEnterOnControls}>{children}</div>
            </PaletteFieldLabelContext.Provider>
          </Command>
        </DialogPrimitive.Popup>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

// Clicking a control in the input row must not blur the input, or cmdk drops its highlighted row.
function keepInputFocus(event: MouseEvent): void {
  event.preventDefault();
}

/** The button at the end of a path row, such as Add or Create here. */
export interface PaletteChip {
  readonly label: string;
  readonly ariaLabel: string;
  readonly disabled?: boolean;
  readonly onClick: () => void;
}

export interface PaletteInputProps {
  readonly placeholder: string;
  readonly query: string;
  readonly setQuery: (query: string) => void;
  readonly inputLabel: string;
  readonly modeLabel: string;
  readonly onKeyDown: KeyboardEventHandler<HTMLInputElement>;
  /** Present when the row can step back: a back arrow replaces the lead glyph and the gutter tightens. */
  readonly onBack?: () => void;
  /** Paths and names read in the code font. */
  readonly mono?: boolean;
  /** Shown in place of the search glyph while there is no back arrow. */
  readonly lead?: ReactNode;
  /** Where the user is, shown between the lead and the input. */
  readonly crumbs?: ReactNode;
  readonly chip?: PaletteChip;
  readonly readOnly?: boolean;
  readonly disabled?: boolean;
  /** Classes for the row, for a host that sizes it, such as the move palette's taller touch row. */
  readonly className?: string;
}

/** The palette's input row: lead or back arrow, optional crumbs, the input, and an optional chip, then the divider. */
export function PaletteInput({
  placeholder,
  query,
  setQuery,
  inputLabel,
  modeLabel,
  onKeyDown,
  onBack,
  mono = false,
  lead,
  crumbs,
  chip,
  readOnly,
  disabled,
  className,
}: PaletteInputProps) {
  const hasBack = onBack !== undefined;
  const inputRef = useRef<HTMLInputElement>(null);
  const nameShell = useContext(PaletteFieldLabelContext);
  useLayoutEffect(() => {
    nameShell(inputLabel);
    return () => nameShell(null);
  }, [nameShell, inputLabel]);
  // A path longer than the input scrolls to its end while the user types there, so the folder they are naming stays in view.
  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!mono || !input || document.activeElement !== input || input.selectionStart !== query.length) return;
    input.scrollLeft = input.scrollWidth;
  }, [mono, query]);
  return (
    <>
      <div
        data-slot="palette-input-wrapper"
        data-palette-mode={modeLabel}
        className={cn("flex h-[3.4rem] shrink-0 items-center", hasBack ? "gap-1 px-1" : "gap-2 px-2.5", className)}
      >
        {hasBack ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-inline-sm"
            aria-label="Back"
            className="rounded-badge"
            onMouseDown={keepInputFocus}
            onClick={onBack}
          >
            <ArrowLeft aria-hidden className="size-[1.4rem]" />
          </Button>
        ) : (
          lead ?? <SearchIcon aria-hidden className="size-[1.4rem] shrink-0 text-muted" />
        )}
        {crumbs}
        <CommandPrimitive.Input
          ref={inputRef}
          autoFocus
          data-slot="palette-input"
          placeholder={placeholder}
          value={query}
          aria-label={inputLabel}
          readOnly={readOnly}
          disabled={disabled}
          onValueChange={setQuery}
          onKeyDownCapture={onKeyDown}
          className={cn(
            "min-w-0 flex-1 bg-transparent text-body-small text-ink outline-none placeholder:text-muted disabled:cursor-not-allowed disabled:opacity-50",
            // Typed text is code; the hint that asks for it is not.
            mono && "font-mono placeholder:font-sans",
          )}
        />
        {chip ? (
          <Button
            type="button"
            variant="ghost"
            data-testid="palette-add-chip"
            disabled={chip.disabled}
            aria-label={chip.ariaLabel}
            aria-keyshortcuts={isMac ? "Meta+Enter" : "Control+Enter"}
            onMouseDown={keepInputFocus}
            onClick={chip.onClick}
            className="h-6 gap-1.5 rounded-badge border-border px-2 text-caption"
          >
            <span className="font-medium text-ink">{chip.label}</span>
            <span className="font-normal text-muted">{isMac ? "⌘ Enter" : "Ctrl Enter"}</span>
          </Button>
        ) : null}
      </div>
      <div aria-hidden data-slot="palette-divider" className="mx-0.5 mt-0.5 mb-1 h-px shrink-0 bg-border" />
    </>
  );
}
