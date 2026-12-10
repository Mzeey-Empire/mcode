import { createMockChecksStatus, createMockLinkChecks, createMockThread, createMockThreadPullRequest, createMockWorkspace } from "@mcode/contracts/testing";
import { mockTransport } from "@/__tests__/mocks/transport";
import { cleanup, act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Thread } from "@/transport/types";
import { pushEmitter } from "@/transport/ws-transport";
import { startPushListeners, stopPushListeners } from "@/transport/ws-events";

vi.mock("@/transport", () => ({ getTransport: () => mockTransport }));

vi.mock("@/components/ui/virtual-viewport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/ui/virtual-viewport")>()),
  VirtualViewport: (await import("./fake-virtual-viewport")).FakeVirtualViewport,
}));

vi.mock("@/features/conversation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/conversation")>()),
  schedulePrefetch: vi.fn(),
  cancelPrefetch: vi.fn(),
  prefetchOnPointerDown: vi.fn(),
}));

// Every rendered thread row resolves its checkout label once, so counting calls per thread id
// counts row renders without reaching into React internals.
const checkoutLabelCalls = vi.hoisted(() => new Map<string, number>());
vi.mock("@/lib/checkout-label", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/checkout-label")>();
  return {
    ...actual,
    resolveThreadCheckoutLabel: (thread: Parameters<typeof actual.resolveThreadCheckoutLabel>[0]) => {
      const id = (thread as { id?: string } | null | undefined)?.id;
      if (id) checkoutLabelCalls.set(id, (checkoutLabelCalls.get(id) ?? 0) + 1);
      return actual.resolveThreadCheckoutLabel(thread);
    },
  };
});

// Every rendered project header draws its icon once, so counting calls per workspace counts header renders.
const projectIconCalls = vi.hoisted(() => new Map<string, number>());
vi.mock("@/features/projects/icons/ProjectIcon", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/projects/icons/ProjectIcon")>();
  return {
    ...actual,
    ProjectIcon: (props: Parameters<typeof actual.ProjectIcon>[0]) => {
      projectIconCalls.set(props.workspaceId, (projectIconCalls.get(props.workspaceId) ?? 0) + 1);
      return actual.ProjectIcon(props);
    },
  };
});

import { useWorkspaceStore } from "../../state/workspaceStore";
import { useSidebarUiStore } from "../sidebar-ui-store";
import { useProjectTreeMenus } from "../../ProjectTree";
import { SidebarList } from "../SidebarList";
import { useSidebarModel } from "../use-sidebar-model";
import { PROJECT_ROW_CAP } from "../sidebar-model";
import { ProjectSidebar } from "../ProjectSidebar";
import { FakeVirtualViewport } from "./fake-virtual-viewport";

const NOW = Date.parse("2026-10-27T12:00:00.000Z");
const WORKSPACE = createMockWorkspace({ id: "ws-1", name: "Alpha", path: "/alpha" });
const SECOND_WORKSPACE = createMockWorkspace({ id: "ws-2", name: "Beta", path: "/beta" });

function threadAt(id: string, minutesAgo: number, overrides: Partial<Thread> = {}): Thread {
  const at = new Date(NOW - minutesAgo * 60_000).toISOString();
  return createMockThread({ id, workspace_id: overrides.workspace_id ?? "ws-1", title: `Title ${id}`, provider: "claude", last_activity_at: at, created_at: at, updated_at: at, ...overrides });
}

function Harness() {
  const { model } = useSidebarModel();
  const { ctx, overlays } = useProjectTreeMenus();
  return (
    <>
      <SidebarList items={model.items} ctx={ctx} />
      {overlays}
    </>
  );
}

function chooseView(name: "Threads" | "Projects"): void {
  fireEvent.click(screen.getByRole("button", { name: name === "Threads" ? "Projects" : "Threads" }));
  act(() => vi.runOnlyPendingTimers());
  fireEvent.click(screen.getByRole("menuitemradio", { name }));
}

function renderedThreadIds(): string[] {
  return [...document.querySelectorAll<HTMLElement>("[data-testid='thread-item']")].map((row) => row.dataset.threadId ?? "");
}

function seed(threads: Thread[], activeThreadId: string | null = null): void {
  useWorkspaceStore.setState({ workspaces: [WORKSPACE], threads, activeWorkspaceId: "ws-1", activeThreadId });
}

describe("SidebarList order", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    checkoutLabelCalls.clear();
    useSidebarUiStore.setState({ view: "projects", scope: "active", expandedProjects: new Set(["ws-1"]), showMore: new Set() });
  });

  afterEach(() => {
    cleanup();
    stopPushListeners();
    vi.useRealTimers();
    useWorkspaceStore.setState({ workspaces: [], threads: [], activeThreadId: null, activeWorkspaceId: null });
  });

  it("renders threads in activity order, newest first", () => {
    seed([threadAt("mid", 30), threadAt("new", 1), threadAt("old", 90)]);
    render(<Harness />);
    expect(renderedThreadIds()).toEqual(["new", "mid", "old"]);
  });

  it("reveals the rows past the cap through Show more", () => {
    const threads = Array.from({ length: PROJECT_ROW_CAP + 2 }, (_, index) => threadAt(`t${index}`, index + 1));
    seed(threads);
    render(<Harness />);
    expect(renderedThreadIds()).toHaveLength(PROJECT_ROW_CAP);

    fireEvent.click(screen.getByRole("button", { name: "Show more (2)" }));

    expect(renderedThreadIds()).toEqual(threads.map((thread) => thread.id));
  });

  it("renders the selected thread past the cap exactly once", () => {
    const threads = Array.from({ length: PROJECT_ROW_CAP + 2 }, (_, index) => threadAt(`t${index}`, index + 1));
    const selected = threads.at(-1)!.id;
    seed(threads, selected);
    render(<Harness />);
    expect(renderedThreadIds().filter((id) => id === selected)).toHaveLength(1);
  });

  it("keeps the selected thread listed under its collapsed project, and only that one", () => {
    seed([threadAt("first", 1), threadAt("second", 2), threadAt("third", 3)], "second");
    useSidebarUiStore.setState({ expandedProjects: new Set() });
    render(<Harness />);

    expect(screen.getByRole("button", { name: "Toggle threads for Alpha" })).toHaveAttribute("aria-expanded", "false");
    expect(renderedThreadIds()).toEqual(["second"]);
  });

  it("opens a focused row on Enter and keeps focus on it", () => {
    const setActiveThread = vi.fn();
    seed([threadAt("first", 1), threadAt("second", 2)]);
    useWorkspaceStore.setState({ setActiveThread });
    render(<Harness />);
    const row = within(document.querySelector<HTMLElement>("[data-thread-id='second']")!).getByRole("button", { name: /^Title second/ });

    act(() => row.focus());
    fireEvent.keyDown(row, { key: "Enter" });

    expect(setActiveThread).toHaveBeenCalledWith("second");
    expect(document.activeElement).toBe(row);
  });

  it("re-renders only the row a thread.status push names", () => {
    seed([threadAt("first", 1, { status: "paused" }), threadAt("second", 2, { status: "paused" })]);
    render(<Harness />);
    startPushListeners();
    const before = new Map(checkoutLabelCalls);

    act(() => pushEmitter.emit("thread.status", { threadId: "second", status: "active" }));

    expect(checkoutLabelCalls.get("second")).toBeGreaterThan(before.get("second") ?? 0);
    expect(checkoutLabelCalls.get("first")).toBe(before.get("first"));
  });

  it("re-renders no thread row when one thread's CI checks change", () => {
    seed([threadAt("first", 1), threadAt("second", 2, { pull_requests: [createMockThreadPullRequest({ number: 42, linkVersion: "g1" })] })]);
    render(<Harness />);
    const before = new Map(checkoutLabelCalls);

    act(() => useWorkspaceStore.getState().applyLinkChecks("second", createMockLinkChecks({
      checks: createMockChecksStatus({ failing: 1 }, NOW),
    })));
    expect(useWorkspaceStore.getState().linkChecks.second?.[42]?.checks.aggregate).toBe("failing");

    expect(checkoutLabelCalls.get("first")).toBe(before.get("first"));
    expect(checkoutLabelCalls.get("second")).toBe(before.get("second"));
  });

  it("re-renders no other project header when one project's thread changes", () => {
    useSidebarUiStore.setState({ expandedProjects: new Set(["ws-1", "ws-2"]) });
    useWorkspaceStore.setState({
      workspaces: [WORKSPACE, SECOND_WORKSPACE],
      threads: [threadAt("first", 1), threadAt("second", 2, { workspace_id: "ws-2" })],
      activeWorkspaceId: "ws-1",
      activeThreadId: null,
    });
    render(<Harness />);
    const before = projectIconCalls.get("ws-1");
    expect(before).toBeGreaterThan(0);

    act(() => useWorkspaceStore.setState((state) => ({ threads: [...state.threads, threadAt("third", 3, { workspace_id: "ws-2" })] })));

    expect(renderedThreadIds()).toContain("third");
    expect(projectIconCalls.get("ws-1")).toBe(before);
  });

  it("publishes rows only when a row's key or height changes, while selecting still reveals the thread", () => {
    const threads = Array.from({ length: PROJECT_ROW_CAP + 2 }, (_, index) => threadAt(`t${index}`, index + 1));
    seed(threads);
    render(<Harness />);
    FakeVirtualViewport.published.length = 0;
    const viewport = FakeVirtualViewport.latest!;
    viewport.moves.length = 0;

    // The oldest thread lands past the cap: the Show more count changes but no row appears, so the
    // list holds the same keys and heights. Selecting a row in the same update still reveals it.
    act(() => useWorkspaceStore.setState((state) => ({ threads: [...state.threads, threadAt("t-oldest", 500)], activeThreadId: "t1" })));
    expect(screen.getByRole("button", { name: "Show more (3)" })).toBeInTheDocument();
    expect(FakeVirtualViewport.published).toHaveLength(0);
    expect(viewport.moves.at(-1)?.position).toEqual({ kind: "target", key: "thread:t1", align: "center" });

    fireEvent.click(screen.getByRole("button", { name: "Show more (3)" }));
    expect(FakeVirtualViewport.published).toHaveLength(1);
    expect(FakeVirtualViewport.published[0]).toContain("thread:t-oldest");
  });

});

describe("SidebarList Threads view", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    localStorage.clear();
    FakeVirtualViewport.published.length = 0;
    FakeVirtualViewport.flips.length = 0;
    useSidebarUiStore.setState({ view: "projects", scope: "active", expandedProjects: new Set(["ws-1", "ws-2"]), showMore: new Set() });
    useWorkspaceStore.setState({
      workspaces: [WORKSPACE, SECOND_WORKSPACE],
      threads: [threadAt("a-old", 50), threadAt("b-new", 1, { workspace_id: "ws-2" }), threadAt("a-new", 5), threadAt("b-old", 70, { workspace_id: "ws-2" })],
      activeWorkspaceId: "ws-1",
      activeThreadId: null,
      // The list under test is fed from the seeded store; a real load would replace it.
      loadWorkspaces: vi.fn().mockResolvedValue(undefined),
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    localStorage.clear();
    useWorkspaceStore.setState({ workspaces: [], threads: [], activeThreadId: null, activeWorkspaceId: null });
  });

  it("shows one flat list across projects in activity order without a FLIP", () => {
    render(<ProjectSidebar />);
    expect(renderedThreadIds()).toEqual(["a-new", "a-old", "b-new", "b-old"]);
    const flipsBefore = FakeVirtualViewport.flips.length;

    chooseView("Threads");

    expect(renderedThreadIds()).toEqual(["b-new", "a-new", "a-old", "b-old"]);
    expect(screen.queryByTestId("project-row-ws-1")).toBeNull();
    expect(within(document.querySelector<HTMLElement>("[data-thread-id='b-new']")!).getByText("Beta")).toBeVisible();
    expect(FakeVirtualViewport.flips.slice(flipsBefore)).not.toContain(true);
  });

  it("keeps the Threads view across a remount from persisted state", async () => {
    const first = render(<ProjectSidebar />);
    chooseView("Threads");
    first.unmount();
    const stored = localStorage.getItem("mcode-sidebar-ui");

    // A fresh window starts from defaults and reads only what was written to storage.
    useSidebarUiStore.setState({ view: "projects" });
    localStorage.setItem("mcode-sidebar-ui", stored ?? "");
    await act(() => useSidebarUiStore.persist.rehydrate());
    render(<ProjectSidebar />);

    expect(screen.getByRole("button", { name: "Threads" })).toBeVisible();
    expect(renderedThreadIds()).toEqual(["b-new", "a-new", "a-old", "b-old"]);
  });
});

describe("SidebarList frozen order", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    FakeVirtualViewport.published.length = 0;
    FakeVirtualViewport.flips.length = 0;
    useSidebarUiStore.setState({ view: "projects", scope: "active", expandedProjects: new Set(["ws-1"]), showMore: new Set(), frozen: null });
    useWorkspaceStore.setState({
      workspaces: [WORKSPACE],
      threads: [threadAt("a", 1), threadAt("b", 5), threadAt("c", 10)],
      activeWorkspaceId: "ws-1",
      activeThreadId: null,
      loadWorkspaces: vi.fn().mockResolvedValue(undefined),
    });
  });

  afterEach(() => {
    cleanup();
    stopPushListeners();
    vi.useRealTimers();
    useSidebarUiStore.setState({ frozen: null });
    useWorkspaceStore.setState({ workspaces: [], threads: [], activeThreadId: null, activeWorkspaceId: null });
  });

  function list(): HTMLElement {
    return screen.getByTestId("thread-list").parentElement!;
  }

  function flipWhenPublished(order: string[]): boolean | undefined {
    const keys = order.map((id) => `thread:${id}`);
    const index = FakeVirtualViewport.published.findIndex((ids) => ids.filter((id) => id.startsWith("thread:")).join() === keys.join());
    return index < 0 ? undefined : FakeVirtualViewport.flips[index];
  }

  it("holds the order under the pointer and slides the rows on leave", () => {
    render(<ProjectSidebar />);
    startPushListeners();
    fireEvent.pointerEnter(list());

    act(() => pushEmitter.emit("thread.activity", { threadId: "c", at: new Date(NOW).toISOString() }));
    expect(renderedThreadIds()).toEqual(["a", "b", "c"]);

    fireEvent.pointerLeave(list());

    expect(renderedThreadIds()).toEqual(["c", "a", "b"]);
    expect(flipWhenPublished(["c", "a", "b"])).toBe(true);
  });

  function rowButton(id: string): HTMLElement {
    return within(document.querySelector<HTMLElement>(`[data-thread-id='${id}']`)!).getByRole("button", { name: new RegExp(`^Title ${id}`) });
  }

  it("holds the order while keyboard focus is in the list and reorders once focus leaves", () => {
    render(<><ProjectSidebar /><button type="button">outside</button></>);
    startPushListeners();
    act(() => rowButton("b").focus());

    act(() => pushEmitter.emit("thread.activity", { threadId: "c", at: new Date(NOW).toISOString() }));
    expect(renderedThreadIds()).toEqual(["a", "b", "c"]);

    act(() => screen.getByRole("button", { name: "outside" }).focus());

    expect(renderedThreadIds()).toEqual(["c", "a", "b"]);
  });

  it("keeps holding when the pointer leaves while focus stays in the list", () => {
    render(<ProjectSidebar />);
    startPushListeners();
    fireEvent.pointerEnter(list());
    act(() => rowButton("b").focus());

    act(() => pushEmitter.emit("thread.activity", { threadId: "c", at: new Date(NOW).toISOString() }));
    fireEvent.pointerLeave(list());

    expect(renderedThreadIds()).toEqual(["a", "b", "c"]);
  });

  it("does not hold the order for a row a click focused once the pointer leaves", () => {
    render(<ProjectSidebar />);
    startPushListeners();
    fireEvent.pointerEnter(list());
    fireEvent.pointerDown(rowButton("b"));
    act(() => rowButton("b").focus());

    act(() => pushEmitter.emit("thread.activity", { threadId: "c", at: new Date(NOW).toISOString() }));
    fireEvent.pointerLeave(list());

    expect(renderedThreadIds()).toEqual(["c", "a", "b"]);
  });

  it("reorders a reconnect hydration without a FLIP", () => {
    render(<ProjectSidebar />);

    act(() => useWorkspaceStore.setState((state) => ({
      threads: state.threads.map((thread) => (thread.id === "c" ? { ...thread, last_activity_at: new Date(NOW).toISOString() } : thread)),
      threadSnapshotEpoch: state.threadSnapshotEpoch + 1,
    })));

    expect(renderedThreadIds()).toEqual(["c", "a", "b"]);
    expect(flipWhenPublished(["c", "a", "b"])).toBe(false);
  });
});
