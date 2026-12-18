import { startVisualPreviewHost } from "@/features/conversation/html-visual/visual-preview-host";
const ReplayRecordingPicker = import.meta.env.DEV
  ? lazy(() => import("@/features/replay/replay-application").then((module) => ({ default: module.ReplayRecordingPicker })))
  : null;
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useState,
  useRef,
  lazy,
  Suspense,
  type ReactNode,
  type RefObject,
} from "react";
import { reportLaunchMark } from "@/transport/launch-marks";
import { Sidebar } from "@/components/sidebar/Sidebar";
import { SidebarResizeSeam } from "@/components/sidebar/SidebarResizeSeam";
import { ChatView } from "@/features/conversation";
import { AwaitMarkdownContent } from "@/components/chat/LazyMarkdownContent";
import { openSubagentDetail } from "@/features/subagents";
import { useUpdateStore } from "@/stores/updateStore";
import type { UpdateStatus } from "@/transport/desktop-bridge";
import { useCommandPaletteStore } from "@/stores/commandPaletteStore";
import { ShortcutHelpDialog } from "@/components/ShortcutHelpDialog";
import { useSettingsStore } from "@/stores/settingsStore";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { threadOverviewKey, useOverviewStore } from "@/stores/overviewStore";
import { useDiffStore } from "@/stores/diffStore";
import { DOCKED_CONVERSATION_MIN_WIDTH } from "@/lib/composer-layout";
import {
  usePreviewDesignModeStore,
  usePreviewFocusStore,
} from "@/features/preview";
import { useUiStore } from "@/stores/uiStore";
import { initShortcuts } from "@/lib/shortcuts";
import { summonTab } from "@/lib/summon-tab";
import { registerProjectOnlyCommands } from "./project-only-commands";
import { openFindInFile } from "@/features/files/find-in-file-command";
import { openGoToFile } from "@/features/files/go-to-file-command";
import { executeCommand, registerCommand } from "@/lib/command-registry";
import { registerSettingsSectionCommands, registerWindowCommands } from "./window-commands";
import { setContext } from "@/lib/context-tracker";
import { startPushListeners, stopPushListeners } from "@/transport/ws-events";
import { useIdleReclamation } from "@/hooks/useIdleReclamation";
import { useComposerLayoutGuard } from "@/hooks/useComposerLayoutGuard";
import { toggleRightPanelAdaptive } from "@/lib/right-panel-layout";
import { useOpenPlanWhenReady } from "@/components/panels/plan/use-open-plan-when-ready";
import { usePlanCommands } from "@/components/panels/plan/use-plan-commands";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ToastLane } from "@/components/ui/toast";
import { isSettingsSection } from "@/components/settings/settings-sections";
import { useSettingsLocation } from "@/stores/settingsLocationStore";
import {
  BrowserAutomationHost,
  BrowserSurfaceHostRoot,
} from "@/features/preview";
import { TerminalPoolHost, TerminalPoolSlotProvider } from "@/features/terminal";
import { SignInTerminalDialog } from "@/features/providers/SignInTerminalDialog";
import { MoveThreadDialogHost } from "@/features/projects/thread-move/MoveThreadDialog";
import { CanvasHeader } from "@/components/shell/CanvasHeader";
import { ShellChromeProvider } from "@/components/shell/shell-chrome-context";
import { installWindowChrome } from "@/components/shell/window-chrome";
import { useAppliedTheme } from "./use-applied-theme";
import {
  useNavigationHistoryStore,
  type NavigationHistoryState,
  type NavigationLocation,
  type PullRequestHistoryTab,
} from "@/stores/navigationHistoryStore";
import {
  PULL_REQUEST_SCREEN_SURFACE,
  resolvePullRequestIdentity,
  selectSurfacePullRequestKey,
  usePullRequestDetailStore,
} from "@/features/pull-requests";

const LazySettingsView = lazy(async () => {
  const m = await import("@/components/settings/SettingsView");
  return { default: m.SettingsView };
});

const LazyRightPanel = lazy(async () => {
  const m = await import("@/components/panels/RightPanel");
  return { default: m.RightPanel };
});

const LazyCommandPalette = lazy(async () => {
  const m = await import("@/components/palette/CommandPalette");
  return { default: m.CommandPalette };
});

// Imported by path, not through the feature barrel, which App also imports
// statically. A barrel import would fold the surface back into the entry chunk.
const LazyPullRequestSurface = lazy(async () => {
  const m = await import("@/features/pull-requests/surfaces/PullRequestSurface");
  return { default: m.PullRequestSurface };
});

type AppLayoutProps = {
  isDesktop: boolean;
  navigationHistory: NavigationHistoryState;
  navigateHistory: (direction: "back" | "forward") => void;
  contentRowRef: RefObject<HTMLDivElement | null>;
  dockedSidebarVisible: boolean;
  rightPanelMaximized: boolean;
  showNewThreadCanvas: boolean;
  showProjectlessCanvas: boolean;
  showPullRequests: boolean;
  settingsOpen: boolean;
  pullRequestTab: PullRequestHistoryTab;
  setSettingsOpen: (open: boolean) => void;
  setPullRequestTab: (tab: PullRequestHistoryTab) => void;
  closeSettings: () => void;
};

function DockedSidebar({
  visible,
  settingsOpen,
  setSettingsOpen,
  closeSettings,
}: {
  visible: boolean;
  settingsOpen: boolean;
  setSettingsOpen: (open: boolean) => void;
  closeSettings: () => void;
}) {
  return (
    <div
      data-testid="sidebar-docked"
      aria-hidden={!visible}
      inert={!visible}
      className={`grid shrink-0 overflow-hidden bg-page transition-[grid-template-columns] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none ${
        visible
          ? "grid-cols-[1fr] duration-250"
          : "pointer-events-none grid-cols-[0fr] duration-200"
      }`}
    >
      <div
        className={`relative min-w-0 overflow-hidden transition-[opacity,transform] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none ${
          visible
            ? "translate-x-0 opacity-100 duration-250"
            : "-translate-x-2 opacity-0 duration-200"
        }`}
      >
        <Sidebar
          settingsOpen={settingsOpen}
          onOpenSettings={() => setSettingsOpen(true)}
          onCloseSettings={closeSettings}
        />
        <SidebarResizeSeam />
      </div>
    </div>
  );
}

function PullRequestMainSurface({
  isDesktop,
  pullRequestTab,
  setPullRequestTab,
  navigateHistory,
}: Pick<
  AppLayoutProps,
  "isDesktop" | "pullRequestTab" | "setPullRequestTab" | "navigateHistory"
>) {
  const handleHistoryBack = () => {
    if (useNavigationHistoryStore.getState().canGoBack(isValidLocation)) {
      navigateHistory("back");
      return;
    }
    usePullRequestDetailStore.getState().close(PULL_REQUEST_SCREEN_SURFACE);
  };

  return (
    <Suspense fallback={null}>
      <LazyPullRequestSurface
        activeTab={isDesktop ? pullRequestTab : undefined}
        onActiveTabChange={isDesktop ? setPullRequestTab : undefined}
        onHistoryBack={isDesktop ? handleHistoryBack : undefined}
      />
    </Suspense>
  );
}

/** Stacks an empty canvas header over a surface that has no header of its own. */
function CanvasSurface({ children }: { children: ReactNode }) {
  return (
    <div className="flex h-full min-h-0 flex-col">
      <CanvasHeader />
      <div className="min-h-0 flex-1">{children}</div>
    </div>
  );
}

function AppPrimarySurface(props: Pick<
  AppLayoutProps,
  "settingsOpen" | "showPullRequests" | "isDesktop" | "pullRequestTab" | "setPullRequestTab" | "navigateHistory"
>) {
  if (props.settingsOpen) {
    return (
      <Suspense fallback={<CanvasSurface>{null}</CanvasSurface>}>
        <LazySettingsView />
      </Suspense>
    );
  }
  if (props.showPullRequests) {
    return (
      <CanvasSurface>
        <PullRequestMainSurface {...props} />
      </CanvasSurface>
    );
  }
  // Hold the transcript until the markdown renderer is loaded: an answer that streams first paints as plain text.
  // The own boundary keeps the sidebar and header up meanwhile.
  return (
    <Suspense fallback={<CanvasSurface>{null}</CanvasSurface>}>
      <AwaitMarkdownContent />
      <ChatView onSubagentSelect={openSubagentDetail} />
    </Suspense>
  );
}

function AppMainSurface(props: Pick<
  AppLayoutProps,
  "rightPanelMaximized" | "showPullRequests" | "showNewThreadCanvas" | "showProjectlessCanvas" | "settingsOpen" | "isDesktop" | "pullRequestTab" | "setPullRequestTab" | "navigateHistory"
> & { mainRef: (element: HTMLElement | null) => void }) {
  if (props.rightPanelMaximized && isRightPanelMounted(props)) return null;
  const useFlexibleWidth = props.showNewThreadCanvas || props.settingsOpen || props.showPullRequests;
  return (
    // The floor is the narrowest column a docked panel leaves, not COMPOSER_MIN_WIDTH: a higher one would push the
    // panel past the row's edge between the narrow posture and the width that leaves the composer its minimum.
    <main
      ref={props.mainRef}
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
      style={{ minWidth: useFlexibleWidth ? 0 : `min(100%, ${DOCKED_CONVERSATION_MIN_WIDTH}px)` }}
    >
      {ReplayRecordingPicker && <Suspense fallback={null}><ReplayRecordingPicker /></Suspense>}
      <div className="min-h-0 flex-1"><AppPrimarySurface {...props} /></div>
    </main>
  );
}

function isRightPanelMounted({
  settingsOpen,
  showProjectlessCanvas,
  showPullRequests,
}: Pick<AppLayoutProps, "settingsOpen" | "showProjectlessCanvas" | "showPullRequests">) {
  return !settingsOpen && !showProjectlessCanvas && !showPullRequests;
}

/** Reports whether the lazy right panel's DOM is committed; Suspense commits it only once the chunk loads. */
function RightPanelCommitted({ onChange }: { onChange: (committed: boolean) => void }) {
  useLayoutEffect(() => {
    onChange(true);
    return () => onChange(false);
  }, [onChange]);
  return null;
}

interface RightPanelSlotProps extends Pick<AppLayoutProps, "settingsOpen" | "showProjectlessCanvas" | "showPullRequests"> {
  onCommittedChange: (committed: boolean) => void;
}

function RightPanelSlot(props: RightPanelSlotProps) {
  if (!isRightPanelMounted(props)) return null;
  return (
    <Suspense fallback={null}>
      <LazyRightPanel />
      <RightPanelCommitted onChange={props.onCommittedChange} />
    </Suspense>
  );
}

function AppLayout(props: AppLayoutProps) {
  // State, not a ref: the toast lane must re-measure when the main surface mounts or unmounts.
  const [mainElement, setMainElement] = useState<HTMLElement | null>(null);
  const activeThreadId = useWorkspaceStore((s) => s.activeThreadId);
  usePlanCommands(activeThreadId);
  useOpenPlanWhenReady(activeThreadId);
  const activeWorkspaceId = useWorkspaceStore((s) => s.activeWorkspaceId);
  const overviewClosed = useOverviewStore((s) => activeThreadId !== null && s.closedSubjects.has(threadOverviewKey(activeThreadId)));
  const rightPanelVisible = useDiffStore((s) =>
    activeWorkspaceId ? s.getRightPanelVisible(activeWorkspaceId, activeThreadId) : false);
  // The header gives up its caption reserve only once the panel is on screen to carry it.
  const [rightPanelCommitted, setRightPanelCommitted] = useState(false);
  // The toast lane applies the canvas-width half of the dock rule once it measures the canvas.
  const overviewReserved = activeThreadId !== null && !overviewClosed && !rightPanelVisible;
  const chatVisible = !props.settingsOpen && !props.showPullRequests && !props.showNewThreadCanvas;
  useEffect(startVisualPreviewHost, []);
  return (
    <TerminalPoolSlotProvider>
      <TooltipProvider delay={400}>
        <ShellChromeProvider
          sidebarDocked={props.dockedSidebarVisible}
          canGoBack={props.navigationHistory.canGoBack(isValidLocation)}
          canGoForward={props.navigationHistory.canGoForward(isValidLocation)}
        >
        <div className="flex h-screen flex-col overflow-hidden bg-page text-ink">
          <div className="flex flex-1 overflow-hidden">
            <DockedSidebar
              visible={props.dockedSidebarVisible}
              settingsOpen={props.settingsOpen}
              setSettingsOpen={props.setSettingsOpen}
              closeSettings={props.closeSettings}
            />
            <div
              ref={props.contentRowRef}
              data-testid="content-row"
              data-content-row=""
              data-right-panel-visible={rightPanelCommitted && rightPanelVisible}
              className="flex min-w-0 flex-1 overflow-hidden"
            >
              <AppMainSurface {...props} mainRef={setMainElement} />
              <RightPanelSlot {...props} onCommittedChange={setRightPanelCommitted} />
            </div>
          </div>
        </div>
        </ShellChromeProvider>
        <TerminalPoolHost />
        <SignInTerminalDialog />
        <MoveThreadDialogHost />
        <BrowserSurfaceHostRoot />
        <BrowserAutomationHost />
        <Suspense fallback={null}>
          <LazyCommandPalette />
        </Suspense>
        <ShortcutHelpDialog />
        <ToastLane
          anchor={mainElement}
          fallbackRef={props.contentRowRef}
          reserveOverview={chatVisible && overviewReserved}
        />
      </TooltipProvider>
    </TerminalPoolSlotProvider>
  );
}

/** Whether a history entry still points at something that exists. */
function isValidLocation(location: NavigationLocation): boolean {
  const workspace = useWorkspaceStore.getState();
  if (
    location.workspaceId &&
    !workspace.workspaces.some((item) => item.id === location.workspaceId)
  ) {
    return false;
  }
  if (location.kind === "thread") {
    return (
      location.workspaceId !== workspace.activeWorkspaceId ||
      workspace.threads.some((thread) => thread.id === location.threadId)
    );
  }
  if (location.kind === "pullRequestDetail") {
    return resolvePullRequestIdentity(location.identityKey) !== null;
  }
  return true;
}

/** Root application component. Initializes WS transport and push listeners. */
export function App() {
  useLayoutEffect(() => { reportLaunchMark("reactCommitted"); }, []);
  const isDesktop = Boolean(window.desktopBridge?.window);
  const theme = useSettingsStore((s) => s.settings.appearance.theme);
  const settingsLoaded = useSettingsStore((s) => s.loaded);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsSection = useSettingsLocation((s) => s.page);
  const sidebarCollapsed = useUiStore((s) => s.sidebarCollapsed);
  const rightPanelMaximized = useUiStore((s) => s.rightPanelMaximized);
  const primarySurface = useUiStore((s) => s.primarySurface);
  const activeWorkspaceId = useWorkspaceStore((s) => s.activeWorkspaceId);
  const activeThreadId = useWorkspaceStore((s) => s.activeThreadId);
  const activePullRequestKey = usePullRequestDetailStore(
    selectSurfacePullRequestKey(PULL_REQUEST_SCREEN_SURFACE),
  );
  const navigationHistory = useNavigationHistoryStore();
  const [pullRequestTab, setPullRequestTab] =
    useState<PullRequestHistoryTab>("summary");
  const contentRowRef = useRef<HTMLDivElement>(null);
  const showNewThreadCanvas = activeThreadId === null;
  const showProjectlessCanvas =
    showNewThreadCanvas && activeWorkspaceId === null;
  const showPullRequests = primarySurface === "pullRequests" && !settingsOpen;
  const dockedSidebarVisible =
    !sidebarCollapsed || (settingsOpen && !isDesktop);
  useIdleReclamation();

  useComposerLayoutGuard(contentRowRef, {
    settingsOpen,
    showLanding: showProjectlessCanvas,
    showPullRequests,
    activeWorkspaceId,
    activeThreadId,
  });

  useEffect(() => {
    if (settingsOpen) {
      useUiStore.setState({ sidebarCollapsed: false });
    } else {
      // Every way out of Settings forgets the search and the page, so the next plain open shows General.
      useSettingsLocation.getState().leave();
    }
  }, [settingsOpen]);

  const replayLocation = useCallback(
    async (location: NavigationLocation): Promise<boolean> => {
      const workspace = useWorkspaceStore.getState();
      if (location.workspaceId !== workspace.activeWorkspaceId) {
        workspace.setActiveWorkspace(location.workspaceId);
      }
      if (location.kind === "thread") {
        if (
          !useWorkspaceStore
            .getState()
            .threads.some((thread) => thread.id === location.threadId)
        )
          return false;
        setSettingsOpen(false);
        useUiStore.getState().setPrimarySurface("chat");
        useWorkspaceStore.getState().setActiveThread(location.threadId);
        return true;
      }
      if (location.kind === "newThread") {
        setSettingsOpen(false);
        useUiStore.getState().setPrimarySurface("chat");
        useWorkspaceStore.getState().beginNewThread(location.workspaceId);
        return true;
      }
      if (location.kind === "settings") {
        useSettingsLocation.getState().openPage(location.section);
        setSettingsOpen(true);
        return true;
      }
      setSettingsOpen(false);
      useUiStore.getState().setPrimarySurface("pullRequests");
      if (location.kind === "pullRequests") {
        usePullRequestDetailStore.getState().close(PULL_REQUEST_SCREEN_SURFACE);
        return true;
      }
      const identity = resolvePullRequestIdentity(location.identityKey);
      if (!identity) return false;
      setPullRequestTab(location.tab);
      usePullRequestDetailStore
        .getState()
        .open(PULL_REQUEST_SCREEN_SURFACE, identity);
      return true;
    },
    [],
  );

  const navigateHistory = useCallback(
    (direction: "back" | "forward") => {
      const history = useNavigationHistoryStore.getState();
      const location =
        direction === "back"
          ? history.back(isValidLocation)
          : history.forward(isValidLocation);
      if (!location) {
        history.clearReplayTarget();
        return;
      }
      void replayLocation(location).then((restored) => {
        if (!restored) navigateHistory(direction);
      });
    },
    [replayLocation],
  );

  const closeSettings = useCallback(() => {
    setSettingsOpen(false);
    useUiStore.getState().setPrimarySurface("chat");
  }, []);

  useEffect(() => {
    let location: NavigationLocation;
    if (settingsOpen) {
      location = {
        kind: "settings",
        workspaceId: activeWorkspaceId,
        section: settingsSection,
      };
    } else if (primarySurface === "pullRequests") {
      location = activePullRequestKey
        ? {
            kind: "pullRequestDetail",
            workspaceId: activeWorkspaceId,
            identityKey: activePullRequestKey,
            tab: pullRequestTab,
          }
        : { kind: "pullRequests", workspaceId: activeWorkspaceId };
    } else if (activeThreadId && activeWorkspaceId) {
      location = {
        kind: "thread",
        workspaceId: activeWorkspaceId,
        threadId: activeThreadId,
      };
    } else {
      location = { kind: "newThread", workspaceId: activeWorkspaceId };
    }
    useNavigationHistoryStore.getState().record(location);
  }, [
    activePullRequestKey,
    activeThreadId,
    activeWorkspaceId,
    primarySurface,
    pullRequestTab,
    settingsOpen,
    settingsSection,
  ]);

  useEffect(
    () => installWindowChrome(document.documentElement, window.desktopBridge?.window),
    [],
  );

  useEffect(() => {
    startPushListeners();
    useSettingsStore.getState().fetch();
    // The stage only labels the title and About row; on failure they keep the plain "Mcode" name.
    useUpdateStore.getState().loadStage().catch((error: unknown) => console.warn("Failed to load build stage", error));
    return () => stopPushListeners();
  }, []);

  // Hydrate app version + auto-updater status from the Electron preload bridge.
  useEffect(() => {
    const bridge = window.desktopBridge?.app;
    if (!bridge) return;

    void bridge
      .getVersion()
      .then((v) => useUpdateStore.getState().setVersion(v));
    void bridge.getUpdateStatus().then((s) => {
      if (s && useUpdateStore.getState().status.state === "idle") {
        useUpdateStore.getState().setStatus(s as UpdateStatus);
      }
    });

    const listener = bridge.onUpdateStatus((status) => {
      useUpdateStore.getState().setStatus(status);
    });
    return () => bridge.offUpdateStatus(listener);
  }, []);

  // Listen for deep-link requests to open a specific settings section
  useEffect(() => {
    const handler = (e: Event) => {
      // The event is public, so an unknown section falls back to the first page instead of an empty canvas.
      const requested = (e as CustomEvent<{ section?: unknown } | null>).detail?.section;
      useSettingsLocation.getState().openPage(isSettingsSection(requested) ? requested : "general");
      setSettingsOpen(true);
    };
    window.addEventListener("mcode:open-settings", handler);
    return () => window.removeEventListener("mcode:open-settings", handler);
  }, []);

  // Keep settingsOpen context in sync
  useEffect(() => {
    setContext("settingsOpen", settingsOpen);
  }, [settingsOpen]);

  // Keep the legacy context key scoped to the projectless canvas so the existing
  // add-project shortcut remains available without bringing back the old landing.
  useEffect(() => {
    setContext("showLanding", showProjectlessCanvas && !settingsOpen);
  }, [showProjectlessCanvas, settingsOpen]);

  // Register all commands and initialize shortcuts
  useEffect(() => {
    const cleanup = initShortcuts();

    const disposers = [
      registerCommand({
        id: "palette.open",
        title: "Open Command Palette",
        category: "Navigation",
        handler: () => useCommandPaletteStore.getState().open(),
      }),
      registerCommand({
        id: "navigation.back",
        title: "Back",
        category: "Navigation",
        handler: () => navigateHistory("back"),
      }),
      registerCommand({
        id: "navigation.forward",
        title: "Forward",
        category: "Navigation",
        handler: () => navigateHistory("forward"),
      }),
      registerCommand({
        id: "escape.handle",
        title: "Escape",
        category: "General",
        handler: () => {
          const palette = useCommandPaletteStore.getState();
          if (palette.isOpen) {
            palette.close();
            return;
          }
          const ui = useUiStore.getState();
          if (ui.shortcutHelpOpen) {
            ui.setShortcutHelpOpen(false);
          } else {
            const workspace = useWorkspaceStore.getState();
            const threadId = workspace.activeThreadId;
            if (
              threadId &&
              usePreviewDesignModeStore.getState().isActive(threadId)
            ) {
              const event = new CustomEvent("mcode:preview-design-escape", {
                cancelable: true,
                detail: { threadId },
              });
              const handled = !window.dispatchEvent(event);
              if (!handled) {
                usePreviewDesignModeStore.getState().setActive(threadId, false);
                void window.desktopBridge?.preview?.cancelCapture?.();
              }
              return;
            }
          }
        },
      }),
      registerCommand({
        id: "thread.new",
        title: "New Thread",
        category: "Thread",
        handler: () => {
          useWorkspaceStore.getState().beginNewThread();
        },
      }),
      registerCommand({
        id: "thread.newNoProject",
        title: "New thread without a project",
        category: "Thread",
        handler: () => {
          // Same entry as the sidebar's No project "+": the canvas must be the visible surface, not just the target.
          useUiStore.getState().setPrimarySurface("chat");
          useWorkspaceStore.getState().beginNoProjectThread();
        },
      }),
      registerCommand({
        id: "thread.search",
        title: "Search Threads",
        category: "Thread",
        handler: () => {
          useCommandPaletteStore.getState().open({ intent: "threadSearch" });
        },
      }),
      registerCommand({
        // Command id stays `workspace.new` for shortcut/persistence stability
        // even though the user-facing label is now "New Project".
        id: "workspace.new",
        title: "New Project",
        category: "Project",
        handler: () => {
          // Reuse the same browse-mode entry the landing's "+ Add project"
          // button uses, instead of the previous orphan custom event.
          useCommandPaletteStore.getState().open({ intent: "addProject" });
        },
      }),
      registerCommand({
        id: "pullRequests.open",
        title: "Open Pull requests",
        category: "Navigation",
        handler: () => useUiStore.getState().setPrimarySurface("pullRequests"),
      }),
      registerCommand({
        id: "sidebar.toggle",
        title: "Toggle Sidebar",
        category: "View",
        handler: () => useUiStore.getState().toggleSidebar(),
      }),
      registerCommand({
        id: "rightPanel.toggle",
        title: "Toggle Right Panel",
        category: "View",
        // Panel-level open/close (mirrors the chat-header toggle button); the
        // per-tab summon commands focus a specific tab, this just shows/hides the
        // whole panel for the active thread (or the threadless workspace shell).
        handler: () => {
          const { activeWorkspaceId, activeThreadId } =
            useWorkspaceStore.getState();
          if (!activeWorkspaceId) return;
          toggleRightPanelAdaptive(activeWorkspaceId, activeThreadId);
        },
      }),
      registerProjectOnlyCommands(),
      registerCommand({
        id: "terminal.toggle",
        title: "Toggle Terminal",
        category: "View",
        // Terminal creation on open is handled by RightPanel's
        // ensureTerminalForScope effect (fires for every open path).
        handler: () => summonTab("terminal"),
      }),
      registerCommand({
        id: "files.toggle",
        title: "Toggle Files",
        category: "View",
        handler: () => summonTab("files"),
      }),
      registerCommand({
        id: "files.goToFile",
        title: "Go to File",
        category: "Navigation",
        handler: openGoToFile,
      }),
      registerCommand({
        id: "files.findInFile",
        title: "Find in File",
        category: "Navigation",
        handler: openFindInFile,
      }),
      registerCommand({
        id: "settings.open",
        title: "Open Settings",
        category: "General",
        handler: () => {
          window.dispatchEvent(
            new CustomEvent("mcode:open-settings", {
              detail: { section: "general" },
            }),
          );
        },
      }),
      registerCommand({
        id: "shortcuts.help",
        title: "Keyboard Shortcuts",
        category: "General",
        handler: () => {
          const store = useUiStore.getState();
          store.setShortcutHelpOpen(!store.shortcutHelpOpen);
        },
      }),
      registerCommand({
        id: "tasks.toggle",
        title: "Toggle Plan Panel",
        category: "View",
        // Plan is thread-only; summonTab no-ops when there is no thread.
        handler: () => summonTab("tasks"),
      }),
      registerCommand({
        id: "subagents.toggle",
        title: "Toggle Subagents Panel",
        category: "View",
        // Subagents is thread-only; summonTab no-ops when there is no thread.
        handler: () => summonTab("subagents"),
      }),
      registerCommand({
        id: "pullRequests.toggle",
        title: "Toggle Pull Requests Panel",
        category: "View",
        // Pull requests is thread-only; summonTab no-ops when there is no thread.
        handler: () => summonTab("pull-requests"),
      }),
      registerCommand({
        id: "preview.toggle",
        title: "Toggle Preview Panel",
        category: "View",
        // Pull focus into the URL field on open/refocus so the user can type a
        // URL immediately after summoning the Browser by shortcut.
        handler: () =>
          summonTab("preview", () =>
            usePreviewFocusStore.getState().requestOmniboxFocus(),
          ),
      }),
      ...registerSettingsSectionCommands(),
      ...(window.desktopBridge?.window ? registerWindowCommands(window.desktopBridge.window) : []),
      // Thread switching: Cmd+1 through Cmd+9
      ...Array.from({ length: 9 }, (_, i) =>
        registerCommand({
          id: `thread.goTo${i + 1}`,
          title: `Go to Thread ${i + 1}`,
          category: "Thread",
          handler: () => {
            const threads = useWorkspaceStore.getState().threads;
            if (threads[i]) {
              useUiStore.getState().setPrimarySurface("chat");
              useWorkspaceStore.getState().setActiveThread(threads[i].id);
            }
          },
        }),
      ),
    ];

    return () => {
      cleanup();
      disposers.forEach((d) => d());
    };
  }, [navigateHistory]);

  useEffect(() => {
    const desktopWindow = window.desktopBridge?.window;
    if (!desktopWindow?.onCommand || !desktopWindow.offCommand) return;
    const listener = desktopWindow.onCommand((command) => executeCommand(command));
    return () => desktopWindow.offCommand?.(listener);
  }, []);

  useAppliedTheme(theme, settingsLoaded);

  return (
    <AppLayout
      isDesktop={isDesktop}
      navigationHistory={navigationHistory}
      navigateHistory={navigateHistory}
      contentRowRef={contentRowRef}
      dockedSidebarVisible={dockedSidebarVisible}
      rightPanelMaximized={rightPanelMaximized}
      showNewThreadCanvas={showNewThreadCanvas}
      showProjectlessCanvas={showProjectlessCanvas}
      showPullRequests={showPullRequests}
      settingsOpen={settingsOpen}
      pullRequestTab={pullRequestTab}
      setSettingsOpen={setSettingsOpen}
      setPullRequestTab={setPullRequestTab}
      closeSettings={closeSettings}
    />
  );
}
