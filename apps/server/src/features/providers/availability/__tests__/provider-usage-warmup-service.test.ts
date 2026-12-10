import "reflect-metadata";
import { describe, expect, it, vi } from "vitest";
import { SettingsSchema, type Settings } from "@mcode/contracts/models/settings";
import type { ScriptedProvider } from "../../../agents/orchestration/__tests__/scripted-provider.js";
import { ProviderUsageWarmupService } from "../provider-usage-warmup-service.js";
import type { SettingsService } from "../../../settings/settings-service.js";
import { Effect } from "effect";
import { ProviderOperationFailed } from "@mcode/providers";

function makeSettings(enabled: Partial<Settings["provider"]["enabled"]> = {}): Settings {
  const settings = SettingsSchema().parse({});
  settings.provider.enabled = { ...settings.provider.enabled, ...enabled };
  return settings;
}

function makeProvider(
  id: ScriptedProvider["id"],
  methods: Partial<Pick<ScriptedProvider, "getUsage">> & {
    warmUsageCache?: (force?: boolean) => Promise<unknown>;
  },
): ReturnType<ConstructorParameters<typeof ProviderUsageWarmupService>[1]["resolveAll"]>[number] {
  const usage = methods.getUsage;
  const warm = methods.warmUsageCache;
  return {
    id,
    getUsage: usage ? () => Effect.tryPromise({ try: usage, catch: (cause) => new ProviderOperationFailed({ cause, provider: id, operation: "getUsage" }) }) : undefined,
    warmUsageCache: warm ? (force?: boolean) => Effect.tryPromise({ try: () => warm(force), catch: (cause) => new ProviderOperationFailed({ cause, provider: id, operation: "warmUsageCache" }) }) : undefined,
  };
}

function makeService(settings: Settings, providers: ReturnType<typeof makeProvider>[]): ProviderUsageWarmupService {
  return new ProviderUsageWarmupService(
    { get: () => settings } as unknown as SettingsService,
    { resolveAll: () => providers },
  );
}

describe("ProviderUsageWarmupService", () => {
  it("warms usage for enabled providers that expose usage", () => {
    const claudeUsage = vi.fn().mockResolvedValue({ providerId: "claude", quotaCategories: [] });
    const codexWarm = vi.fn().mockResolvedValue({ providerId: "codex", quotaCategories: [] });
    const cursorUsage = vi.fn().mockResolvedValue({ providerId: "cursor", quotaCategories: [] });
    const settings = makeSettings({ claude: true, codex: true, cursor: false });

    makeService(settings, [
      makeProvider("claude", { getUsage: claudeUsage }),
      makeProvider("codex", { getUsage: vi.fn(), warmUsageCache: codexWarm }),
      makeProvider("cursor", { getUsage: cursorUsage }),
    ]).warmEnabledProviders();

    expect(claudeUsage).toHaveBeenCalledTimes(1);
    expect(codexWarm).toHaveBeenCalledWith(false);
    expect(cursorUsage).not.toHaveBeenCalled();
  });
});
