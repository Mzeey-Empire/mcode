import type { KeyboardEvent } from "react";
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
  readonly threadTitle: string;
  readonly run: MoveRun;
  /** What the step's input holds: a list filter, or the path being browsed. */
  readonly query: string;
  readonly setQuery: (query: string) => void;
  /** The row the keyboard is on, so a step can name what Enter does there. */
  readonly highlight: string;
  /** Puts the keyboard on a row, for a step whose own rows come and go while the user types. */
  readonly setHighlight: (id: string) => void;
  /** True when Esc leaves the dialog instead of stepping back. */
  readonly atRoot: boolean;
  /** Steps back one view, or closes at the root. */
  readonly back: () => void;
  /** Present when the user can step back, which puts the back arrow in the input row. */
  readonly canBack: boolean;
  readonly open: (view: MoveView, query?: string) => void;
  /** Moves the thread into a project. A null target is a request that is not known yet, such as a base branch still loading. */
  readonly moveInto: (project: Workspace, target: MoveTarget | null) => void;
  /** Forgets a failed move, once the user changes what was attempted. */
  readonly clearFailure: () => void;
  readonly newProject: NewProjectMove;
  readonly preflight: MovePreflightState;
  readonly target: MoveTargetState;
}

const NAVIGATE: PaletteHint = { keys: ["↑", "↓"], label: "Navigate" };

interface HintOptions {
  /** What Enter does on the highlighted row, or null when there is no row. */
  readonly enter: string | null;
  readonly parent?: boolean;
  /** What Ctrl+Enter does, when it does anything here. */
  readonly confirm?: string;
}

/** The key hints under the list. Esc says Close at the root and Back everywhere else. */
export function moveHints(ctx: Pick<MoveStepContext, "atRoot">, { enter, parent = false, confirm }: HintOptions): readonly PaletteHint[] {
  return [
    NAVIGATE,
    ...(enter ? [{ keys: ["Enter"], label: enter }] : []),
    ...(parent ? [{ keys: ["Alt", "↑"], label: "Parent" }] : []),
    ...(confirm ? [{ keys: [isMac ? "⌘" : "Ctrl", "Enter"], label: confirm }] : []),
    { keys: ["Esc"], label: ctx.atRoot ? "Close" : "Back" },
  ];
}

/** Whether the thread may move yet. Until the folder check ends, a move would hide what the user agrees to. */
export function moveReady({ preflight }: Pick<MoveStepContext, "preflight">): boolean {
  return preflight.read.status === "ready";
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
