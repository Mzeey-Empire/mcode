import { createMockThread, createMockWorkspace } from "@mcode/contracts/testing";
import { getDefaultSettings, type Settings } from "@mcode/contracts/models/settings";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { useDiffStore } from "@/stores/diffStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { MarkdownContent } from "../MarkdownContent";

const openUrlInPreview = vi.hoisted(() => vi.fn());
vi.mock("@/features/preview/navigation/open-url-in-preview", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/preview/navigation/open-url-in-preview")>()),
  openUrlInPreview,
}));

vi.mock("../CodeBlock", () => ({ CodeBlock: ({ code }: { code: string }) => <pre>{code}</pre> }));
vi.mock("../MermaidBlock", () => ({ default: ({ code }: { code: string }) => <div>{code}</div> }));

const PR_URL = "https://github.com/Acme/App/pull/12";
const WEB_URL = "https://example.com/docs";

let openExternalUrl: ReturnType<typeof vi.fn>;

function chooseLinks(links: Partial<{ [K in keyof Settings["links"]]: Partial<Settings["links"][K]> }>): void {
  const defaults = getDefaultSettings();
  useSettingsStore.setState({
    settings: {
      ...defaults,
      links: {
        pullRequest: { ...defaults.links.pullRequest, ...links.pullRequest },
        web: { ...defaults.links.web, ...links.web },
      },
    },
  });
}

function prTabOpen(): boolean {
  return useDiffStore.getState().getRightPanel("ws-1", "t1").activeTabId === "pull-request:acme/app#12";
}

beforeEach(() => {
  openUrlInPreview.mockClear();
  openExternalUrl = vi.fn();
  window.desktopBridge = { openExternalUrl, preview: {} } as unknown as typeof window.desktopBridge;
  useDiffStore.setState({ rightPanelByThread: {}, rightPanelFallbackByWorkspace: {} });
  useWorkspaceStore.setState({
    workspaces: [createMockWorkspace({ id: "ws-1" })],
    threads: [createMockThread({ id: "t1", workspace_id: "ws-1" })],
    activeWorkspaceId: "ws-1",
    activeThreadId: "t1",
  });
  chooseLinks({});
});

afterEach(() => {
  cleanup();
  delete (window as unknown as Record<string, unknown>).desktopBridge;
  vi.unstubAllGlobals();
});

describe("a link in a chat message", () => {
  it("opens a pull request in the right panel on a plain click, by default", () => {
    render(<MarkdownContent content={`[the PR](${PR_URL})`} />);

    fireEvent.click(screen.getByText("the PR"));

    expect(prTabOpen()).toBe(true);
    expect(openExternalUrl).not.toHaveBeenCalled();
  });

  it("opens a pull request on GitHub in the in-app Browser on Ctrl+click, by default", () => {
    render(<MarkdownContent content={`[the PR](${PR_URL})`} />);

    fireEvent.click(screen.getByText("the PR"), { ctrlKey: true });

    expect(openUrlInPreview).toHaveBeenCalledWith({ url: PR_URL, threadId: "t1" });
    expect(prTabOpen()).toBe(false);
  });

  it("opens any other web link in the system browser on a plain click, by default", () => {
    render(<MarkdownContent content={`[docs](${WEB_URL})`} />);

    fireEvent.click(screen.getByText("docs"));

    expect(openExternalUrl).toHaveBeenCalledWith(WEB_URL);
    expect(openUrlInPreview).not.toHaveBeenCalled();
  });

  it("opens any other web link in the in-app Browser on Cmd+click, by default", () => {
    render(<MarkdownContent content={`[docs](${WEB_URL})`} />);

    fireEvent.click(screen.getByText("docs"), { metaKey: true });

    expect(openUrlInPreview).toHaveBeenCalledWith({ url: WEB_URL, threadId: "t1" });
    expect(openExternalUrl).not.toHaveBeenCalled();
  });

  it("follows the Links settings when they change", () => {
    chooseLinks({ pullRequest: { click: "system" }, web: { click: "browser" } });
    render(<MarkdownContent content={`[the PR](${PR_URL}) and [docs](${WEB_URL})`} />);

    fireEvent.click(screen.getByText("the PR"));
    fireEvent.click(screen.getByText("docs"));

    expect(openExternalUrl).toHaveBeenCalledWith(PR_URL);
    expect(openUrlInPreview).toHaveBeenCalledWith({ url: WEB_URL, threadId: "t1" });
  });

  it("follows the rule for a bare URL in inline code too", () => {
    render(<MarkdownContent content={`See \`${PR_URL}\``} />);

    fireEvent.click(screen.getByRole("link"));

    expect(prTabOpen()).toBe(true);
  });

  it("does not open a javascript: link", () => {
    render(<MarkdownContent content="[bad](javascript:alert(1))" />);

    fireEvent.click(screen.getByText("bad"));

    expect(openExternalUrl).not.toHaveBeenCalled();
    expect(openUrlInPreview).not.toHaveBeenCalled();
  });
});

describe("the link tooltip on the desktop app", () => {
  it("names where Ctrl+click goes, from the setting", async () => {
    chooseLinks({ web: { modifiedClick: "system" } });
    render(<MarkdownContent content={`[docs](${WEB_URL})`} />);

    fireEvent.focus(screen.getByText("docs").closest("a")!);

    expect(await screen.findByText(/to open in the system browser$/)).toBeInTheDocument();
  });
});

describe("the link tooltip in the web app", () => {
  it("says nothing for a link whose Ctrl+click is also a new browser tab", () => {
    delete (window as unknown as Record<string, unknown>).desktopBridge;
    render(<MarkdownContent content={`[docs](${WEB_URL})`} />);

    fireEvent.focus(screen.getByText("docs").closest("a")!);

    expect(screen.queryByText(/to open in/)).not.toBeInTheDocument();
  });
});
