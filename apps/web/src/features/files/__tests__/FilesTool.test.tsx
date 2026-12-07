import { mockTransport } from "@/__tests__/mocks/transport";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { FileReadResult, WorkspaceFileChanges } from "@mcode/contracts/models/workspace-file";
import { pushEmitter } from "@/transport";
import { FilesTool } from "../FilesTool";
import { getFilesScope, useFilesTabsStore } from "../filesTabsStore";
import { useConnectionStore } from "@/stores/connectionStore";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { createMockWorkspace } from "@mcode/contracts/testing";
import { clearIconCache, resolveIcon } from "@/lib/material-icons";

const transport = {
  listWorkspaceFiles: vi.mocked(mockTransport.listWorkspaceFiles),
  getWorkspaceFileChanges: vi.mocked(mockTransport.getWorkspaceFileChanges),
  readFileContent: vi.mocked(mockTransport.readFileContent),
  getFileChangedLines: vi.mocked(mockTransport.getFileChangedLines),
  refreshWorkspaceFiles: vi.mocked(mockTransport.refreshWorkspaceFiles),
};

vi.mock("@/transport", async () => ({ ...(await vi.importActual("@/transport")), getTransport: () => mockTransport }));

beforeEach(() => {
  vi.mocked(mockTransport.listWorkspaceFiles).mockReset();
  vi.mocked(mockTransport.getWorkspaceFileChanges).mockReset();
  vi.mocked(mockTransport.readFileContent).mockReset();
  vi.mocked(mockTransport.getFileChangedLines).mockReset();
  vi.mocked(mockTransport.refreshWorkspaceFiles).mockReset();
});
vi.mock("@/hooks/useOpenInApps", () => ({ useOpenInApps: () => [] }));
// jsdom has no layout, so render every virtual row.
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count, estimateSize }: { count: number; estimateSize: () => number }) => ({
    getTotalSize: () => count * estimateSize(),
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({ key: index, index, start: index * estimateSize(), size: estimateSize() })),
    scrollToIndex: vi.fn(),
    measureElement: vi.fn(),
  }),
}));

const WORKSPACE = "ws-1";
const PATHS = ["src/a.ts", "src/b.ts", "README.md"];
const NO_CHANGES: WorkspaceFileChanges = { git: true, truncated: false, entries: [] };

function textFile(path: string): Extract<FileReadResult, { kind: "text" }> {
  return { kind: "text", path, size: 20, encoding: "utf-8", content: "one\ntwo\nthree" };
}

function setBodyWidth(width: number) {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(DOMRect.fromRect({ width, height: 600 }));
}

/**
 * File icons resolve a tick after the row mounts, so a test that ends first sees the update land
 * outside act(). Wait until every icon has swapped its placeholder for the fetched image.
 */
async function fileIconsLoaded() {
  await screen.findAllByTestId("file-type-icon-image");
  await waitFor(() => expect(screen.queryAllByTestId("file-type-icon-lucide")).toHaveLength(0));
}

function renderTool() {
  return render(<FilesTool workspaceId={WORKSPACE} threadId={null} scopeId={WORKSPACE} />);
}

// Fetch each icon once, from a stubbed CDN, before any test renders. The icon cache outlives a test,
// so the first test to meet an icon used to wait on the real network, and its icon update could
// land after that test had ended. With the cache warm, every later icon resolves from memory.
beforeAll(async () => {
  clearIconCache();
  globalThis.URL.createObjectURL = vi.fn().mockReturnValue("blob:file-icon");
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: true,
      blob: () => Promise.resolve(new Blob(["<svg/>"], { type: "image/svg+xml" })),
    }),
  );
  try {
    await Promise.all(
      PATHS.flatMap((path) =>
        (["dark", "light"] as const).map((appearance) => resolveIcon(path.split("/").pop()!, appearance)),
      ),
    );
  } finally {
    vi.unstubAllGlobals();
  }
});

beforeEach(() => {
  useConnectionStore.getState().setStatus("connected");
  useFilesTabsStore.setState({ scopes: {} });
  transport.listWorkspaceFiles.mockResolvedValue({ paths: PATHS, truncated: false });
  transport.getWorkspaceFileChanges.mockResolvedValue(NO_CHANGES);
  transport.readFileContent.mockImplementation((_ws: string, path: string) => Promise.resolve(textFile(path)));
  transport.getFileChangedLines.mockResolvedValue(null);
  transport.refreshWorkspaceFiles.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("FilesTool layout", () => {
  it("docks the tree beside the code at 900px", async () => {
    setBodyWidth(900);
    useFilesTabsStore.getState().openFile(WORKSPACE, "src/a.ts");
    renderTool();
    await screen.findByTestId("code-file-view");
    expect(screen.getByTestId("files-docked-tree")).toBeTruthy();
  });

  it("shows the tree as the body at 536px and swaps to the file when one opens", async () => {
    setBodyWidth(536);
    renderTool();
    await screen.findByTestId("files-tree-body");
    fireEvent.click(await screen.findByRole("treeitem", { name: /README\.md/ }));
    await screen.findByTestId("markdown-file-view");
    expect(screen.queryByTestId("files-docked-tree")).toBeNull();
    expect(screen.queryByTestId("files-tree-body")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Show files tree" }));
    expect(screen.getByTestId("files-tree-body")).toBeTruthy();
    expect(screen.queryByTestId("markdown-file-view")).toBeNull();
    await fileIconsLoaded();
  });

  it("shows the tree after the last tab closes", async () => {
    setBodyWidth(536);
    useFilesTabsStore.getState().openFile(WORKSPACE, "src/a.ts");
    useFilesTabsStore.getState().setTreeOpen(WORKSPACE, false);
    renderTool();
    await screen.findByTestId("code-file-view");
    await act(async () => useFilesTabsStore.getState().closeFile(WORKSPACE, "src/a.ts"));
    expect(screen.getByTestId("files-tree-body")).toBeTruthy();
  });
});

describe("FilesTool freshness", () => {
  it("loads the tree once the connection comes back instead of keeping the drop error", async () => {
    setBodyWidth(536);
    // The real transport rejects requests still in flight when the socket closes, then reconnects.
    let dropInFlight: (error: Error) => void = () => {};
    transport.listWorkspaceFiles.mockImplementationOnce(
      () => new Promise((_resolve, reject) => { dropInFlight = reject; }),
    );
    renderTool();
    await waitFor(() => expect(transport.listWorkspaceFiles).toHaveBeenCalledTimes(1));
    await act(async () => {
      useConnectionStore.getState().setStatus("reconnecting");
      dropInFlight(new Error("WebSocket disconnected"));
    });

    act(() => useConnectionStore.getState().setStatus("connected"));

    expect(await screen.findByRole("treeitem", { name: /README\.md/ })).toBeTruthy();
    expect(screen.queryByText("WebSocket disconnected")).toBeNull();
  });

  it("refreshes marks and changed-line bars on files.changed", async () => {
    setBodyWidth(900);
    useFilesTabsStore.getState().openFile(WORKSPACE, "src/a.ts");
    useFilesTabsStore.getState().toggleFolder(WORKSPACE, "src");
    renderTool();
    const view = await screen.findByTestId("code-file-view");
    await waitFor(() => expect(transport.getWorkspaceFileChanges).toHaveBeenCalled());
    expect(view.querySelector("[data-changed]")).toBeNull();
    expect(screen.queryByLabelText("Modified")).toBeNull();

    transport.getWorkspaceFileChanges.mockResolvedValue({ ...NO_CHANGES, entries: [{ path: "src/a.ts", mark: "M" }] });
    transport.getFileChangedLines.mockResolvedValue([[2, 2]]);
    act(() => pushEmitter.emit("files.changed", { workspaceId: WORKSPACE, changedPaths: ["src/a.ts"] }));

    await waitFor(() => expect(screen.getByTestId("code-file-view").querySelector('[data-line="2"]')?.hasAttribute("data-changed")).toBe(true));
    expect(screen.getByTestId("code-file-view").querySelector('[data-line="1"]')?.hasAttribute("data-changed")).toBe(false);
    const tree = screen.getByTestId("files-docked-tree");
    await waitFor(() => expect(within(tree).getByLabelText("Modified")).toBeTruthy());
  });

  it("shows the file text while git is still computing its changed lines", async () => {
    setBodyWidth(900);
    let answer: (lines: [number, number][]) => void = () => {};
    transport.getFileChangedLines.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    useFilesTabsStore.getState().openFile(WORKSPACE, "src/a.ts");
    renderTool();

    const view = await screen.findByTestId("code-file-view");
    expect(view.querySelectorAll("[data-line]")).toHaveLength(3);
    expect(view.querySelector("[data-changed]")).toBeNull();

    await act(async () => answer([[2, 2]]));
    await waitFor(() => expect(view.querySelector('[data-line="2"]')?.hasAttribute("data-changed")).toBe(true));
  });

  it("keeps the last changed-line bars when a refresh fails", async () => {
    setBodyWidth(900);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    transport.getFileChangedLines.mockResolvedValue([[2, 2]]);
    useFilesTabsStore.getState().openFile(WORKSPACE, "src/a.ts");
    renderTool();
    const view = await screen.findByTestId("code-file-view");
    await waitFor(() => expect(view.querySelector('[data-line="2"]')?.hasAttribute("data-changed")).toBe(true));

    transport.getFileChangedLines.mockRejectedValue(new Error("git failed"));
    act(() => pushEmitter.emit("files.changed", { workspaceId: WORKSPACE, changedPaths: ["src/a.ts"] }));

    await waitFor(() => expect(error).toHaveBeenCalledWith("[files] Failed to load changed lines", expect.any(Error)));
    expect(screen.getByTestId("code-file-view").querySelector('[data-line="2"]')?.hasAttribute("data-changed")).toBe(true);
  });

  describe("when changed-line answers arrive out of order", () => {
    /** Each getFileChangedLines call waits for the test to answer it. */
    function holdChangedLines() {
      const answers: ((lines: [number, number][]) => void)[] = [];
      transport.getFileChangedLines.mockImplementation(() => new Promise((resolve) => { answers.push(resolve); }));
      return answers;
    }
    const isChanged = (line: number) =>
      screen.getByTestId("code-file-view").querySelector(`[data-line="${line}"]`)?.hasAttribute("data-changed");

    it("keeps the bars of the newest request when an older one answers last", async () => {
      setBodyWidth(900);
      const answers = holdChangedLines();
      useFilesTabsStore.getState().openFile(WORKSPACE, "src/a.ts");
      renderTool();
      await screen.findByTestId("code-file-view");
      await waitFor(() => expect(answers).toHaveLength(1));
      act(() => pushEmitter.emit("files.changed", { workspaceId: WORKSPACE, changedPaths: ["src/a.ts"] }));
      await waitFor(() => expect(answers).toHaveLength(2));

      await act(async () => answers[1]!([[2, 2]]));
      await act(async () => answers[0]!([[1, 1]]));

      expect(isChanged(2)).toBe(true);
      expect(isChanged(1)).toBe(false);
    });

    it("drops the answer of a request made before the path was closed and reopened", async () => {
      setBodyWidth(900);
      const answers = holdChangedLines();
      useFilesTabsStore.getState().openFile(WORKSPACE, "src/a.ts");
      renderTool();
      await screen.findByTestId("code-file-view");
      await waitFor(() => expect(answers).toHaveLength(1));
      await act(async () => useFilesTabsStore.getState().closeFile(WORKSPACE, "src/a.ts"));
      await act(async () => useFilesTabsStore.getState().openFile(WORKSPACE, "src/a.ts"));
      await screen.findByTestId("code-file-view");
      await waitFor(() => expect(answers).toHaveLength(2));

      await act(async () => answers[1]!([[2, 2]]));
      await act(async () => answers[0]!([[1, 1]]));

      expect(isChanged(2)).toBe(true);
      expect(isChanged(1)).toBe(false);
    });
  });

  it("caps the tree drag at the widest width that still docks", async () => {
    setBodyWidth(900);
    useFilesTabsStore.getState().openFile(WORKSPACE, "src/a.ts");
    renderTool();
    await screen.findByTestId("code-file-view");
    await fileIconsLoaded();
    const separator = screen.getByRole("separator", { name: "Resize files tree" });
    separator.setPointerCapture = vi.fn();
    fireEvent.pointerDown(separator, { clientX: 300, pointerId: 1 });
    fireEvent.pointerMove(separator, { clientX: 700, pointerId: 1 });
    expect(getFilesScope(WORKSPACE).treeWidth).toBe(380);
    expect(screen.getByTestId("files-docked-tree")).toBeTruthy();
  });

  it("numbers a file that ends in a newline without a phantom last line", async () => {
    setBodyWidth(900);
    transport.readFileContent.mockResolvedValue({ ...textFile("src/a.ts"), content: "one\ntwo\n" });
    useFilesTabsStore.getState().openFile(WORKSPACE, "src/a.ts");
    renderTool();
    const view = await screen.findByTestId("code-file-view");
    expect(view.querySelectorAll("[data-line]")).toHaveLength(2);
  });

  it("ignores files.changed for another workspace", async () => {
    setBodyWidth(900);
    useFilesTabsStore.getState().openFile(WORKSPACE, "src/a.ts");
    renderTool();
    await screen.findByTestId("code-file-view");
    const reads = transport.readFileContent.mock.calls.length;
    act(() => pushEmitter.emit("files.changed", { workspaceId: "other", changedPaths: ["src/a.ts"] }));
    expect(transport.readFileContent.mock.calls.length).toBe(reads);
  });
});

describe("FilesTool header", () => {
  afterEach(() => {
    cleanup();
    useWorkspaceStore.setState({ workspaces: [] });
  });

  it("names the checkout the tree lists, with or without a file showing", async () => {
    useWorkspaceStore.setState({ workspaces: [createMockWorkspace({ id: WORKSPACE, path: "/repos/fixture-repo" })] });
    setBodyWidth(536);
    renderTool();
    await screen.findByTestId("files-tree-body");
    expect(screen.getByTestId("files-checkout-name")).toHaveTextContent("fixture-repo");

    fireEvent.click(await screen.findByRole("treeitem", { name: /README\.md/ }));
    await screen.findByTestId("files-path-pill");
    expect(screen.getByTestId("files-checkout-name")).toHaveTextContent("fixture-repo");
  });

  it("names the tool in row 1 until a file opens, then shows the file tabs", async () => {
    setBodyWidth(536);
    renderTool();
    await screen.findByTestId("files-tree-body");
    expect(screen.getByTestId("panel-title")).toHaveTextContent("Files");
    expect(screen.queryByRole("tablist", { name: "Open files" })).toBeNull();
    expect(screen.getAllByRole("button", { name: /Go to file/ })).toHaveLength(1);

    fireEvent.click(await screen.findByRole("treeitem", { name: /README\.md/ }));
    const tabs = await screen.findByRole("tablist", { name: "Open files" });
    expect(within(tabs).getByRole("button", { name: "Close README.md" })).toBeTruthy();
    expect(screen.queryByTestId("panel-title")).toBeNull();
  });

  it("offers Find in file only once a file shows", async () => {
    setBodyWidth(536);
    renderTool();
    await screen.findByTestId("files-tree-body");
    expect(screen.queryByRole("button", { name: "Find in file" })).toBeNull();

    fireEvent.click(await screen.findByRole("treeitem", { name: /README\.md/ }));
    expect(await screen.findByRole("button", { name: "Find in file" })).toBeInTheDocument();
  });
});

describe("FilesTool Go to file", () => {
  it("opens beside the active tab without switching on Ctrl+Enter", async () => {
    setBodyWidth(900);
    useFilesTabsStore.getState().openFile(WORKSPACE, "src/a.ts");
    renderTool();
    await screen.findByTestId("code-file-view");
    act(() => useFilesTabsStore.getState().setGoToFileOpen(WORKSPACE, true));
    const input = await screen.findByRole("textbox", { name: "Go to file" });
    await waitFor(() => expect(screen.getAllByRole("option").length).toBeGreaterThan(0));
    fireEvent.change(input, { target: { value: "b.ts" } });
    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    });

    const scope = getFilesScope(WORKSPACE);
    expect(scope.openPaths).toEqual(["src/a.ts", "src/b.ts"]);
    expect(scope.activePath).toBe("src/a.ts");
    expect(screen.queryByRole("dialog", { name: "Go to file" })).toBeNull();
  });

  it("opens and activates on Enter", async () => {
    setBodyWidth(900);
    useFilesTabsStore.getState().openFile(WORKSPACE, "src/a.ts");
    renderTool();
    await screen.findByTestId("code-file-view");
    act(() => useFilesTabsStore.getState().setGoToFileOpen(WORKSPACE, true));
    const input = await screen.findByRole("textbox", { name: "Go to file" });
    await waitFor(() => expect(screen.getAllByRole("option").length).toBeGreaterThan(0));
    fireEvent.change(input, { target: { value: "b.ts" } });
    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter" });
    });
    expect(getFilesScope(WORKSPACE).activePath).toBe("src/b.ts");
  });
});

describe("FilesTool markdown", () => {
  it("renders README.md as markdown and opens a linked project file as a tab", async () => {
    setBodyWidth(900);
    transport.readFileContent.mockImplementation((_ws: string, path: string) =>
      Promise.resolve(path === "README.md" ? { ...textFile(path), content: "# Readme\n\nSee [b](src/b.ts)." } : textFile(path)),
    );
    useFilesTabsStore.getState().openFile(WORKSPACE, "README.md");
    renderTool();
    await waitFor(() => expect(screen.getByTestId("files-docked-tree")).toBeTruthy());
    // The first render pays for the lazy react-markdown import, which can exceed the 1s default on a cold cache.
    const link = await screen.findByRole("link", { name: "b" }, { timeout: 5000 });
    await act(async () => {
      fireEvent.click(link);
    });
    const scope = getFilesScope(WORKSPACE);
    expect(scope.openPaths).toEqual(["README.md", "src/b.ts"]);
    expect(scope.activePath).toBe("src/b.ts");
  });

  it("enables Find only once markdown shows as source, and highlights matches there", async () => {
    setBodyWidth(900);
    transport.readFileContent.mockImplementation((_ws: string, path: string) =>
      Promise.resolve({ ...textFile(path), content: "# Readme\n\nneedle in a haystack" }),
    );
    useFilesTabsStore.getState().openFile(WORKSPACE, "README.md");
    renderTool();
    await screen.findByTestId("markdown-file-view", undefined, { timeout: 5000 });
    const findButton = screen.getByRole("button", { name: "Find in file" }) as HTMLButtonElement;
    expect(findButton.disabled).toBe(true);

    act(() => {
      useFilesTabsStore.getState().setViewMode(WORKSPACE, "README.md", "source");
      useFilesTabsStore.getState().setFindOpen(WORKSPACE, true);
    });
    expect(((await screen.findByRole("button", { name: "Find in file" })) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.change(await screen.findByRole("textbox", { name: /find/i }), { target: { value: "needle" } });
    await waitFor(() => expect(document.querySelector("[data-find-match]")?.textContent).toBe("needle"));
  });
});
