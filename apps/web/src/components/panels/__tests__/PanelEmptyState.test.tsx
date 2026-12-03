/**
 * Behaviour tests for the right-panel empty-state tool list (issue #610):
 * scope-filtered rows, the Files coming-soon teaser, the absence of an add
 * control, and opening a tab by clicking its row.
 */
import { render, screen, fireEvent } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { PanelEmptyState } from "../PanelEmptyState";
import {
  loadKeybindings,
  clearKeybindings,
  getKeybindingForCommand,
  keybindingKeycaps,
} from "@/lib/keybinding-manager";
import { isMac } from "@/lib/platform";
import { shownTabTypes } from "@/lib/panel-tabs";
import { ShortcutCombo } from "@/components/ui/shortcut-keys";
import defaultKeybindings from "@/config/default-keybindings.json";

beforeEach(() => {
  clearKeybindings();
  loadKeybindings(defaultKeybindings);
});

describe("PanelEmptyState — scope filter", () => {
  it("threadless: shows Browser, Terminal, Files, and Review (dual-scope) but not Plan", () => {
    render(<PanelEmptyState scope="threadless" openTabs={[]} onOpen={vi.fn()} />);
    expect(screen.getByTestId("panel-card-preview")).toBeInTheDocument();
    expect(screen.getByTestId("panel-card-terminal")).toBeInTheDocument();
    expect(screen.getByTestId("panel-card-files")).toBeInTheDocument();
    // Review is dual-scope: its git working-tree views need no thread.
    expect(screen.getByTestId("panel-card-changes")).toBeInTheDocument();
    expect(screen.queryByTestId("panel-card-tasks")).not.toBeInTheDocument();
  });

  it("thread: also shows Plan", () => {
    render(<PanelEmptyState scope="thread" openTabs={[]} onOpen={vi.fn()} />);
    expect(screen.getByTestId("panel-card-changes")).toBeInTheDocument();
    expect(screen.getByTestId("panel-card-tasks")).toBeInTheDocument();
    expect(screen.getByText("Plan")).toBeInTheDocument();
  });

  it("offers exactly the supported tools for a thread", () => {
    render(<PanelEmptyState scope="thread" openTabs={[]} onOpen={vi.fn()} />);
    expect(screen.getAllByRole("button").map((button) => button.getAttribute("data-testid"))).toEqual([
      "panel-card-preview",
      "panel-card-terminal",
      "panel-card-files",
      "panel-card-changes",
      "panel-card-environment",
      "panel-card-tasks",
      "panel-card-subagents",
      "panel-card-pull-requests",
    ]);
  });
});

describe("PanelEmptyState — No project thread", () => {
  it("offers no Review and no Project settings, because the folder has no repository or project", () => {
    render(<PanelEmptyState scope="no-project-thread" openTabs={[]} onOpen={vi.fn()} />);
    expect(screen.getAllByRole("button").map((button) => button.getAttribute("data-testid"))).toEqual([
      "panel-card-preview",
      "panel-card-terminal",
      "panel-card-files",
      "panel-card-tasks",
      "panel-card-subagents",
    ]);
  });
});

describe("PanelEmptyState — cardinality filter", () => {
  it("drops a type once it is open", () => {
    render(
      <PanelEmptyState scope="threadless" openTabs={["preview"]} onOpen={vi.fn()} />,
    );
    expect(screen.queryByTestId("panel-card-preview")).not.toBeInTheDocument();
    expect(screen.getByTestId("panel-card-terminal")).toBeInTheDocument();
  });
});

describe("PanelEmptyState — Files", () => {
  it("opens Files when its card is clicked", () => {
    const onOpen = vi.fn();
    render(<PanelEmptyState scope="threadless" openTabs={[]} onOpen={onOpen} />);
    const files = screen.getByTestId("panel-card-files");
    expect(files).toBeEnabled();
    fireEvent.click(files);
    expect(onOpen).toHaveBeenCalledWith("files");
  });
});

describe("PanelEmptyState — create surface", () => {
  it("opens a tab when its card is clicked", () => {
    const onOpen = vi.fn();
    render(<PanelEmptyState scope="threadless" openTabs={[]} onOpen={onOpen} />);
    fireEvent.click(screen.getByTestId("panel-card-preview"));
    expect(onOpen).toHaveBeenCalledWith("preview");
  });

  it("renders no add control (the grid is the create surface)", () => {
    render(<PanelEmptyState scope="thread" openTabs={[]} onOpen={vi.fn()} />);
    expect(screen.queryByRole("button", { name: /add|new tab|\+/i })).not.toBeInTheDocument();
  });

  it("draws each shortcut exactly as the rail's Open tool menu does", () => {
    render(<PanelEmptyState scope="threadless" openTabs={[]} onOpen={vi.fn()} />);
    let compared = 0;
    for (const type of shownTabTypes("threadless", [])) {
      const binding = type.commandId ? getKeybindingForCommand(type.commandId) : null;
      if (!binding) continue;
      const { container: menuShortcut, unmount } = render(
        <ShortcutCombo keys={keybindingKeycaps(binding.key, isMac)} />,
      );
      const row = screen.getByTestId(`panel-card-${type.id}`);
      expect(row.querySelector("kbd")?.textContent).toBe(menuShortcut.textContent);
      unmount();
      compared += 1;
    }
    expect(compared).toBeGreaterThan(0);
  });
});
