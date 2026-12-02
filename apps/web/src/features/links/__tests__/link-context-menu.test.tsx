import { createMockThread, createMockWorkspace } from "@mcode/contracts/testing";
import { getDefaultSettings } from "@mcode/contracts/models/settings";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MarkdownContent } from "@/components/chat/MarkdownContent";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { useDiffStore } from "@/stores/diffStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useToastStore } from "@/stores/toastStore";

const openUrlInPreview = vi.hoisted(() => vi.fn());
vi.mock("@/features/preview/navigation/open-url-in-preview", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/preview/navigation/open-url-in-preview")>()),
  openUrlInPreview,
}));
vi.mock("@/components/chat/CodeBlock", () => ({ CodeBlock: ({ code }: { code: string }) => <pre>{code}</pre> }));
vi.mock("@/components/chat/MermaidBlock", () => ({ default: ({ code }: { code: string }) => <div>{code}</div> }));

const PR_URL = "https://github.com/Acme/App/pull/12";
const WEB_URL = "https://example.com/docs";

let openExternalUrl: ReturnType<typeof vi.fn>;

function openMenuOn(label: string): HTMLElement {
  fireEvent.contextMenu(screen.getByText(label));
  return screen.getByRole("menu");
}

function rowNames(menu: HTMLElement): string[] {
  return within(menu).getAllByRole("menuitem").map((row) => row.textContent ?? "");
}

beforeEach(() => {
  openUrlInPreview.mockClear();
  openExternalUrl = vi.fn();
  window.desktopBridge = { openExternalUrl, preview: {} } as unknown as typeof window.desktopBridge;
  useSettingsStore.setState({ settings: getDefaultSettings() });
  useDiffStore.setState({ rightPanelByThread: {}, rightPanelFallbackByWorkspace: {} });
  useToastStore.setState({ toasts: [] });
  useWorkspaceStore.setState({
    workspaces: [createMockWorkspace({ id: "ws-1" })],
    threads: [createMockThread({ id: "t1", workspace_id: "ws-1" })],
    activeWorkspaceId: "ws-1",
    activeThreadId: "t1",
  });
});

afterEach(() => {
  cleanup();
  delete (window as unknown as Record<string, unknown>).desktopBridge;
  vi.unstubAllGlobals();
});

describe("a web link's context menu", () => {
  it("lists every place a pull request link can open, then Copy link", () => {
    render(<MarkdownContent content={`[the PR](${PR_URL})`} />);

    const names = rowNames(openMenuOn("the PR"));

    expect(names.map((name) => name.replace(/Click|Ctrl|⌘|\+/g, ""))).toEqual([
      "Open in right panel",
      "Open in in-app Browser",
      "Open in system browser",
      "Copy link",
    ]);
  });

  it("lists the two places any other web link can open", () => {
    render(<MarkdownContent content={`[docs](${WEB_URL})`} />);

    const names = rowNames(openMenuOn("docs"));

    expect(names.map((name) => name.replace(/Click|Ctrl|⌘|\+/g, ""))).toEqual([
      "Open in in-app Browser",
      "Open in system browser",
      "Copy link",
    ]);
  });

  it("marks each place with the click that already opens a link there", () => {
    render(<MarkdownContent content={`[the PR](${PR_URL})`} />);

    const rows = within(openMenuOn("the PR")).getAllByRole("menuitem");

    expect(rows[0]).toHaveTextContent(/^Open in right panelClick$/);
    expect(rows[1]).toHaveTextContent(/^Open in in-app Browser(Ctrl\+|⌘)Click$/);
    expect(rows[2]).toHaveTextContent(/^Open in system browser$/);
  });

  it("marks a place both clicks open, and follows a changed setting", () => {
    useSettingsStore.setState({
      settings: { ...getDefaultSettings(), links: { pullRequest: { click: "system", modifiedClick: "system" }, web: { click: "browser", modifiedClick: "system" } } },
    });
    render(<MarkdownContent content={`[the PR](${PR_URL})`} />);

    const rows = within(openMenuOn("the PR")).getAllByRole("menuitem");

    expect(rows[0]).toHaveTextContent(/^Open in right panel$/);
    expect(rows[2].textContent).toMatch(/^Open in system browserClick(Ctrl\+|⌘)Click$/);
  });

  it("opens the link at the row that was chosen, and closes", () => {
    render(<MarkdownContent content={`[the PR](${PR_URL})`} />);
    const menu = openMenuOn("the PR");

    fireEvent.click(within(menu).getByRole("menuitem", { name: /Open in in-app Browser/ }));

    expect(openUrlInPreview).toHaveBeenCalledWith({ url: PR_URL, threadId: "t1" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("opens a pull request in the right panel from its row", () => {
    render(<MarkdownContent content={`[the PR](${PR_URL})`} />);

    fireEvent.click(within(openMenuOn("the PR")).getByRole("menuitem", { name: /Open in right panel/ }));

    expect(useDiffStore.getState().getRightPanel("ws-1", "t1").activeTabId).toBe("pull-request:acme/app#12");
  });

  it("copies the link from Copy link", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    render(<MarkdownContent content={`[docs](${WEB_URL})`} />);

    fireEvent.click(within(openMenuOn("docs")).getByRole("menuitem", { name: "Copy link" }));

    expect(writeText).toHaveBeenCalledWith(WEB_URL);
    await vi.waitFor(() => expect(useToastStore.getState().toasts.map((toast) => toast.title)).toEqual(["Link copied"]));
  });

  it("offers a new tab instead of the in-app Browser in the web app", () => {
    delete (window as unknown as Record<string, unknown>).desktopBridge;
    render(<MarkdownContent content={`[the PR](${PR_URL}) and [docs](${WEB_URL})`} />);

    expect(rowNames(openMenuOn("the PR")).map((name) => name.replace(/Click|Ctrl|⌘|\+/g, ""))).toEqual([
      "Open in right panel",
      "Open in new tab",
      "Copy link",
    ]);
    cleanup();
    render(<MarkdownContent content={`[docs](${WEB_URL})`} />);
    expect(rowNames(openMenuOn("docs")).map((name) => name.replace(/Click|Ctrl|⌘|\+/g, ""))).toEqual([
      "Open in new tab",
      "Copy link",
    ]);
  });

  it("opens a new tab from the web app's row", () => {
    delete (window as unknown as Record<string, unknown>).desktopBridge;
    const open = vi.fn();
    vi.stubGlobal("open", open);
    render(<MarkdownContent content={`[docs](${WEB_URL})`} />);

    fireEvent.click(within(openMenuOn("docs")).getByRole("menuitem", { name: /Open in new tab/ }));

    expect(open).toHaveBeenCalledWith(WEB_URL, "_blank", "noopener,noreferrer");
  });

  it("leaves a project-file link with the browser's own menu", () => {
    render(<MarkdownContent content="[readme](./README.md)" />);

    fireEvent.contextMenu(screen.getByText("readme"));

    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });
});
