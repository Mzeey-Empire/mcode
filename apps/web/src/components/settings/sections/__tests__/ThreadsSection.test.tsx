import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { getDefaultSettings, type Settings } from "@mcode/contracts/models/settings";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockTransport } from "@/__tests__/mocks/transport";
import { registerProviderModels } from "@/lib/model-registry";
import { useProviderModelsStore } from "@/stores/providerModelsStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useToastStore } from "@/stores/toastStore";
import type { ProviderModelInfo } from "@/transport/types";
import { seedProviderAvailability } from "../../__tests__/settings-fixtures";
import { ThreadsSection } from "../ThreadsSection";

// The real transport module imports the models store, so spreading it would load the store bound to the real transport.
vi.mock("@/transport", async () => ({
  ...(await vi.importActual<typeof import("@/transport/types")>("@/transport/types")),
  getTransport: () => mockTransport,
}));

const CODEX_MODELS: ProviderModelInfo[] = [
  { id: "gpt-9-deep", name: "GPT-9 Deep", supportedReasoningEfforts: ["low", "medium", "high"] },
  { id: "gpt-9-wide", name: "GPT-9 Wide", supportedReasoningEfforts: ["low", "medium", "high", "xhigh"] },
];

function deepMerge(base: unknown, patch: unknown): unknown {
  if (typeof base !== "object" || base === null || typeof patch !== "object" || patch === null || Array.isArray(patch)) return patch;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [key, value] of Object.entries(patch)) out[key] = deepMerge(out[key], value);
  return out;
}

function seedSettings(change: (settings: Settings) => Settings = (settings) => settings) {
  const update = vi.fn(async (patch: Record<string, unknown>) => {
    const current = useSettingsStore.getState().settings;
    useSettingsStore.setState({ settings: deepMerge(current, patch) as Settings });
    return undefined as string | undefined;
  });
  useSettingsStore.setState({ settings: change(getDefaultSettings()), loaded: true, update });
  return update;
}

function saved(): Settings {
  return useSettingsStore.getState().settings;
}

async function openModelPicker(): Promise<HTMLElement> {
  fireEvent.click(screen.getByRole("button", { name: /^Model:/ }));
  return screen.findByRole("dialog", { name: "Choose model and provider" });
}

beforeEach(() => {
  // jsdom lays nothing out; the picker's list renders only the rows that fit its measured height.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 100, 200, 240));
  seedProviderAvailability();
  registerProviderModels("codex", CODEX_MODELS.map((model) => ({
    id: model.id,
    label: model.name,
    providerId: "codex",
    supportedReasoningLevels: model.supportedReasoningEfforts,
  })));
  vi.mocked(mockTransport.listProviderModels).mockResolvedValue(CODEX_MODELS);
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("offline"))));
});

async function renderSection(): Promise<ReturnType<typeof render>> {
  const view = render(<ThreadsSection />);
  await act(async () => {});
  return view;
}

describe("ThreadsSection new-thread defaults", () => {
  it("writes the provider and model together when a model comes from another provider, keeping a level it offers", async () => {
    const update = seedSettings((s) => ({ ...s, model: { ...s.model, defaults: { ...s.model.defaults, provider: "claude", reasoning: "high" } } }));
    await renderSection();
    const picker = await openModelPicker();
    fireEvent.click(within(picker).getByRole("radio", { name: "Codex" }));
    fireEvent.click(await within(picker).findByRole("option", { name: "GPT-9 Wide" }));
    await act(async () => {});

    expect(update).toHaveBeenCalledTimes(1);
    expect(saved().model.defaults).toMatchObject({ provider: "codex", id: "gpt-9-wide", reasoning: "high" });
  });

  it("writes a level picked in the reasoning pane and names it on the model part", async () => {
    seedSettings((s) => ({ ...s, model: { ...s.model, defaults: { ...s.model.defaults, provider: "codex", id: "gpt-9-deep", reasoning: "high" } } }));
    await renderSection();
    const picker = await openModelPicker();
    const pane = await within(picker).findByRole("listbox", { name: "Reasoning for GPT-9 Deep" });
    fireEvent.click(within(pane).getByRole("option", { name: "Low" }));
    await act(async () => {});

    expect(saved().model.defaults.reasoning).toBe("low");
    expect(screen.getByRole("button", { name: /^Model:/ })).toHaveAccessibleName("Model: Codex GPT-9 Deep, Low");
  });

  it.each([["Plan", "plan"], ["Build", "build"]] as const)("writes %s as the default mode", async (label, mode) => {
    seedSettings((s) => ({ ...s, agent: { ...s.agent, defaults: { ...s.agent.defaults, mode: mode === "plan" ? "build" : "plan" } } }));
    await renderSection();
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "Mode" })).getByRole("radio", { name: label }));
    expect(saved().agent.defaults.mode).toBe(mode);
  });

  it("writes the permission, and marks the unsupervised choice with the warning icon", async () => {
    seedSettings((s) => ({ ...s, agent: { ...s.agent, defaults: { ...s.agent.defaults, permission: "supervised" } } }));
    await renderSection();
    expect(screen.queryByTestId("settings-unsupervised-icon")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Permission: Ask me" }));
    fireEvent.click(await screen.findByRole("option", { name: /Don't ask/ }));
    await act(async () => {});

    expect(saved().agent.defaults.permission).toBe("full");
    expect(screen.getByRole("button", { name: "Permission: Don't ask" })).toBeInTheDocument();
    expect(screen.getByTestId("settings-unsupervised-icon")).toBeInTheDocument();
  });
});

describe("ThreadsSection stale default model", () => {
  const STALE_WARNING = "This model is not in the current catalog. Sending messages may fail until you choose a listed model.";

  beforeEach(() => {
    useProviderModelsStore.setState({ models: {}, lastFetched: {}, loading: {} });
    useToastStore.setState({ toasts: [] });
  });

  async function renderWithDefault(id: string): Promise<void> {
    seedSettings((s) => ({ ...s, model: { ...s.model, defaults: { ...s.model.defaults, provider: "codex", id } } }));
    await renderSection();
  }

  it("warns once when the saved model is missing from the loaded catalog", async () => {
    await renderWithDefault("gpt-retired");

    const warning = await screen.findByText(STALE_WARNING);
    expect(screen.getByRole("button", { name: /^Model:/ })).toHaveAccessibleDescription(warning.textContent ?? "");
    // The toast comes from a passive effect, which can flush after the warning paints on a loaded runner.
    await vi.waitFor(() => expect(useToastStore.getState().toasts).toHaveLength(1));
    await act(async () => {});
    expect(useToastStore.getState().toasts.map((toast) => toast.title)).toEqual(["Saved model not in catalog"]);
  });

  it("shows no warning for a listed model", async () => {
    await renderWithDefault("gpt-9-deep");
    await vi.waitFor(() => expect(useProviderModelsStore.getState().models.codex).toHaveLength(CODEX_MODELS.length));
    await act(async () => {});

    expect(screen.queryByText(STALE_WARNING)).toBeNull();
    expect(useToastStore.getState().toasts).toEqual([]);
  });
});

describe("ThreadsSection small-task model", () => {
  it("saves Auto as the automatic choice and a model as its provider and id", async () => {
    seedSettings((s) => ({ ...s, model: { ...s.model, utility: { provider: "claude", id: "claude-haiku-4-5" } } }));
    await renderSection();

    fireEvent.click(screen.getByRole("button", { name: /^Model for small tasks:/ }));
    let picker = await screen.findByRole("dialog", { name: "Choose the model for small tasks" });
    fireEvent.click(within(picker).getByRole("option", { name: "Auto" }));
    await act(async () => {});
    expect(saved().model.utility).toEqual({ provider: "", id: "" });

    fireEvent.click(screen.getByRole("button", { name: "Model for small tasks: Auto" }));
    picker = await screen.findByRole("dialog", { name: "Choose the model for small tasks" });
    fireEvent.click(within(picker).getByRole("radio", { name: "Codex" }));
    fireEvent.click(await within(picker).findByRole("option", { name: "GPT-9 Deep" }));
    await act(async () => {});
    expect(saved().model.utility).toEqual({ provider: "codex", id: "gpt-9-deep" });
  });
});

describe("ThreadsSection cleanup", () => {
  it("keeps a saved retention period outside the presets selected through opening and closing the picker", async () => {
    seedSettings((s) => ({ ...s, thread: { ...s.thread, completion: { ...s.thread.completion, retentionDays: 45 } } }));
    await renderSection();
    const trigger = screen.getByTestId("settings-retention-trigger");
    expect(trigger).toHaveTextContent("45 days");

    fireEvent.click(trigger);
    expect(await screen.findByRole("option", { name: "45 days" })).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await act(async () => {});

    expect(trigger).toHaveTextContent("45 days");
    expect(saved().thread.completion.retentionDays).toBe(45);
  });

  it("saves Never as no automatic deletion", async () => {
    seedSettings();
    await renderSection();
    await userEvent.click(screen.getByTestId("settings-retention-trigger"));
    await userEvent.click(await screen.findByRole("option", { name: "Never" }));
    await act(async () => {});
    expect(saved().thread.completion.retentionDays).toBeNull();
  });

  it("lists Never after the durations in both cleanup menus", async () => {
    seedSettings();
    await renderSection();
    const row = document.querySelector('[data-setting-id="threads.olderAfter"]') as HTMLElement;
    await userEvent.click(within(row).getByRole("combobox"));
    const older = (await screen.findAllByRole("option")).map((option) => option.textContent);
    expect(older).toEqual(["7 days", "14 days", "30 days", "Never"]);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());

    await userEvent.click(screen.getByTestId("settings-retention-trigger"));
    const retention = (await screen.findAllByRole("option")).map((option) => option.textContent);
    expect(retention.at(-1)).toBe("Never");
  });

  it("shows a failed merge setting write beside the switch", async () => {
    const update = seedSettings();
    update.mockResolvedValueOnce("Settings file is read-only");
    await renderSection();
    const control = screen.getByRole("switch", { name: "Close threads when their PRs merge" });
    fireEvent.click(control);
    expect(await screen.findByRole("alert")).toHaveTextContent("Settings file is read-only");
    expect(control).toBeChecked();
  });
});
