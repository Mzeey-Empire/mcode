import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronUp, Folder, FolderPlus, MessageSquare } from "lucide-react";
import { CommandGroup, CommandList } from "@/components/ui/command";
import { MoveRow } from "./MoveRow";
import { MoveMessage, MoveStepFrame } from "./MoveStepFrame";
import { FOLDER_CHECK_FAILED, busyLine } from "./move-failure-copy";
import { isConfirmShortcut, moveHints, stepInput, type MoveStepContext } from "./move-step-context";

const CREATE_ROW = "create";
const CHOOSE_ROW = "choose-location";
const OTHERS_ROW = "other-threads";

/** The path a folder browser opens at for a Location: that folder, ending in a separator so its folders list. */
function browseStart(location: string): string {
  const trimmed = location.trim();
  if (trimmed === "") return "~/";
  if (/[\\/]$/.test(trimmed)) return trimmed;
  return `${trimmed}${trimmed.includes("\\") && !trimmed.includes("/") ? "\\" : "/"}`;
}

function otherThreadsLine(count: number): string {
  return count === 1 ? "1 other thread in this folder moves too" : `${count} other threads in this folder move too`;
}

/** The one line the step has about what stops Create, in the order the user can act on it. */
function stepMessage(ctx: MoveStepContext): ReactNode {
  const { newProject, preflight } = ctx;
  const retryCheck = newProject.retryLookup ?? (preflight.read.status === "failed" ? preflight.retry : null);
  if (retryCheck) return <MoveMessage tone="error" action={{ label: "Retry", onClick: retryCheck }}>{FOLDER_CHECK_FAILED}</MoveMessage>;
  const problem = newProject.messages.name ?? newProject.messages.location;
  if (problem) return <MoveMessage tone="error">{problem}</MoveMessage>;
  if (newProject.busy) return <MoveMessage tone="quiet">{busyLine(newProject.busy)}</MoveMessage>;
  return null;
}

/** What Enter does on the row the keyboard is on. Create reads Try again only while a failure that a retry can get past stands. */
function enterLabel(ctx: MoveStepContext, showOthers: boolean): string {
  if (ctx.highlight === CREATE_ROW) return ctx.newProject.retryable ? "Try again" : "Create";
  if (ctx.highlight === OTHERS_ROW) return showOthers ? "Hide" : "Show";
  return "Choose";
}

function OtherThreads({ titles, count, shown, onToggle }: { readonly titles: readonly string[]; readonly count: number; readonly shown: boolean; readonly onToggle: () => void }) {
  const unlisted = count - titles.length;
  return (
    <CommandGroup className="sticky bottom-0 mt-1 border-t border-border bg-panel p-0 pt-1">
      <MoveRow
        id={OTHERS_ROW}
        lead={<MessageSquare aria-hidden className="size-[1.4rem]" />}
        label={otherThreadsLine(count)}
        meta={<span className="flex items-center gap-1">{shown ? "Hide" : "Show"}{shown ? <ChevronUp aria-hidden className="size-[1.4rem]" /> : <ChevronDown aria-hidden className="size-[1.4rem]" />}</span>}
        onSelect={onToggle}
      />
      {shown ? (
        <ul aria-label="Other threads in this folder" className="grid gap-0.5 pr-2 pb-1 pl-8 text-caption text-muted">
          {titles.map((title, index) => <li key={`${index}:${title}`} className="text-fade">{title}</li>)}
          {unlisted > 0 ? <li>{`and ${unlisted} more`}</li> : null}
        </ul>
      ) : null}
    </CommandGroup>
  );
}

/**
 * Keeps Enter on a row that exists. cmdk leaves a controlled highlight on a row that has gone, so a Create row that
 * vanishes would leave Enter pressing nothing; when it returns, Enter goes back to it, since the user is naming a project.
 */
function useCreateRowHighlight(ctx: MoveStepContext, canCreate: boolean): void {
  const { highlight, setHighlight } = ctx;
  const wasCreatable = useRef(canCreate);
  useEffect(() => {
    if (wasCreatable.current === canCreate) return;
    wasCreatable.current = canCreate;
    if (canCreate) setHighlight(CREATE_ROW);
    else if (highlight === CREATE_ROW) setHighlight(CHOOSE_ROW);
  }, [canCreate, highlight, setHighlight]);
}

/**
 * Making a project from the thread's folder. The input is the project's name. Create is a row only once it could
 * work, so a user with nothing remembered sees one row, Choose a location, and nothing to press before that.
 */
export function NewStep({ ctx }: { readonly ctx: MoveStepContext }) {
  const { newProject } = ctx;
  const { values, canCreate, sharers } = newProject;
  useCreateRowHighlight(ctx, canCreate);
  const [showOthers, setShowOthers] = useState(false);
  const create = () => newProject.create();
  const input = stepInput(ctx, {
    placeholder: "Project name",
    inputLabel: "Project name",
    modeLabel: "new",
    query: values.name,
    setQuery: (name) => newProject.setValues({ ...values, name }),
    mono: true,
    lead: <FolderPlus aria-hidden className="size-[1.4rem] shrink-0 text-muted" />,
    onKeyDown: (event) => {
      if (!isConfirmShortcut(event)) return;
      event.preventDefault();
      event.stopPropagation();
      if (canCreate) create();
    },
  });
  const hasLocation = values.location.trim() !== "";
  const enter = enterLabel(ctx, showOthers);
  return (
    <MoveStepFrame
      job={ctx.job}
      threadTitle={ctx.threadTitle}
      input={input}
      run={ctx.run}
      message={stepMessage(ctx)}
      hints={moveHints(ctx, { enter, confirm: canCreate && ctx.highlight !== CREATE_ROW ? "Create" : undefined })}
    >
      <CommandList className="max-h-80">
        {canCreate ? (
          <MoveRow
            id={CREATE_ROW}
            lead={<FolderPlus aria-hidden className="size-[1.4rem]" />}
            label={<>Create <span className="font-mono">{values.name}</span></>}
            meta={values.location.trim()}
            metaFade="start"
            onSelect={create}
          />
        ) : null}
        <MoveRow
          id={CHOOSE_ROW}
          lead={<Folder aria-hidden className="size-[1.4rem]" />}
          label={hasLocation ? "Choose another location" : "Choose a location"}
          chevron="always"
          onSelect={() => ctx.open({ kind: "folders" }, browseStart(values.location))}
        />
        {sharers ? <OtherThreads titles={sharers.titles} count={sharers.count} shown={showOthers} onToggle={() => setShowOthers((shown) => !shown)} /> : null}
      </CommandList>
    </MoveStepFrame>
  );
}
