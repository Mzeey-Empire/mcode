import "reflect-metadata";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { Effect } from "effect";
import { UtilityCompletionService } from "../utility-completion-service.js";
import type { ScriptedProviderRegistry, ScriptedProvider } from "../../../features/agents/orchestration/__tests__/scripted-provider.js";
import type { SettingsService } from "../../../features/settings/settings-service.js";
import type { ProviderAvailabilityService } from "../../../features/providers/availability/provider-availability-service.js";
import { nativeProviderFixture } from "../../../features/agents/orchestration/__tests__/native-provider-fixture.js";

function mockProvider(supportsCompletion: boolean) {
  return {
    id: "claude",
    supportsCompletion,

    maxInputCharactersPerTurn: 16_000,
    complete: vi.fn().mockResolvedValue("summary result"),
  } as unknown as ScriptedProvider & { complete: ReturnType<typeof vi.fn> };
}

function mockSettingsService(overrides: {
  utilityProvider?: string;
  utilityId?: string;
  defaultsProvider?: string;
}) {
  return {
    get: vi.fn().mockReturnValue({
      model: {
        defaults: { provider: overrides.defaultsProvider ?? "claude" },
        utility: {
          provider: overrides.utilityProvider ?? "",
          id: overrides.utilityId ?? "",
        },
      },
    }),
  } as unknown as SettingsService;
}

describe("UtilityCompletionService", () => {
  let registry: ScriptedProviderRegistry;
  let availability: ProviderAvailabilityService;

  beforeEach(() => {
    availability = {
      assertUsable: vi.fn(),
    } as unknown as ProviderAvailabilityService;
  });

  it("uses model.utility.provider when set", async () => {
    const provider = mockProvider(true);
    registry = {
      resolve: vi.fn().mockReturnValue(provider),
    } as unknown as ScriptedProviderRegistry;

    const settings = mockSettingsService({
      utilityProvider: "copilot",
      utilityId: "gpt-4.1-mini",
    });

    const svc = new UtilityCompletionService(settings, nativeProviderFixture(registry), availability);
    const result = await svc.complete("test prompt", "/tmp");

    expect(registry.resolve).toHaveBeenCalledWith("copilot");
    expect(provider.complete).toHaveBeenCalledWith(
      "test prompt",
      "gpt-4.1-mini",
      "/tmp",
      {},
    );
    expect(result).toEqual({ text: "summary result", provider: "copilot", model: "gpt-4.1-mini" });
  });

  it("falls back to model.defaults.provider when utility.provider is empty", async () => {
    const provider = mockProvider(true);
    registry = {
      resolve: vi.fn().mockReturnValue(provider),
    } as unknown as ScriptedProviderRegistry;

    const settings = mockSettingsService({ defaultsProvider: "claude" });
    const svc = new UtilityCompletionService(settings, nativeProviderFixture(registry), availability);
    await svc.complete("prompt", "/tmp");

    expect(registry.resolve).toHaveBeenCalledWith("claude");
  });

  it("falls back to claude when resolved provider lacks completion", async () => {
    const noCompletion = mockProvider(false);
    const claudeProvider = mockProvider(true);
    registry = {
      resolve: vi.fn().mockImplementation((id: string) =>
        id === "claude" ? claudeProvider : noCompletion,
      ),
    } as unknown as ScriptedProviderRegistry;

    const settings = mockSettingsService({ defaultsProvider: "gemini" });
    const svc = new UtilityCompletionService(settings, nativeProviderFixture(registry), availability);
    const result = await svc.complete("prompt", "/tmp");

    expect(registry.resolve).toHaveBeenCalledWith("gemini");
    expect(registry.resolve).toHaveBeenCalledWith("claude");
    expect(claudeProvider.complete).toHaveBeenCalled();
    expect(result.provider).toBe("claude");
  });

  it("runs the default Claude model, Haiku 5.5, at low effort when utility.id is empty", async () => {
    const provider = mockProvider(true);
    registry = {
      resolve: vi.fn().mockReturnValue(provider),
    } as unknown as ScriptedProviderRegistry;

    const settings = mockSettingsService({
      utilityProvider: "claude",
      utilityId: "",
    });
    const svc = new UtilityCompletionService(settings, nativeProviderFixture(registry), availability);
    const result = await svc.complete("prompt", "/tmp");

    expect(provider.complete).toHaveBeenCalledWith(
      "prompt",
      "claude-haiku-5-5",
      "/tmp",
      { reasoningLevel: "low" },
    );
    expect(result.model).toBe("claude-haiku-5-5");
  });

  it("keeps the caller's reasoning level over the default model's", async () => {
    const provider = mockProvider(true);
    registry = {
      resolve: vi.fn().mockReturnValue(provider),
    } as unknown as ScriptedProviderRegistry;

    const settings = mockSettingsService({ utilityProvider: "claude" });
    const svc = new UtilityCompletionService(settings, nativeProviderFixture(registry), availability);
    await svc.complete("prompt", "/tmp", { reasoningLevel: "high" });

    expect(provider.complete).toHaveBeenCalledWith(
      "prompt",
      "claude-haiku-5-5",
      "/tmp",
      { reasoningLevel: "high" },
    );
  });

  it("preserves completion failures and drains failed requests before stopping", async () => {
    const provider = mockProvider(true);
    const failure = new Error("Completion failed");
    provider.complete.mockRejectedValueOnce(failure);
    registry = { resolve: () => provider } as unknown as ScriptedProviderRegistry;
    const svc = new UtilityCompletionService(mockSettingsService({}), nativeProviderFixture(registry), availability);

    await expect(svc.complete("prompt", "/tmp")).rejects.toBe(failure);
    await svc.dispose();
    await expect(svc.complete("late", "/tmp")).rejects.toBeInstanceOf(Error);
    expect(provider.complete).toHaveBeenCalledTimes(1);
  });

  it.each([
    { options: {}, reasoningLevel: "low" },
    { options: { reasoningLevel: "high" as const }, reasoningLevel: "high" },
  ])("tries Claude's default model after a native completion failure with $reasoningLevel effort", async ({ options, reasoningLevel }) => {
    const primary = mockProvider(true);
    const claude = mockProvider(true);
    primary.complete.mockRejectedValue(new Error("Primary completion failed"));
    registry = { resolve: vi.fn((id: string) => id === "claude" ? claude : primary) } as unknown as ScriptedProviderRegistry;
    const service = new UtilityCompletionService(
      mockSettingsService({ utilityProvider: "copilot", utilityId: "configured-primary-model" }),
      nativeProviderFixture(registry), availability,
    );

    await expect(service.complete("summarise", "/tmp", options)).resolves.toEqual({
      text: "summary result", provider: "claude", model: "claude-haiku-5-5",
    });
    expect(primary.complete).toHaveBeenCalledExactlyOnceWith("summarise", "configured-primary-model", "/tmp", options);
    expect(claude.complete).toHaveBeenCalledExactlyOnceWith("summarise", "claude-haiku-5-5", "/tmp", { reasoningLevel });
    expect(availability.assertUsable).toHaveBeenNthCalledWith(1, "copilot");
    expect(availability.assertUsable).toHaveBeenNthCalledWith(2, "claude");
  });

  it("propagates the final provider failure and drains the failed fallback", async () => {
    const primary = mockProvider(true);
    const claude = mockProvider(true);
    const failure = new Error("Claude completion failed");
    primary.complete.mockRejectedValue(new Error("Primary completion failed"));
    claude.complete.mockRejectedValue(failure);
    registry = { resolve: (id: string) => id === "claude" ? claude : primary } as unknown as ScriptedProviderRegistry;
    const service = new UtilityCompletionService(
      mockSettingsService({ utilityProvider: "copilot" }), nativeProviderFixture(registry), availability,
    );

    await expect(service.complete("summarise", "/tmp")).rejects.toBe(failure);
    await service.dispose();
    await expect(service.complete("late", "/tmp")).rejects.toBeInstanceOf(Error);
    expect(primary.complete).toHaveBeenCalledTimes(1);
    expect(claude.complete).toHaveBeenCalledTimes(1);
  });

  it("checks Claude availability before attempting the fallback", async () => {
    const primary = mockProvider(true);
    const claude = mockProvider(true);
    const failure = new Error("Claude unavailable");
    primary.complete.mockRejectedValue(new Error("Primary completion failed"));
    registry = { resolve: (id: string) => id === "claude" ? claude : primary } as unknown as ScriptedProviderRegistry;
    vi.mocked(availability.assertUsable).mockResolvedValueOnce(undefined).mockRejectedValueOnce(failure);
    const service = new UtilityCompletionService(
      mockSettingsService({ utilityProvider: "copilot" }), nativeProviderFixture(registry), availability,
    );

    await expect(service.complete("summarise", "/tmp")).rejects.toBe(failure);
    expect(claude.complete).not.toHaveBeenCalled();
    await service.dispose();
  });

  it("does not try Claude when the native completion is interrupted", async () => {
    const primary = mockProvider(true);
    const claude = mockProvider(true);
    registry = { resolve: (id: string) => id === "claude" ? claude : primary } as unknown as ScriptedProviderRegistry;
    const providers = nativeProviderFixture(registry);
    const interrupted = { ...providers.resolve("copilot"), complete: () => Effect.interrupt };
    const service = new UtilityCompletionService(mockSettingsService({ utilityProvider: "copilot" }), {
      resolve: (id) => id === "copilot" ? interrupted : providers.resolve(id),
    }, availability);

    await expect(service.complete("summarise", "/tmp")).rejects.toBeInstanceOf(Error);
    expect(claude.complete).not.toHaveBeenCalled();
    await service.dispose();
  });
});
