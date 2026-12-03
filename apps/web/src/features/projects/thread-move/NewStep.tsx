import { Fragment, useId, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { FieldError } from "@/components/ui/field-error";
import { Input } from "@/components/ui/input";
import { ShortcutKeys } from "@/components/ui/shortcut-keys";
import { cn } from "@/lib/utils";
import { MoveActionButton } from "./MoveActionButton";
import { FieldSentence, MoveFooter, MoveMessage, MoveStepFrame } from "./MoveStepFrame";
import { FOLDER_CHECK_FAILED, busyLine } from "./move-failure-copy";
import { browseStart } from "./browse-start";
import { isConfirmShortcut, type MoveStepContext } from "./move-step-context";
import type { FieldText } from "./new-project-fields";
import type { FolderSharers } from "./useNewProjectMove";

/** The one line the step has about what stops Create apart from its fields: a folder check to retry, or a thread that must stop first. */
function stepMessage(ctx: MoveStepContext): ReactNode {
  const { newProject, preflight } = ctx;
  const retryCheck = newProject.retryLookup ?? (preflight.read.status === "failed" ? preflight.retry : null);
  if (retryCheck) return <MoveMessage tone="error" action={{ label: "Retry", onClick: retryCheck }}>{FOLDER_CHECK_FAILED}</MoveMessage>;
  if (newProject.busy) return <MoveMessage tone="quiet">{busyLine(newProject.busy)}</MoveMessage>;
  return null;
}

/** The threads that move with this one, named, because the folder they share becomes the project. */
function alsoMovesLine({ count, titles }: FolderSharers): string {
  const noun = count === 1 ? "thread" : "threads";
  if (titles.length === 0) return `Also moves ${count} ${noun}.`;
  const unlisted = count - titles.length;
  return `Also moves ${count} ${noun}: ${titles.join(", ")}${unlisted > 0 ? `, and ${unlisted} more` : ""}`;
}

function FieldLabel({ htmlFor, children }: { readonly htmlFor?: string; readonly children: string }) {
  return <label htmlFor={htmlFor} className="mb-1.5 block text-label text-ink">{children}</label>;
}

/** A path that prefers to wrap after a separator, so a folder name stays whole unless it alone is wider than the line. */
function PathWithBreaks({ path }: { readonly path: string }) {
  const parts = path.split(/(?<=[\\/])/);
  return parts.map((part, index) => (
    <Fragment key={index}>
      {part}
      {index < parts.length - 1 ? <wbr /> : null}
    </Fragment>
  ));
}

function LocationBox({ location, invalid, onPick }: { readonly location: string; readonly invalid: boolean; readonly onPick: () => void }) {
  const chosen = location.trim();
  return (
    // The path wraps instead of fading, because the last folder is what the user checks, and Change keeps the top right.
    <div
      className={cn("flex min-h-10 items-start justify-between gap-3 rounded-control border bg-panel py-1.25 pr-1.25 pl-3 max-[560px]:min-h-11 max-[560px]:py-0.75", invalid ? "border-error" : "border-control-border")}
    >
      <span className="flex min-h-7 min-w-0 flex-1 items-center max-[560px]:min-h-9">
        {chosen === "" ? <span className="text-body-small text-muted">None yet</span> : <span className="min-w-0 wrap-anywhere font-mono text-code-small text-ink"><PathWithBreaks path={chosen} /></span>}
      </span>
      <Button type="button" variant="secondary" className="h-7 shrink-0 rounded-badge px-2 max-[560px]:h-9" onClick={onPick}>{chosen === "" ? "Choose location" : "Change"}</Button>
    </div>
  );
}

function FieldProblemLine({ id, text }: { readonly id: string; readonly text: FieldText | null }) {
  if (!text) return null;
  return (
    <FieldError id={id} role="alert" className="mt-1.5 ml-0 items-center leading-4">
      <span className="min-w-0 flex-1"><FieldSentence text={text} /></span>
    </FieldError>
  );
}

/**
 * Making a project from the thread's folder: a Name, a Location chosen in Folders, and Create. Create is in place from
 * the start and stays disabled until it could work, so a user with nothing remembered sees what is missing and the
 * footer does not jump when a field error comes and goes.
 */
export function NewStep({ ctx }: { readonly ctx: MoveStepContext }) {
  const { newProject } = ctx;
  const { values, canCreate, sharers, messages } = newProject;
  const nameId = useId();
  const nameErrorId = `${nameId}-error`;
  const locationErrorId = `${nameId}-location-error`;
  const create = () => {
    if (canCreate) newProject.create();
  };
  const trail = ctx.canBack ? { label: "Projects", onBack: ctx.back, current: "New project" } : { current: "New project" };
  return (
    // Ctrl or Cmd+Enter creates from any control, as it moves a thread from any control on the confirm step.
    <div
      className="contents"
      onKeyDown={(event) => {
        if (!isConfirmShortcut(event)) return;
        event.preventDefault();
        create();
      }}
    >
      <MoveStepFrame
        threadTitle={ctx.threadTitle}
        trail={trail}
        run={ctx.run}
        message={stepMessage(ctx)}
        noticeBelow
        footer={
          <MoveFooter divided>
            <MoveActionButton
              label={newProject.retryable ? "Try again" : "Create"}
              shortcut={<ShortcutKeys keys={["Enter"]} />}
              enabled={canCreate}
              onClick={create}
            />
          </MoveFooter>
        }
      >
        <div className="px-2.5 pt-2 pb-1.5">
          <FieldLabel htmlFor={nameId}>Name</FieldLabel>
          <Input
            id={nameId}
            className="max-[560px]:h-11"
            autoFocus
            autoComplete="off"
            spellCheck={false}
            value={values.name}
            aria-invalid={messages.name ? true : undefined}
            aria-describedby={messages.name ? nameErrorId : undefined}
            onChange={(event) => newProject.setValues({ ...values, name: event.target.value })}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || isConfirmShortcut(event)) return;
              event.preventDefault();
              if (!event.repeat) create();
            }}
          />
          <FieldProblemLine id={nameErrorId} text={messages.name} />
          <div className="mt-4">
            <FieldLabel>Location</FieldLabel>
            <LocationBox
              location={values.location}
              invalid={messages.location !== null || (ctx.run.kind === "failed" && ctx.run.aboutLocation)}
              onPick={() => ctx.open({ kind: "folders" }, browseStart(values.location))}
            />
            <FieldProblemLine id={locationErrorId} text={messages.location} />
          </div>
          {sharers ? <p className="mt-3 text-compact text-muted select-text">{alsoMovesLine(sharers)}</p> : null}
        </div>
      </MoveStepFrame>
    </div>
  );
}
