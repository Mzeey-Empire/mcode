import { Folder } from "lucide-react";
import { BrowseList, useBrowseFolders } from "@/components/palette/views/BrowseView";
import { MoveMessage, MoveStepFrame } from "./MoveStepFrame";
import { busyLine } from "./move-failure-copy";
import { isConfirmShortcut, moveHints, stepInput, type MoveStepContext } from "./move-step-context";
import { alreadyExistsLine } from "./new-project-fields";

/**
 * What the browser shows and what Create here would do with it. Only a folder the listing shows whole, with nothing
 * typed after its last separator, is a folder the user chose, so Create here never offers a path that was only typed.
 */
type Folders = ReturnType<typeof useBrowseFolders>;

function wholeListing({ isDrivesMode, loading, error, leafFilter, result }: Folders) {
  if (isDrivesMode || loading || error !== null || leafFilter !== "") return null;
  return result?.requestedPath === "folder" ? result : null;
}

function useFolderChoice(ctx: MoveStepContext) {
  const { newProject } = ctx;
  const { values } = newProject;
  const folders = useBrowseFolders(ctx.query, ctx.setQuery);
  const listing = wholeListing(folders);
  // Names match exactly: the folders are on the server, whose disk may ignore case where this browser's does not.
  // A name that differs only in case is the server's to refuse when Create runs, and that refusal keeps Create away.
  const taken = listing?.entries.some((entry) => entry.name === values.name) ?? false;
  const createHere = listing && !taken && newProject.canCreateAt(listing.path) ? listing.path : null;
  const create = () => {
    if (createHere === null) return;
    // The failure of this attempt is shown on the new project's step, where the name and Location it used still are.
    ctx.back();
    newProject.create(createHere);
  };
  const takenLine = listing && taken ? alreadyExistsLine({ name: values.name, location: listing.path }) : null;
  return { folders, listed: listing !== null, takenLine, createHere, create };
}

/**
 * Choosing the folder the project is made in. The listing is the palette's own browser, so folders list, filter and
 * open the same way.
 */
export function FoldersStep({ ctx }: { readonly ctx: MoveStepContext }) {
  const { newProject } = ctx;
  const { folders, listed, takenLine, createHere, create } = useFolderChoice(ctx);
  const input = stepInput(ctx, {
    placeholder: "Type a path",
    inputLabel: "Folder path",
    modeLabel: "folders",
    query: ctx.query,
    setQuery: ctx.setQuery,
    mono: true,
    lead: <Folder aria-hidden className="size-[1.4rem] shrink-0 text-muted" />,
    chip: createHere === null ? undefined : { label: "Create here", ariaLabel: "Create project here", onClick: create },
    onKeyDown: (event) => {
      if (isConfirmShortcut(event)) {
        event.preventDefault();
        event.stopPropagation();
        create();
      } else if (event.key === "ArrowUp" && event.altKey) {
        event.preventDefault();
        folders.handleAscend();
      }
    },
  });
  const busyText = newProject.busy ? busyLine(newProject.busy) : null;
  return (
    <MoveStepFrame
      job={ctx.job}
      threadTitle={ctx.threadTitle}
      input={input}
      run={ctx.run}
      message={folders.error !== null ? <ListingFailed error={folders.error} onRetry={folders.retry} /> : listed ? <FolderMessage takenLine={takenLine} problem={newProject.messages.name} busyText={busyText} /> : null}
      // Create here is the chip beside the input, so the hints stay the palette browser's own: no second copy of its key.
      hints={moveHints(ctx, { enter: "Open", parent: folders.canAscend })}
    >
      {/* A failed listing is the one line above, so the list itself and its own retry panel stay away. */}
      {folders.error === null ? (
        <BrowseList
          loading={folders.loading}
          error={null}
          result={folders.result}
          isDrivesMode={folders.isDrivesMode}
          leafFilter={folders.leafFilter}
          filteredEntries={folders.filteredEntries}
          onSelect={folders.handleSelect}
          namesAnyFolder
        />
      ) : null}
    </MoveStepFrame>
  );
}

function ListingFailed({ error, onRetry }: { readonly error: string; readonly onRetry: () => void }) {
  return <MoveMessage tone="error" action={{ label: "Retry", onClick: onRetry }}>{error}</MoveMessage>;
}

/** Why Create here is missing for a folder that is listed: the name is taken, the name is wrong, or a thread must stop first. */
function FolderMessage({ takenLine, problem, busyText }: { readonly takenLine: string | null; readonly problem: string | null; readonly busyText: string | null }) {
  if (takenLine) return <MoveMessage tone="error">{takenLine}</MoveMessage>;
  if (problem) return <MoveMessage tone="error">{problem}</MoveMessage>;
  if (busyText) return <MoveMessage tone="quiet">{busyText}</MoveMessage>;
  return null;
}
