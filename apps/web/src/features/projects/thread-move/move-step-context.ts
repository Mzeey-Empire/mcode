import { useEffect, useRef, type KeyboardEvent } from "react";
import type { PaletteHint } from "@/components/palette/PaletteFooterHints";
import type { PaletteInputProps } from "@/components/palette/PaletteShell";
import type { Workspace } from "@mcode/contracts/models/workspace";
import { isMac } from "@/lib/platform";
import type { MoveView } from "./move-dialog-state";
import type { MoveRun } from "./move-run";
import type { MovePreflightState } from "./useMovePreflight";
import type { NewProjectMove } from "./useNewProjectMove";
import type { MoveTarget, MoveTargetState } from "./useMoveTarget";

/**
 * What every step of the move dialog reads and does. The dialog builds it once per render, so a step is a list of
 * rows and the keys that belong to it, and never owns the stack, the run or the hooks behind them.
 */
export interface MoveStepContext {
  readonly job: string;
  readonly threadTitle: string;
  readonly run: MoveRun;
  /** What the step's input holds: a list filter, or the path being browsed. */
  readonly query: string;
  readonly setQuery: (query: string) => void;
  /** The row the keyboard is on, so a step can name what Enter and the right arrow do there. */
  readonly highlight: string;
  /** Puts the keyboard on a row, for a step whose own rows come and go while the user types. */
  readonly setHighlight: (id: string) => void;
  /** The row whose move failed, so its hint reads Try again. */
  readonly attempt: string | null;
  /** True when Esc leaves the dialog instead of stepping back. */
  readonly atRoot: boolean;
  /** Steps back one view, or closes at the root. */
  readonly back: () => void;
  /** Present when the user can step back, which puts the back arrow in the input row. */
  readonly canBack: boolean;
  readonly open: (view: MoveView, query?: string) => void;
  /** Moves the thread into a project. `row` is the row that asked, so a failure can offer Try again on it. */
  readonly moveInto: (project: Workspace, row: string, target: MoveTarget | null) => void;
  readonly newProject: NewProjectMove;
  readonly preflight: MovePreflightState;
  readonly target: MoveTargetState;
}

const NAVIGATE: PaletteHint = { keys: ["↑", "↓"], label: "Navigate" };

interface HintOptions {
  /** What Enter does on the highlighted row, or null when there is no row. */
  readonly enter: string | null;
  /** What the right arrow does on the highlighted row, when the row opens a step of its own. */
  readonly right?: string;
  readonly parent?: boolean;
  /** What Ctrl+Enter does, when it does anything here. */
  readonly confirm?: string;
}

/** The key hints under the list. Esc says Close at the root and Back everywhere else. */
export function moveHints(ctx: Pick<MoveStepContext, "atRoot">, { enter, right, parent = false, confirm }: HintOptions): readonly PaletteHint[] {
  return [
    NAVIGATE,
    ...(enter ? [{ keys: ["Enter"], label: enter }] : []),
    ...(right ? [{ keys: ["→"], label: right }] : []),
    ...(parent ? [{ keys: ["Alt", "↑"], label: "Parent" }] : []),
    ...(confirm ? [{ keys: [isMac ? "⌘" : "Ctrl", "Enter"], label: confirm }] : []),
    { keys: ["Esc"], label: ctx.atRoot ? "Close" : "Back" },
  ];
}

/** Whether a row may move the thread yet. Until the folder check ends, a move would hide what the user agrees to. */
export function moveReady({ preflight }: Pick<MoveStepContext, "preflight">): boolean {
  return preflight.read.status === "ready";
}

/**
 * Enter's label for a row that moves the thread: Try again while that row's failure stands on screen, and not after.
 * Null while the folder check holds the move, so no hint promises it.
 */
export function actionLabel(ctx: Pick<MoveStepContext, "attempt" | "run" | "preflight">, rowId: string, label: string): string | null {
  if (!moveReady(ctx)) return null;
  return ctx.attempt === rowId && ctx.run.kind === "failed" ? "Try again" : label;
}

/**
 * cmdk picks the highlighted row when the rows mount and skips disabled ones, so a step opened during the folder check
 * has the keyboard on a row that only opens another step. When the check ends, the keyboard goes to the step's first
 * row that moves, which is where it lands when the step opens after the check.
 */
export function useHighlightWhenReady(ctx: Pick<MoveStepContext, "preflight" | "setHighlight">, firstMoveRow: string | null): void {
  const ready = moveReady(ctx);
  const wasReady = useRef(ready);
  const { setHighlight } = ctx;
  useEffect(() => {
    if (!ready) {
      wasReady.current = false;
      return;
    }
    if (wasReady.current || firstMoveRow === null) return;
    wasReady.current = true;
    setHighlight(firstMoveRow);
  }, [ready, firstMoveRow, setHighlight]);
}

/** The input row every step shares: the back arrow, the lead, and the keys. A step adds its own placeholder and fields. */
export function stepInput(
  ctx: Pick<MoveStepContext, "canBack" | "back" | "run">,
  own: Pick<PaletteInputProps, "placeholder" | "inputLabel" | "modeLabel" | "query" | "setQuery" | "onKeyDown"> & Partial<PaletteInputProps>,
): PaletteInputProps {
  return { onBack: ctx.canBack ? ctx.back : undefined, ...own };
}

/** Backspace on an empty filter steps back, as in the command palette. At the root there is no step to go back to. */
export function backOnEmptyBackspace(ctx: Pick<MoveStepContext, "back" | "canBack" | "query">, event: KeyboardEvent<HTMLInputElement>): boolean {
  if (event.key !== "Backspace" || ctx.query !== "" || !ctx.canBack) return false;
  event.preventDefault();
  ctx.back();
  return true;
}

/** Whether the key presses the confirm shortcut: Ctrl+Enter, or Cmd+Enter on a Mac. */
export function isConfirmShortcut(event: KeyboardEvent): boolean {
  return event.key === "Enter" && (event.ctrlKey || event.metaKey);
}
