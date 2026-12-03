/**
 * The steps of the move dialog. Each one names what it lists, and only the steps that act on a project carry its id,
 * so the project is never held twice.
 */
export type MoveView =
  | { readonly kind: "projects" }
  | { readonly kind: "where"; readonly projectId: string }
  | { readonly kind: "worktrees"; readonly projectId: string }
  /** The branch a new worktree starts from, or, with `baseFor`, the base an existing detached worktree is recorded against. */
  | { readonly kind: "branch"; readonly projectId: string; readonly baseFor?: string }
  | { readonly kind: "new" }
  | { readonly kind: "folders" };

interface Step {
  readonly view: MoveView;
  /** The row that was highlighted when the user left this step, so stepping back lands on it again. */
  readonly highlight: string;
}

/**
 * Where the user is: the step on screen and the steps under it. Holding the top apart from the rest makes an empty
 * stack unrepresentable. `query` is what the step's input holds: a list filter, or the path being browsed. A project
 * name belongs to the new project, so it is not here.
 */
export interface MoveDialogState {
  readonly top: Step;
  readonly below: readonly Step[];
  readonly query: string;
  /** The dialog opened on a project's step because a thread was dropped on it, so one step back is the project list. */
  readonly dropped: boolean;
  /** The row whose move failed, so its hint can say Try again. Any navigation or edit forgets it. */
  readonly attempt: string | null;
}

export type MoveDialogAction =
  | { readonly type: "push"; readonly view: MoveView; readonly query?: string }
  | { readonly type: "pop" }
  | { readonly type: "root" }
  | { readonly type: "highlight"; readonly id: string }
  | { readonly type: "query"; readonly query: string }
  | { readonly type: "attempt"; readonly row: string }
  /** A new-project move is already running, so the dialog shows it where it belongs. */
  | { readonly type: "follow-new-project"; readonly hasProjects: boolean };

/** The where step's row that moves the thread into the project's own checkout. */
export const WHERE_MOVE_ROW = "move";
/** The worktrees step's row that starts a new worktree. */
export const NEW_WORKTREE_ROW = "new-worktree";

/**
 * A step starts on its first row that moves, even while the folder check holds that row disabled. cmdk picks the
 * first enabled row only when nothing is highlighted, so without this the keyboard would start on a later row, and
 * the check ending could not move it back without changing what an Enter pressed at that moment does. A step whose
 * rows come from a list starts empty, and cmdk picks its first row.
 */
function step(view: MoveView): Step {
  const highlight = view.kind === "where" ? WHERE_MOVE_ROW : view.kind === "worktrees" ? NEW_WORKTREE_ROW : "";
  return { view, highlight };
}

/**
 * The first step. A drop names a project, so it opens on that project. With no project to choose, the folder becoming
 * one is the only move there is, so it opens on the new project.
 */
export function initialMoveDialogState(droppedOn: string | null, hasProjects: boolean): MoveDialogState {
  if (droppedOn !== null) return { top: step({ kind: "where", projectId: droppedOn }), below: [], query: "", dropped: true, attempt: null };
  return { top: step(hasProjects ? { kind: "projects" } : { kind: "new" }), below: [], query: "", dropped: false, attempt: null };
}

/** The step on screen. */
export function currentView(state: MoveDialogState): MoveView {
  return state.top.view;
}

/** Whether one step back leaves the dialog. */
export function isAtRoot(state: MoveDialogState): boolean {
  return state.below.length === 0 && !state.dropped;
}

/** The project the steps so far act on, if one was chosen. */
export function chosenProjectId(state: MoveDialogState): string | null {
  for (const { view } of [...state.below, state.top]) {
    if ("projectId" in view) return view.projectId;
  }
  return null;
}

/** Whether the user is making a project from the thread's folder, which changes what the dialog is named. */
export function isNewProjectFlow(state: MoveDialogState): boolean {
  return [...state.below, state.top].some(({ view }) => view.kind === "new");
}

/** One step back. At the root there is nothing to step back to; the caller closes instead. */
function pop(state: MoveDialogState): MoveDialogState {
  const under = state.below[state.below.length - 1];
  if (under) return { ...state, top: under, below: state.below.slice(0, -1), query: "", attempt: null };
  if (state.dropped) return { ...state, top: step({ kind: "projects" }), query: "", dropped: false, attempt: null };
  return state;
}

/** The new project step, as if the user had opened it from the list, or on its own when there is no list. */
function followNewProject(hasProjects: boolean): MoveDialogState {
  return { top: step({ kind: "new" }), below: hasProjects ? [step({ kind: "projects" })] : [], query: "", dropped: false, attempt: null };
}

function highlighted(state: MoveDialogState, id: string): MoveDialogState {
  return state.top.highlight === id ? state : { ...state, top: { ...state.top, highlight: id } };
}

export function moveDialogReducer(state: MoveDialogState, action: MoveDialogAction): MoveDialogState {
  switch (action.type) {
    case "push":
      return { ...state, below: [...state.below, state.top], top: step(action.view), query: action.query ?? "", attempt: null };
    case "pop":
      return pop(state);
    case "root":
      return { ...state, top: step({ kind: "projects" }), below: [], query: "", dropped: false, attempt: null };
    case "highlight":
      return highlighted(state, action.id);
    case "query":
      return { ...state, query: action.query, attempt: null };
    case "attempt":
      return { ...state, attempt: action.row };
    case "follow-new-project":
      return isNewProjectFlow(state) ? state : followNewProject(action.hasProjects);
  }
}
