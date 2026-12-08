import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDefaultSettings, type Settings } from "@mcode/contracts/models/settings";
import { mockTransport } from "@/__tests__/mocks/transport";
import { useSettingsStore } from "@/stores/settingsStore";
import { GeneralSection } from "../GeneralSection";

vi.mock("@/transport", async () => ({
  ...(await vi.importActual("@/transport")),
  getTransport: () => mockTransport,
}));
vi.mock("@/hooks/useOpenInApps", () => ({ useOpenInApps: () => [] }));

type Update = ReturnType<typeof useSettingsStore.getState>["update"];

let update: ReturnType<typeof vi.fn<Update>>;

function chooseLinks(links: Settings["links"]): void {
  useSettingsStore.setState({ settings: { ...getDefaultSettings(), links }, update });
}

const trigger = (kind: "pullRequest" | "web", click: "click" | "modifiedClick") => screen.getByTestId(`settings-links-${kind}-${click}`);

async function optionsOf(kind: "pullRequest" | "web", click: "click" | "modifiedClick"): Promise<string[]> {
  fireEvent.click(trigger(kind, click));
  const list = await screen.findByRole("listbox");
  expect(screen.queryByPlaceholderText("Search places")).not.toBeInTheDocument();
  expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
  return within(list).getAllByRole("option").map((option) => option.textContent ?? "");
}

beforeEach(() => {
  update = vi.fn<Update>(async () => {});
  window.desktopBridge = { preview: {} } as unknown as typeof window.desktopBridge;
  useSettingsStore.setState({ settings: getDefaultSettings(), loaded: true, update });
});

afterEach(() => {
  cleanup();
  delete (window as unknown as Record<string, unknown>).desktopBridge;
});

describe("the Links settings on the desktop app", () => {
  it("shows the default choices under their two headed groups", () => {
    render(<GeneralSection />);

    expect(screen.getByRole("heading", { name: "Pull request links" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Other web links" })).toBeInTheDocument();
    expect(trigger("pullRequest", "click")).toHaveTextContent("Right panel");
    expect(trigger("pullRequest", "modifiedClick")).toHaveTextContent("In-app Browser");
    expect(trigger("web", "click")).toHaveTextContent("System browser");
    expect(trigger("web", "modifiedClick")).toHaveTextContent("In-app Browser");
  });

  it("labels each row with the click as keycaps", () => {
    render(<GeneralSection />);

    const rows = document.querySelectorAll('[data-setting-id^="general.pullRequest"]');
    expect([...rows].map((row) => [...row.querySelectorAll("kbd")].map((key) => key.textContent))).toEqual([
      ["Click"],
      [expect.stringMatching(/^(Ctrl|⌘)$/), "Click"],
    ]);
  });

  it("offers a pull request the right panel, and another web link only the two browsers", async () => {
    render(<GeneralSection />);

    expect(await optionsOf("pullRequest", "click")).toEqual(["Right panel", "In-app Browser", "System browser"]);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    expect(await optionsOf("web", "click")).toEqual(["In-app Browser", "System browser"]);
  });

  it.each([
    ["pullRequest", "click", "System browser", { links: { pullRequest: { click: "system" } } }],
    ["pullRequest", "modifiedClick", "Right panel", { links: { pullRequest: { modifiedClick: "panel" } } }],
    ["web", "click", "In-app Browser", { links: { web: { click: "browser" } } }],
    ["web", "modifiedClick", "System browser", { links: { web: { modifiedClick: "system" } } }],
  ] as const)("writes a changed %s %s choice to its own setting", async (kind, click, choice, patch) => {
    render(<GeneralSection />);
    await optionsOf(kind, click);

    await userEvent.click(screen.getByRole("option", { name: choice }));

    expect(update).toHaveBeenCalledWith(patch);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it("shows a changed choice", () => {
    chooseLinks({ pullRequest: { click: "system", modifiedClick: "panel" }, web: { click: "browser", modifiedClick: "system" } });
    render(<GeneralSection />);

    expect(trigger("pullRequest", "click")).toHaveTextContent("System browser");
    expect(trigger("pullRequest", "modifiedClick")).toHaveTextContent("Right panel");
    expect(trigger("web", "click")).toHaveTextContent("In-app Browser");
    expect(trigger("web", "modifiedClick")).toHaveTextContent("System browser");
  });

  it("does not show the new-tab sentence", () => {
    render(<GeneralSection />);

    expect(screen.queryByText("Other web links open in a new browser tab.")).toBeNull();
  });
});

describe("the Links settings in the web app", () => {
  beforeEach(() => {
    delete (window as unknown as Record<string, unknown>).desktopBridge;
  });

  it("offers the right panel or a new tab for a pull request, never the in-app Browser", async () => {
    render(<GeneralSection />);

    expect(trigger("pullRequest", "modifiedClick")).toHaveTextContent("New tab");
    expect(await optionsOf("pullRequest", "click")).toEqual(["Right panel", "New tab"]);
  });

  it("writes New tab as the browser choice", async () => {
    render(<GeneralSection />);
    await optionsOf("pullRequest", "click");

    await userEvent.click(screen.getByRole("option", { name: "New tab" }));

    expect(update).toHaveBeenCalledWith({ links: { pullRequest: { click: "browser" } } });
  });

  it("shows a system browser choice saved on the desktop as a new tab", () => {
    chooseLinks({ pullRequest: { click: "system", modifiedClick: "browser" }, web: { click: "system", modifiedClick: "browser" } });
    render(<GeneralSection />);

    expect(trigger("pullRequest", "click")).toHaveTextContent("New tab");
  });

  it("replaces the Other web links rows with a sentence", () => {
    render(<GeneralSection />);

    expect(screen.getByRole("heading", { name: "Other web links" })).toBeInTheDocument();
    expect(screen.getByText("Other web links open in a new browser tab.")).toBeInTheDocument();
    expect(screen.queryByTestId("settings-links-web-click")).toBeNull();
    expect(screen.queryByTestId("settings-links-web-modifiedClick")).toBeNull();
  });
});
