import { Folder, FolderOpen } from "lucide-react";
import { PaletteHintItem } from "@/components/palette/PaletteFooterHints";
import { BrowseList, useBrowseFolders } from "@/components/palette/views/BrowseView";
import { Button } from "@/components/ui/button";
import { ShortcutCombo } from "@/components/ui/shortcut-keys";
import { isMac } from "@/lib/platform";
import { cn } from "@/lib/utils";
import { MoveActionButton } from "./MoveActionButton";
import { FieldSentence, MoveFooter, MoveMessage, MoveStepFrame } from "./MoveStepFrame";
import { browseStart } from "./browse-start";
import { busyLine } from "./move-failure-copy";
import { MOVE_INPUT_ROW_CLASS, isConfirmShortcut, stepInput, type MoveStepContext } from "./move-step-context";
import { alreadyExistsLine, type FieldText } from "./new-project-fields";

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
 * open the same way. The footer holds what the browser does beyond the list: Parent, the desktop's own folder dialog,
 * and Create here.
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
    // A path row keeps its back arrow close to the path, as the glyph in front of a path is.
    className: cn(MOVE_INPUT_ROW_CLASS, "gap-[0.3rem] pr-2.5 pl-1.25 max-[560px]:gap-0 max-[560px]:pl-px"),
    lead: <Folder aria-hidden className="size-[1.4rem] shrink-0 text-muted" />,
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
  const nameProblem = newProject.messages.name;
  return (
    <MoveStepFrame
      threadTitle={ctx.threadTitle}
      input={input}
      run={ctx.run}
      message={folders.error !== null ? <ListingFailed error={folders.error} onRetry={folders.retry} /> : listed ? <FolderMessage takenLine={takenLine} problem={nameProblem} busyText={busyText} /> : null}
      footer={
        <MoveFooter
          divided
          left={
            <>
              {folders.canAscend ? (
                <span className="max-[560px]:hidden">
                  <PaletteHintItem hint={{ keys: ["Alt", "↑"], label: "Parent" }} />
                </span>
              ) : null}
              <BrowseButton onPick={(path) => ctx.setQuery(browseStart(path))} />
            </>
          }
        >
          <MoveActionButton
            label="Create here"
            ariaLabel="Create project here"
            shortcut={<ShortcutCombo keys={[isMac ? "⌘" : "Ctrl", "Enter"]} />}
            keyShortcuts={isMac ? "Meta+Enter" : "Control+Enter"}
            enabled={createHere !== null}
            onClick={create}
          />
        </MoveFooter>
      }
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
          roomy
        />
      ) : null}
    </MoveStepFrame>
  );
}

/** The desktop's own folder dialog, which starts the listing at the folder it returns. The browser has no such dialog. */
function BrowseButton({ onPick }: { readonly onPick: (path: string) => void }) {
  const bridge = window.desktopBridge;
  if (!bridge) return null;
  return (
    <Button
      type="button"
      variant="ghost"
      className="h-8 gap-1.5 px-2 text-muted hover:text-ink max-[560px]:h-10 [&_svg]:size-[1.4rem]"
      onClick={() => {
        void bridge.showOpenDialog({ title: "Choose a folder" }).then((path) => {
          if (path) onPick(path);
        });
      }}
    >
      <FolderOpen aria-hidden />
      Browse…
    </Button>
  );
}

function ListingFailed({ error, onRetry }: { readonly error: string; readonly onRetry: () => void }) {
  return <MoveMessage tone="error" action={{ label: "Retry", onClick: onRetry }}>{error}</MoveMessage>;
}

/** Why Create here is missing for a folder that is listed: the name is taken, the name is wrong, or a thread must stop first. */
function FolderMessage({ takenLine, problem, busyText }: { readonly takenLine: FieldText | null; readonly problem: FieldText | null; readonly busyText: string | null }) {
  if (takenLine) return <MoveMessage tone="error"><FieldSentence text={takenLine} /></MoveMessage>;
  if (problem) return <MoveMessage tone="error"><FieldSentence text={problem} /></MoveMessage>;
  if (busyText) return <MoveMessage tone="quiet">{busyText}</MoveMessage>;
  return null;
}
