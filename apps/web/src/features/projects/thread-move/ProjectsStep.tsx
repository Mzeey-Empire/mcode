import { FolderPlus } from "lucide-react";
import { CommandGroup, CommandList } from "@/components/ui/command";
import { ProjectIcon } from "../icons/ProjectIcon";
import { useProjectWorkspaces } from "../state/workspace-selectors";
import { EmptyNote, MoveRow } from "./MoveRow";
import { MoveStepFrame } from "./MoveStepFrame";
import { backOnEmptyBackspace, stepInput, type MoveStepContext } from "./move-step-context";

const NEW_PROJECT_ROW = "new-project";

/** The first step: the projects to move into, and the one way out of the list, making a project from the thread's folder. */
export function ProjectsStep({ ctx }: { readonly ctx: MoveStepContext }) {
  const projects = useProjectWorkspaces();
  const needle = ctx.query.trim().toLowerCase();
  const shown = needle === "" ? projects : projects.filter((project) => project.name.toLowerCase().includes(needle));
  const input = stepInput(ctx, {
    placeholder: "Search projects",
    inputLabel: "Search projects",
    modeLabel: "projects",
    query: ctx.query,
    setQuery: ctx.setQuery,
    onKeyDown: (event) => { backOnEmptyBackspace(ctx, event); },
  });
  return (
    <MoveStepFrame threadTitle={ctx.threadTitle} input={input} run={ctx.run} message={null}>
      <CommandList className="max-h-80 max-[560px]:max-h-[min(39.6rem,calc(100vh-30rem))]">
        {shown.length === 0 && projects.length > 0 ? <EmptyNote>No project matches <span className="font-mono text-code-small font-medium">{ctx.query.trim()}</span></EmptyNote> : null}
        {shown.map((project) => (
          <MoveRow
            key={project.id}
            id={`project:${project.id}`}
            lead={<ProjectIcon workspaceId={project.id} name={project.name} size={16} />}
            label={project.name}
            glideName={project.id}
            onSelect={() => ctx.open({ kind: "confirm", projectId: project.id })}
          />
        ))}
        {/* Pinned, so the way to make a project stays in reach however long the list is. */}
        <CommandGroup className="sticky bottom-0 mt-1 border-t border-border bg-panel p-0 [&_[cmdk-group-items]]:pt-1">
          <MoveRow
            id={NEW_PROJECT_ROW}
            lead={<FolderPlus aria-hidden className="size-[1.4rem]" />}
            label="New project"
            pinned
            chevron
            onSelect={() => ctx.open({ kind: "new" })}
          />
        </CommandGroup>
      </CommandList>
    </MoveStepFrame>
  );
}
