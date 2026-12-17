import { describe, it, expect, vi } from "vitest";
import { renderHook, act, render, screen } from "@testing-library/react";
import type { RefObject } from "react";
import { useFileTagPopup, FileTagPopup } from "./FileTagPopup";
import type { MentionSuggestion } from "./useFileAutocomplete";

const ANCHOR_RECT = new DOMRect(0, 400, 320, 20);

const items: MentionSuggestion[] = [
  {
    id: "agent:planner",
    kind: "agent",
    group: "Agents",
    label: "planner",
    name: "planner",
    path: "C:/Users/example/.codex/agents/planner.toml",
    provider: "codex",
    description: "Plans implementation work.",
  },
  {
    id: "file:src/a.ts",
    kind: "file",
    group: "Files",
    label: "src/a.ts",
    path: "src/a.ts",
  },
  {
    id: "file:src/b.ts",
    kind: "file",
    group: "Files",
    label: "src/b.ts",
    path: "src/b.ts",
  },
];

describe("useFileTagPopup", () => {
  const defaultProps = {
    items,
    query: "",
    isOpen: true,
    onSelect: vi.fn(),
    onDismiss: vi.fn(),
  };

  it("exposes selectedIndex starting at 0", () => {
    const { result } = renderHook(() => useFileTagPopup(defaultProps));
    expect(result.current.selectedIndex).toBe(0);
  });

  it("increments selectedIndex on ArrowDown", () => {
    const { result } = renderHook(() => useFileTagPopup(defaultProps));
    act(() => {
      result.current.handleKeyDown({
        key: "ArrowDown",
        preventDefault: vi.fn(),
      } as unknown as React.KeyboardEvent);
    });
    expect(result.current.selectedIndex).toBe(1);
  });

  it("clamps selectedIndex at last item", () => {
    const { result } = renderHook(() => useFileTagPopup(defaultProps));
    act(() => {
      const prevent = vi.fn();
      for (let i = 0; i < 10; i++) {
        result.current.handleKeyDown({
          key: "ArrowDown",
          preventDefault: prevent,
        } as unknown as React.KeyboardEvent);
      }
    });
    expect(result.current.selectedIndex).toBe(2);
  });

  it("decrements selectedIndex on ArrowUp", () => {
    const { result } = renderHook(() => useFileTagPopup(defaultProps));
    act(() => {
      const prevent = vi.fn();
      result.current.handleKeyDown({
        key: "ArrowDown",
        preventDefault: prevent,
      } as unknown as React.KeyboardEvent);
      result.current.handleKeyDown({
        key: "ArrowUp",
        preventDefault: prevent,
      } as unknown as React.KeyboardEvent);
    });
    expect(result.current.selectedIndex).toBe(0);
  });

  it("clamps selectedIndex at 0 on ArrowUp", () => {
    const { result } = renderHook(() => useFileTagPopup(defaultProps));
    act(() => {
      result.current.handleKeyDown({
        key: "ArrowUp",
        preventDefault: vi.fn(),
      } as unknown as React.KeyboardEvent);
    });
    expect(result.current.selectedIndex).toBe(0);
  });

  it("preserves the active item when suggestions reconcile", () => {
    const { result, rerender } = renderHook(
      (props) => useFileTagPopup(props),
      { initialProps: defaultProps },
    );
    act(() => {
      result.current.handleKeyDown({
        key: "ArrowDown",
        preventDefault: vi.fn(),
      } as unknown as React.KeyboardEvent);
    });
    expect(result.current.selectedIndex).toBe(1);
    rerender({ ...defaultProps, items: [items[2], ...items] });
    expect(result.current.selectedIndex).toBe(2);
  });

  it("resets selectedIndex when the active item is removed", () => {
    const { result, rerender } = renderHook(
      (props) => useFileTagPopup(props),
      { initialProps: defaultProps },
    );
    act(() => {
      result.current.handleKeyDown({
        key: "ArrowDown",
        preventDefault: vi.fn(),
      } as unknown as React.KeyboardEvent);
    });
    rerender({ ...defaultProps, items: [items[0], items[2]] });
    expect(result.current.selectedIndex).toBe(0);
  });

  it("resets selectedIndex when the query changes", () => {
    const { result, rerender } = renderHook(
      (props) => useFileTagPopup(props),
      { initialProps: defaultProps },
    );
    act(() => {
      result.current.handleKeyDown({
        key: "ArrowDown",
        preventDefault: vi.fn(),
      } as unknown as React.KeyboardEvent);
    });
    rerender({ ...defaultProps, query: "src" });
    expect(result.current.selectedIndex).toBe(0);
  });

  it("calls onSelect with selected item on Enter", () => {
    const onSelect = vi.fn();
    const { result } = renderHook(() =>
      useFileTagPopup({ ...defaultProps, onSelect }),
    );
    act(() => {
      result.current.handleKeyDown({
        key: "Enter",
        preventDefault: vi.fn(),
      } as unknown as React.KeyboardEvent);
    });
    expect(onSelect).toHaveBeenCalledWith(items[0]);
  });

  it("calls onSelect with selected item on Tab", () => {
    const onSelect = vi.fn();
    const { result } = renderHook(() =>
      useFileTagPopup({ ...defaultProps, onSelect }),
    );
    act(() => {
      result.current.handleKeyDown({
        key: "ArrowDown",
        preventDefault: vi.fn(),
      } as unknown as React.KeyboardEvent);
      result.current.handleKeyDown({
        key: "Tab",
        preventDefault: vi.fn(),
      } as unknown as React.KeyboardEvent);
    });
    expect(onSelect).toHaveBeenCalledWith(items[1]);
  });

  it("calls onDismiss on Escape", () => {
    const onDismiss = vi.fn();
    const { result } = renderHook(() =>
      useFileTagPopup({ ...defaultProps, onDismiss }),
    );
    act(() => {
      result.current.handleKeyDown({
        key: "Escape",
        preventDefault: vi.fn(),
      } as unknown as React.KeyboardEvent);
    });
    expect(onDismiss).toHaveBeenCalled();
  });

  describe("with no rows listed", () => {
    const press = (key: string, onDismiss: () => void): boolean => {
      const { result } = renderHook(() => useFileTagPopup({ ...defaultProps, items: [], onDismiss }));
      let handled = false;
      act(() => {
        handled = result.current.handleKeyDown({ key, preventDefault: vi.fn() } as unknown as React.KeyboardEvent);
      });
      return handled;
    };

    it("lets Escape close the popup, which holds no row to pick", () => {
      const onDismiss = vi.fn();
      expect(press("Escape", onDismiss)).toBe(true);
      expect(onDismiss).toHaveBeenCalledTimes(1);
    });

    it.each(["Enter", "Tab", "ArrowDown"])("leaves %s to the composer", (key) => {
      const onDismiss = vi.fn();
      expect(press(key, onDismiss)).toBe(false);
      expect(onDismiss).not.toHaveBeenCalled();
    });
  });

  describe("Enter after a query with a space", () => {
    const press = (result: { current: ReturnType<typeof useFileTagPopup> }, key: string): boolean => {
      let handled = false;
      act(() => {
        handled = result.current.handleKeyDown({ key, preventDefault: vi.fn() } as unknown as React.KeyboardEvent);
      });
      return handled;
    };

    it("closes the menu and is left to the composer until an arrow key moves the highlight", () => {
      const onSelect = vi.fn();
      const onDismiss = vi.fn();
      const { result } = renderHook(() => useFileTagPopup({ ...defaultProps, query: "src b", onSelect, onDismiss }));

      expect(press(result, "Enter")).toBe(false);
      expect(onSelect).not.toHaveBeenCalled();
      expect(onDismiss).toHaveBeenCalledTimes(1);
    });

    it("picks the highlighted row once an arrow key moved it", () => {
      const onSelect = vi.fn();
      const { result } = renderHook(() => useFileTagPopup({ ...defaultProps, query: "src b", onSelect }));

      press(result, "ArrowDown");
      expect(press(result, "Enter")).toBe(true);
      expect(onSelect).toHaveBeenCalledWith(items[1]);
    });

    it("asks for an arrow key again after the query changes", () => {
      const onSelect = vi.fn();
      const { result, rerender } = renderHook(
        (props) => useFileTagPopup(props),
        { initialProps: { ...defaultProps, query: "src b", onSelect } },
      );
      press(result, "ArrowDown");
      rerender({ ...defaultProps, query: "src b ", onSelect });

      expect(press(result, "Enter")).toBe(false);
      expect(onSelect).not.toHaveBeenCalled();
    });

    it("leaves Tab to pick without an arrow key", () => {
      const onSelect = vi.fn();
      const { result } = renderHook(() => useFileTagPopup({ ...defaultProps, query: "src b", onSelect }));

      expect(press(result, "Tab")).toBe(true);
      expect(onSelect).toHaveBeenCalledWith(items[0]);
    });
  });

  it("ignores all keys when isOpen is false", () => {
    const onSelect = vi.fn();
    const onDismiss = vi.fn();
    const { result } = renderHook(() =>
      useFileTagPopup({ ...defaultProps, isOpen: false, onSelect, onDismiss }),
    );
    act(() => {
      const prevent = vi.fn();
      for (const key of ["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"]) {
        result.current.handleKeyDown({
          key,
          preventDefault: prevent,
        } as unknown as React.KeyboardEvent);
      }
    });
    expect(onSelect).not.toHaveBeenCalled();
    expect(onDismiss).not.toHaveBeenCalled();
  });
});

describe("FileTagPopup", () => {
  const mockListRef = { current: null } as RefObject<HTMLDivElement | null>;
  const onSelect = vi.fn();

  it("renders grouped agent and file items", () => {
    render(
      <FileTagPopup
        items={items}
        isOpen={true}
        anchorRect={ANCHOR_RECT}
        onSelect={onSelect}
        listRef={mockListRef}
        selectedIndex={0}
      />,
    );

    expect(screen.getByText("Agents")).toBeInTheDocument();
    expect(screen.getByText("Files")).toBeInTheDocument();
    expect(screen.getAllByRole("option")).toHaveLength(3);
    expect(screen.getByText("planner")).toBeInTheDocument();
    expect(screen.getAllByText("src/")).toHaveLength(2);
  });

  it("heads a Recent group before the usual groups, and arrow keys walk it like any rows", () => {
    const recentFirst: MentionSuggestion[] = [{ ...items[2], group: "Recent" }, items[0], items[1]];
    render(
      <FileTagPopup
        items={recentFirst}
        isOpen={true}
        anchorRect={ANCHOR_RECT}
        onSelect={onSelect}
        listRef={mockListRef}
        selectedIndex={1}
      />,
    );

    const headings = [...document.querySelectorAll("[data-group-header]")].map((heading) => heading.textContent);
    expect(headings).toEqual(["Recent", "Agents", "Files"]);
    expect(screen.getAllByRole("option").map((option) => option.getAttribute("aria-selected"))).toEqual(["false", "true", "false"]);

    const { result } = renderHook(() => useFileTagPopup({ items: recentFirst, query: "", isOpen: true, onSelect, onDismiss: vi.fn() }));
    act(() => {
      result.current.handleKeyDown({ key: "ArrowDown", preventDefault: vi.fn() } as unknown as React.KeyboardEvent);
    });
    expect(result.current.selectedIndex).toBe(1);
  });

  it("renders agent suggestions with a non-robot glyph", () => {
    render(
      <FileTagPopup
        items={items}
        isOpen={true}
        anchorRect={ANCHOR_RECT}
        onSelect={onSelect}
        listRef={mockListRef}
        selectedIndex={0}
      />,
    );

    const agentOption = screen.getByRole("option", { name: /planner/i });
    const icon = agentOption.querySelector('[data-entity-icon="agent"]');
    expect(icon).not.toBeNull();
    expect(agentOption.querySelector(".lucide-bot")).toBeNull();
  });

  it("keeps an agent title close to its description", () => {
    render(
      <FileTagPopup
        items={items}
        isOpen={true}
        anchorRect={ANCHOR_RECT}
        onSelect={onSelect}
        listRef={mockListRef}
        selectedIndex={0}
      />,
    );

    const title = screen.getByText("planner");
    const description = screen.getByText("Plans implementation work.");
    expect(title.parentElement).toBe(description.parentElement);
  });

  it("accepts selectedIndex prop and marks the correct item", () => {
    render(
      <FileTagPopup
        items={items}
        isOpen={true}
        anchorRect={ANCHOR_RECT}
        onSelect={onSelect}
        listRef={mockListRef}
        selectedIndex={1}
      />,
    );
    const options = screen.getAllByRole("option");
    expect(options[1]).toHaveAttribute("aria-selected", "true");
    expect(options[0]).toHaveAttribute("aria-selected", "false");
  });

  it("renders nothing when closed", () => {
    render(
      <FileTagPopup
        items={[items[0]]}
        isOpen={false}
        onSelect={onSelect}
        listRef={mockListRef}
        selectedIndex={0}
      />,
    );
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  });

  describe("matched letters", () => {
    const file = (path: string): MentionSuggestion => ({
      id: `file:${path}`,
      kind: "file",
      group: "Files",
      label: path,
      path,
    });

    function boldRuns(optionName: RegExp): string[] {
      const row = screen.getByRole("option", { name: optionName });
      return Array.from(row.querySelectorAll("b")).map((bold) => bold.textContent ?? "");
    }

    function renderMatches(rows: MentionSuggestion[], query: string) {
      render(
        <FileTagPopup
          items={rows}
          isOpen={true}
          anchorRect={ANCHOR_RECT}
          onSelect={onSelect}
          listRef={mockListRef}
          selectedIndex={0}
          query={query}
        />,
      );
    }

    it("bolds the file name letters a query matched, and none of the folder", () => {
      renderMatches([file("src/components/use-file-autocomplete.ts")], "ufa");
      expect(boldRuns(/autocomplete/)).toEqual(["u", "f", "a"]);
    });

    it("bolds the folder letters when the query matched the path, but not the separator", () => {
      renderMatches([file("src/components/index.ts")], "components/index");
      expect(boldRuns(/index/)).toEqual(["components", "index"]);
    });

    it("bolds each word of a query where it matched, in the folder and the file name", () => {
      renderMatches([file("apps/web/src/components/chat/menu-trigger.ts")], "chat menu trigger");
      expect(boldRuns(/menu-trigger/)).toEqual(["chat", "menu", "trigger"]);
    });

    it("bolds the description words an agent's name did not answer", () => {
      renderMatches(items.slice(0, 1), "plan implementation");
      expect(boldRuns(/planner/)).toEqual(["plan", "implementation"]);
    });

    it("does not bold a description word again when the name answered it", () => {
      renderMatches([{ ...(items[0] as Extract<MentionSuggestion, { kind: "agent" }>), description: "Plans the work" }], "plan");
      expect(boldRuns(/planner/)).toEqual(["plan"]);
    });

    it("bolds an agent name's matched run", () => {
      renderMatches(items.slice(0, 1), "plan");
      expect(boldRuns(/planner/)).toEqual(["plan"]);
    });

    it("bolds nothing for an empty query", () => {
      renderMatches([file("src/a.ts")], "");
      expect(boldRuns(/a\.ts/)).toEqual([]);
    });
  });
});
