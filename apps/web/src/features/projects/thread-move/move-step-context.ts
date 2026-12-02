import type { KeyboardEvent } from "react";
import type { PaletteInputProps } from "@/components/palette/PaletteShell";
import type { Workspace } from "@mcode/contracts/models/workspace";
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

/** Whether the thread may move yet. Until the folder check ends, a move would hide what the user agrees to. */
export function moveReady({ preflight }: Pick<MoveStepContext, "preflight">): boolean {
  return preflight.read.status === "ready";
}

/**
 * What the confirm step adds to the composer's 28px triggers: the 1px border its Button draws, on the plain-text ones too so
 * the three line up, and the 40px touch height on a narrow screen.
 */
export const MOVE_TRIGGER_CLASS = "border border-transparent max-[560px]:h-10";

/** A touch-sized input row and back arrow on a narrow screen, where the shell's own row is the desktop size. */
export const MOVE_INPUT_ROW_CLASS = "max-[560px]:h-11 max-[560px]:[&>button]:size-8";

/** The input row every step shares: the back arrow, the lead, and the keys. A step adds its own placeholder and fields. */
export function stepInput(
  ctx: Pick<MoveStepContext, "canBack" | "back" | "run">,
  own: Pick<PaletteInputProps, "placeholder" | "inputLabel" | "modeLabel" | "query" | "setQuery" | "onKeyDown"> & Partial<PaletteInputProps>,
): PaletteInputProps {
  return { onBack: ctx.canBack ? ctx.back : undefined, className: MOVE_INPUT_ROW_CLASS, ...own };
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
