import { useEffect } from "react";
import { useCommandPaletteStore } from "@/stores/commandPaletteStore";
import { setContext } from "@/lib/context-tracker";
import { RootView } from "./views/RootView";
import { ProjectsView } from "@/features/projects";
import { BrowseView } from "./views/BrowseView";
import { SelectionListView } from "./views/SelectionListView";
import { SourcesView } from "./views/SourcesView";
import { ThreadSearchView } from "./views/ThreadSearchView";
import { isBrowseQuery, getPaletteMode } from "./CommandPalette.logic";
import { PaletteInput, PaletteShell } from "./PaletteShell";

type PaletteView = ReturnType<typeof useCommandPaletteStore.getState>["viewStack"][number];

function isPaletteFocused(): boolean {
  return document.querySelector<HTMLElement>('[data-testid="command-palette"]')?.contains(document.activeElement) ?? false;
}

function consumePendingConfirm(event: KeyboardEvent): boolean {
  if (event.key !== "Enter" || (!event.ctrlKey && !event.metaKey)) return false;
  const confirm = useCommandPaletteStore.getState().pendingConfirm;
  if (!confirm) return false;
  event.preventDefault();
  event.stopImmediatePropagation();
  confirm();
  return true;
}

function consumePendingBack(event: KeyboardEvent): void {
  if (event.key !== "ArrowUp" || !event.altKey) return;
  const back = useCommandPaletteStore.getState().pendingBack;
  if (!back) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  back();
}

function getPaletteDetails(browseMode: boolean, top: PaletteView | undefined, query: string): { placeholder: string; inputLabel: string; modeLabel: string } {
  if (browseMode) return { placeholder: "Type a path or filter…", inputLabel: "Folder path or folder filter", modeLabel: "browse" };
  if (top?.kind === "sources") return { placeholder: "Search sources, or type ~/ to browse", inputLabel: "Search sources", modeLabel: "sources" };
  if (top?.kind === "projects") return { placeholder: "Search projects…", inputLabel: "Command palette search", modeLabel: "projects" };
  if (top?.kind === "threadSearch") return { placeholder: "Search threads, projects, branches, worktrees…", inputLabel: "Search threads", modeLabel: "threads" };
  if (top?.kind === "selectionList") return { placeholder: `Search ${top.title.toLowerCase()}…`, inputLabel: "Command palette search", modeLabel: getPaletteMode(query) };
  return { placeholder: "Search commands, type ~/ to browse, > for actions only…", inputLabel: "Command palette search", modeLabel: getPaletteMode(query) };
}

function PaletteViewContent({ browseMode, top }: { browseMode: boolean; top: PaletteView | undefined }) {
  if (browseMode) return <BrowseView />;
  if (top?.kind === "sources") return <SourcesView />;
  if (top?.kind === "projects") return <ProjectsView />;
  if (top?.kind === "threadSearch") return <ThreadSearchView />;
  if (top?.kind === "selectionList") return <SelectionListView view={top} />;
  return <RootView />;
}

/**
 * Top-center floating command palette overlay — the single shell that handles
 * commands, project picking, thread switching, and folder browsing.
 *
 * A path query (`~/`, a drive) renders `<BrowseView />` from any view, so folder
 * browsing needs no view of its own. Otherwise the top of the view stack picks
 * the view, and the root view's mode comes from the query (see `getPaletteMode`).
 */
export function CommandPalette() {
  const isOpen = useCommandPaletteStore((s) => s.isOpen);
  const viewStack = useCommandPaletteStore((s) => s.viewStack);
  const query = useCommandPaletteStore((s) => s.query);
  const setQuery = useCommandPaletteStore((s) => s.setQuery);
  const close = useCommandPaletteStore((s) => s.close);
  const pop = useCommandPaletteStore((s) => s.pop);
  const pendingConfirm = useCommandPaletteStore((s) => s.pendingConfirm);

  const top = viewStack[viewStack.length - 1];
  const browseMode = isBrowseQuery(query);

  // Keep context tracker in sync so keybinding `when` clauses can check palette state
  useEffect(() => {
    setContext("commandPaletteOpen", isOpen);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;

    const handleBrowseShortcut = (event: KeyboardEvent) => {
      if (!isPaletteFocused()) return;
      if (consumePendingConfirm(event)) return;
      if (browseMode) consumePendingBack(event);
    };

    window.addEventListener("keydown", handleBrowseShortcut, true);
    return () => window.removeEventListener("keydown", handleBrowseShortcut, true);
  }, [browseMode, isOpen]);

  const paletteDetails = getPaletteDetails(browseMode, top, query);

  return (
    <PaletteShell open={isOpen} onOpenChange={(open) => !open && close()} label="Command palette" testId="command-palette">
      <PaletteInput
        placeholder={paletteDetails.placeholder}
        query={query}
        setQuery={setQuery}
        mono={browseMode}
        inputLabel={paletteDetails.inputLabel}
        modeLabel={paletteDetails.modeLabel}
        onKeyDown={(e) => {
          // Backspace on empty input pops the view stack.
          if (e.key === "Backspace" && query === "" && viewStack.length > 1) {
            e.preventDefault();
            pop();
          }
        }}
        onBack={browseMode ? () => setQuery("") : undefined}
        chip={browseMode ? { label: "Add", ariaLabel: "Add project", disabled: pendingConfirm == null, onClick: () => pendingConfirm?.() } : undefined}
      />

      <PaletteViewContent browseMode={browseMode} top={top} />
    </PaletteShell>
  );
}
