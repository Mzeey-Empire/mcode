import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { SettingsSelectPicker, type SettingsPickOption } from "../SettingsSelectPicker";

const OPTIONS: SettingsPickOption[] = [
  { value: "", label: "Auto" },
  { value: "code", label: "VS Code" },
  { value: "zed", label: "Zed", disabled: true, title: "Not installed" },
];

/** Enough options that a search field earns its room. */
function manyOptions(count: number): SettingsPickOption[] {
  return Array.from({ length: count }, (_, i) => ({ value: `app-${i}`, label: `App ${i}` }));
}

function Harness({ initial, onChange, options = OPTIONS }: { initial: string; onChange: (v: string) => void; options?: SettingsPickOption[] }) {
  const [value, setValue] = useState(initial);
  return (
    <SettingsSelectPicker
      value={value}
      onChange={(next) => {
        onChange(next);
        setValue(next);
      }}
      options={options}
      searchPlaceholder="Search apps"
      data-testid="trigger"
    />
  );
}

/** Opens a short list: a plain menu with no search field. */
async function openMenu() {
  await userEvent.click(screen.getByTestId("trigger"));
  return screen.findByRole("listbox");
}

async function openSearch() {
  fireEvent.click(screen.getByTestId("trigger"));
  const search = await screen.findByRole("combobox", { name: "Search apps" });
  // Base UI moves focus to the first tabbable element a frame after opening.
  await waitFor(() => expect(search).toHaveFocus());
  return search;
}

describe("SettingsSelectPicker with a short list", () => {
  it("opens a plain menu with no search field", async () => {
    render(<Harness initial="" onChange={() => {}} />);
    await openMenu();
    expect(screen.queryByRole("combobox", { name: "Search apps" })).toBeNull();
    expect(screen.queryByPlaceholderText("Search apps")).toBeNull();
  });

  it("opens the menu below its trigger instead of over it", async () => {
    render(<Harness initial="code" onChange={() => {}} />);
    await openMenu();
    const popup = screen.getByRole("listbox").closest("[data-slot='select-content']");
    // jsdom has no layout, so placement itself is unobservable; the prop that decides it reaches the popup as these attributes.
    expect(popup).toHaveAttribute("data-align-trigger", "false");
    expect(popup).toHaveAttribute("data-side", "bottom");
  });

  it("blocks opening and shows Loading while the catalog loads", async () => {
    render(<SettingsSelectPicker value="code" onChange={() => {}} options={OPTIONS} loading data-testid="trigger" />);
    const trigger = screen.getByTestId("trigger");
    expect(trigger).toHaveTextContent("Loading…");
    expect(trigger).toBeDisabled();
    await userEvent.click(trigger);
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("round-trips the empty-string value, so Auto stays a real choice", async () => {
    const onChange = vi.fn();
    render(<Harness initial="code" onChange={onChange} />);
    expect(screen.getByTestId("trigger")).toHaveTextContent("VS Code");

    await openMenu();
    await userEvent.click(screen.getByRole("option", { name: "Auto" }));
    expect(onChange).toHaveBeenCalledWith("");
    expect(screen.getByTestId("trigger")).toHaveTextContent("Auto");

    await openMenu();
    expect(screen.getByRole("option", { name: "Auto" })).toHaveAttribute("aria-selected", "true");
  });

  it("explains a disabled option and refuses to pick it", async () => {
    const onChange = vi.fn();
    render(<Harness initial="" onChange={onChange} />);
    await openMenu();
    const zed = screen.getByRole("option", { name: "Zed" });
    expect(zed).toHaveAccessibleDescription("Not installed");
    await userEvent.click(zed);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("draws each option's icon on its row without adding to the row's name", async () => {
    const withIcons: SettingsPickOption[] = [
      { value: "claude", label: "Claude", icon: <svg data-testid="icon-claude" /> },
      { value: "codex", label: "Codex", icon: <svg data-testid="icon-codex" /> },
    ];
    render(<Harness initial="claude" onChange={() => {}} options={withIcons} />);
    await openMenu();
    const codex = screen.getByRole("option", { name: "Codex" });
    expect(codex).toContainElement(screen.getByTestId("icon-codex"));
  });

  it("tags rows with their group only when the options span several groups", async () => {
    const grouped: SettingsPickOption[] = [
      { value: "a", label: "Alpha", group: "Claude" },
      { value: "b", label: "Beta", group: "Codex" },
    ];
    const { unmount } = render(<Harness initial="a" onChange={() => {}} options={grouped} />);
    await openMenu();
    expect(screen.getByRole("option", { name: /Alpha/ })).toHaveTextContent("Claude");
    unmount();

    const single = grouped.map((option) => ({ ...option, group: "Claude" }));
    render(<Harness initial="a" onChange={() => {}} options={single} />);
    await openMenu();
    expect(screen.getByRole("option", { name: "Alpha" })).not.toHaveTextContent("Claude");
  });

  it("names the app an option stands for after its label", async () => {
    render(<Harness initial="" onChange={() => {}} options={[{ value: "", label: "Auto", detail: "Cursor" }, { value: "code", label: "VS Code" }]} />);
    expect(screen.getByTestId("trigger")).toHaveTextContent("Auto · Cursor");
    await openMenu();
    expect(screen.getByRole("option", { name: /Auto/ })).toHaveTextContent("Auto · Cursor");
  });
});

describe("SettingsSelectPicker with a long list", () => {
  it("shows the search field from eight options, counted before any filtering", async () => {
    const { unmount } = render(<Harness initial="" onChange={() => {}} options={manyOptions(7)} />);
    await openMenu();
    expect(screen.queryByRole("combobox", { name: "Search apps" })).toBeNull();
    unmount();

    render(<Harness initial="" onChange={() => {}} options={manyOptions(8)} />);
    const search = await openSearch();
    // Narrowing to one row keeps the field, so the person can widen the search again.
    fireEvent.change(search, { target: { value: "app 3" } });
    expect(screen.getAllByRole("option")).toHaveLength(1);
    expect(screen.getByRole("combobox", { name: "Search apps" })).toBeInTheDocument();
  });

  it("picks the highlighted row with Enter from the search field", async () => {
    const onChange = vi.fn();
    render(<Harness initial="" onChange={onChange} options={[...manyOptions(8), { value: "code", label: "VS Code" }]} />);
    const search = await openSearch();
    fireEvent.change(search, { target: { value: "vs" } });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith("code");
  });

  it("keeps the empty-string value as a real choice", async () => {
    const onChange = vi.fn();
    render(<Harness initial="app-1" onChange={onChange} options={[{ value: "", label: "Auto" }, ...manyOptions(8)]} />);
    await openSearch();
    fireEvent.click(within(screen.getByRole("listbox")).getByRole("option", { name: "Auto" }));
    expect(onChange).toHaveBeenCalledWith("");
  });
});
