import { createMockThread, createMockWorkspace } from "@mcode/contracts/testing";
import { getDefaultSettings } from "@mcode/contracts/models/settings";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseDiffLines } from "@/lib/diff-parser";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { useDiffStore } from "@/stores/diffStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { DiffPreview } from "../DiffPreview";

const openUrlInPreview = vi.hoisted(() => vi.fn());
vi.mock("@/features/preview/navigation/open-url-in-preview", () => ({ openUrlInPreview }));

function patchOf(line: string): string {
  return ["@@ -0,0 +1,1 @@", `+${line}`].join("\n");
}

let openExternalUrl: ReturnType<typeof vi.fn>;

beforeEach(() => {
  openUrlInPreview.mockClear();
  openExternalUrl = vi.fn();
  window.desktopBridge = { openExternalUrl, preview: {} } as unknown as typeof window.desktopBridge;
  useSettingsStore.setState({ settings: getDefaultSettings() });
  useDiffStore.setState({ rightPanelByThread: {}, rightPanelFallbackByWorkspace: {} });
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
});

describe("a link in a Review markdown preview", () => {
  it("opens a web link in the system browser on a plain click, by default", async () => {
    render(<DiffPreview lines={parseDiffLines(patchOf("[docs](https://example.com/docs)"))} threadId="t1" />);

    fireEvent.click(await screen.findByRole("link", { name: "docs" }));

    expect(openExternalUrl).toHaveBeenCalledWith("https://example.com/docs");
  });

  it("opens a web link in the in-app Browser on Ctrl+click, by default", async () => {
    render(<DiffPreview lines={parseDiffLines(patchOf("[docs](https://example.com/docs)"))} threadId="t1" />);

    fireEvent.click(await screen.findByRole("link", { name: "docs" }), { ctrlKey: true });

    expect(openUrlInPreview).toHaveBeenCalledWith({ url: "https://example.com/docs", threadId: "t1" });
  });

  it("opens a pull request link in the right panel on a plain click", async () => {
    render(<DiffPreview lines={parseDiffLines(patchOf("[the PR](https://github.com/acme/app/pull/12)"))} threadId="t1" />);

    fireEvent.click(await screen.findByRole("link", { name: "the PR" }));

    expect(useDiffStore.getState().getRightPanel("ws-1", "t1").activeTabId).toBe("pull-request:acme/app#12");
  });

  it("opens the system browser for a link when the Review has no thread", async () => {
    render(<DiffPreview lines={parseDiffLines(patchOf("[the PR](https://github.com/acme/app/pull/12)"))} />);

    fireEvent.click(await screen.findByRole("link", { name: "the PR" }));

    expect(openExternalUrl).toHaveBeenCalledWith("https://github.com/acme/app/pull/12");
  });
});
