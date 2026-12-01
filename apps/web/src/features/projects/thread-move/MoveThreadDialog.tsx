import { useEffect, useReducer } from "react";
import type { Workspace } from "@mcode/contracts/models/workspace";
import { PaletteShell } from "@/components/palette/PaletteShell";
import { useProjectWorkspaces } from "../state/workspace-selectors";
import { isNoProjectWorkspace } from "../state/project-workspaces";
import { useWorkspaceStore } from "../state/workspaceStore";
import { BranchStep } from "./BranchStep";
import { FoldersStep } from "./FoldersStep";
import { MoveThreadCommand } from "./MoveThreadCommand";
import { NewStep } from "./NewStep";
import { ProjectsStep } from "./ProjectsStep";
import { WhereStep } from "./WhereStep";
import { WorktreesStep } from "./WorktreesStep";
import { currentView, chosenProjectId, initialMoveDialogState, isAtRoot, isNewProjectFlow, moveDialogReducer, type MoveDialogAction, type MoveView } from "./move-dialog-state";
import { isLocked, moveRunOf } from "./move-run";
import type { MoveStepContext } from "./move-step-context";
import { closeMoveThreadDialog, useMoveThreadStore } from "./move-thread-store";
import { followsMove } from "./new-project-run";
import { useExistingMove } from "./useExistingMove";
import { useMovePreflight } from "./useMovePreflight";
import { useMoveTarget, type MoveTarget } from "./useMoveTarget";
import { useNewProjectMove } from "./useNewProjectMove";

/**
 * The global move dialog. It mounts once and opens for the thread {@link openMoveThreadDialog} names. It also
 * mounts the palette entry, so the entry lives and dies with the dialog it opens.
 */
export function MoveThreadDialogHost() {
  const threadId = useMoveThreadStore((state) => state.threadId);
  const projectId = useMoveThreadStore((state) => state.projectId);
  return (
    <>
      <MoveThreadCommand />
      {threadId === null ? null : <MoveThreadDialog key={threadId} threadId={threadId} droppedOn={projectId} />}
    </>
  );
}

function MoveThreadDialog({ threadId, droppedOn }: { readonly threadId: string; readonly droppedOn: string | null }) {
  const thread = useWorkspaceStore((state) => state.threads.find((candidate) => candidate.id === threadId));
  const threadInNoProject = useWorkspaceStore((state) => isNoProjectWorkspace(state.workspaces.find((candidate) => candidate.id === thread?.workspace_id)));
  const preflight = useMovePreflight(threadId);
  const newProject = useNewProjectMove(threadId, preflight.read);
  const existing = useExistingMove(threadId);
  const projects = useProjectWorkspaces();
  const [state, dispatch] = useReducer(moveDialogReducer, undefined, () =>
    initialMoveDialogState(projects.some((project) => project.id === droppedOn) ? droppedOn : null, projects.length > 0),
  );
  const projectId = chosenProjectId(state);
  const project = projects.find((candidate) => candidate.id === projectId);
  const target = useMoveTarget(project);

  // The thread left No project, here or on another client, or was deleted: there is nothing left to move. A
  // new-project move turns the thread's workspace into a project before its last frame arrives, so leaving No
  // project only means the move is over once nothing is following it.
  const stale = !thread || (!threadInNoProject && !followsMove(newProject.run));
  // The chosen project left Mcode while its steps were open, so the list is the only place left to be.
  const projectGone = projectId !== null && project === undefined;
  useEffect(() => {
    if (stale) closeMoveThreadDialog();
  }, [stale]);
  useEffect(() => {
    if (projectGone) dispatch({ type: "root" });
  }, [projectGone]);
  // The lookup can find a move that was already running when the dialog opened, after the user is on another step.
  const followingNewProject = followsMove(newProject.run);
  const hasProjects = projects.length > 0;
  useEffect(() => {
    if (followingNewProject) dispatch({ type: "follow-new-project", hasProjects });
  }, [followingNewProject, hasProjects]);
  if (!thread || stale) return null;

  const run = moveRunOf(existing, { run: newProject.run, onItsSteps: isNewProjectFlow(state), location: newProject.values.location, threadCount: newProject.threadCount });
  const locked = isLocked(run);
  const running = run.kind === "moving" || run.kind === "copying";
  const atRoot = isAtRoot(state);

  // A failure belongs to what was attempted, so moving anywhere else lets go of it.
  const navigate = (action: MoveDialogAction) => {
    if (locked) return;
    existing.clearFailure();
    newProject.reset();
    dispatch(action);
  };
  const back = () => {
    if (locked) return;
    if (atRoot) closeMoveThreadDialog();
    else navigate({ type: "pop" });
  };
  const moveInto = (destination: Workspace, row: string, request: MoveTarget | null) => {
    // Without the folder check the move would hide what the user is agreeing to: the old folder is deleted later.
    if (locked || request === null || preflight.read.status !== "ready") return;
    dispatch({ type: "attempt", row });
    void existing.move(destination.id, request).then((failure) => {
      // A destination that cannot be tried again is not worth staying on; the failure line stays on the list.
      if (failure && !failure.retryable) dispatch({ type: "root" });
    });
  };

  const view: MoveView = projectGone ? { kind: "projects" } : currentView(state);
  const ctx: MoveStepContext = {
    job: isNewProjectFlow(state) ? "Move to a new project" : "Move to a project",
    threadTitle: thread.title,
    run,
    query: state.query,
    setQuery: (query) => {
      existing.clearFailure();
      dispatch({ type: "query", query });
    },
    highlight: state.top.highlight,
    setHighlight: (id) => dispatch({ type: "highlight", id }),
    attempt: state.attempt,
    atRoot,
    back,
    canBack: !atRoot && !locked,
    open: (next, query) => navigate({ type: "push", view: next, query }),
    moveInto,
    newProject,
    preflight,
    target,
  };

  return (
    <PaletteShell
      open
      label="Move to project"
      testId="move-thread-dialog"
      onOpenChange={(open, details) => {
        // Closing mid-move would leave a request running with nothing on screen to say how it ended.
        if (open || running) return;
        if (details.reason === "escape-key" && !locked) back();
        else closeMoveThreadDialog();
      }}
      commandProps={{ value: state.top.highlight, onValueChange: (id) => dispatch({ type: "highlight", id }) }}
    >
      <MoveStep view={view} project={project} ctx={ctx} />
    </PaletteShell>
  );
}

function MoveStep({ view, project, ctx }: { readonly view: MoveView; readonly project: Workspace | undefined; readonly ctx: MoveStepContext }) {
  switch (view.kind) {
    case "projects":
      return <ProjectsStep ctx={ctx} />;
    case "new":
      return <NewStep ctx={ctx} />;
    case "folders":
      return <FoldersStep ctx={ctx} />;
    case "where":
      return project ? <WhereStep ctx={ctx} project={project} /> : null;
    case "worktrees":
      return project ? <WorktreesStep ctx={ctx} project={project} /> : null;
    case "branch":
      return project ? <BranchStep ctx={ctx} project={project} baseFor={view.baseFor} /> : null;
  }
}
