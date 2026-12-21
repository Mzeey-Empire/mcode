import { Effect } from "effect";
import { logger } from "@mcode/shared";
import type { BoundaryRunner } from "@mcode/shared/effect";
import type { SettingsService } from "../../settings/settings-service.js";
import type { ProviderAvailabilityService } from "../availability/provider-availability-service.js";
import type { ProviderUsageWarmupService } from "../availability/provider-usage-warmup-service.js";
import { startupModelProviderIds, type ModelCacheService } from "../models/model-cache-service.js";
import type { ProviderStatusService } from "../status/provider-status-service.js";
import type { ProviderResources } from "./provider-resources.js";

interface ProviderBackgroundOptions {
  settings: Pick<SettingsService, "get" | "on">;
  availability: Pick<ProviderAvailabilityService, "verifyAllEnabled" | "listAvailability" | "onChange">;
  usage: Pick<ProviderUsageWarmupService, "warmEnabledProviders">;
  status: Pick<ProviderStatusService, "refresh">;
  models: Pick<ModelCacheService, "invalidate" | "refreshProviders">;
  warmVersion: (path: string) => Promise<void>;
  track: <A>(name: string, task: Promise<A>) => Promise<A>;
  publish: (list: ReturnType<ProviderAvailabilityService["listAvailability"]>) => void;
}

/** Own provider startup, settings reactions and refresh cadence while retaining the bootstrap stop boundary. */
export function createProviderBackgroundTasks(
  resources: typeof ProviderResources.Service,
  runner: BoundaryRunner<never>,
  options: ProviderBackgroundOptions,
): { start(): void; stop(): void } {
  let stopped = false;
  let cancelRefresh = () => {};
  let releaseSettings = () => {};
  let lastCli = options.settings.get().provider.cli;
  let lastProvider = JSON.stringify(options.settings.get().provider);
  let warmedCodexPath: string | null = null;
  const active = () => !stopped && !resources.closed;
  const launch = (name: string, task: () => Promise<unknown>, completed?: () => void) => {
    if (!active()) return;
    resources.start(runner, Effect.promise(async () => {
      try {
        await options.track(name, task());
        if (active()) completed?.();
      } catch (error) {
        if (active()) logger.warn("Provider background task failed", {
          task: name, error: error instanceof Error ? error.name : typeof error,
        });
      }
    }));
  };
  const warmVersion = () => {
    const settings = options.settings.get();
    if (!settings.provider.enabled.codex) return;
    const path = settings.provider.cli.codex || "codex";
    if (path === warmedCodexPath) return;
    warmedCodexPath = path;
    launch("codex version warmup", () => options.warmVersion(path),
      () => options.publish(options.availability.listAvailability()));
  };
  const scheduleRefresh = () => {
    if (!active()) return;
    cancelRefresh = resources.schedule(runner, 6 * 60 * 60 * 1000, () => {
      resources.start(runner, Effect.promise(async () => {
        try { await options.status.refresh(); }
        catch (error) {
          if (active()) logger.warn("Provider periodic status refresh failed", {
            error: error instanceof Error ? error.name : typeof error,
          });
        }
      }));
      scheduleRefresh();
    });
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    cancelRefresh();
    releaseSettings();
  };
  resources.onDispose(runner, stop);
  resources.subscribe(runner, () => {
    releaseSettings = options.settings.on("change", (next) => {
      if (!active()) return;
      for (const id of ["cursor", "copilot"] as const) {
        if (next.provider.cli[id] !== lastCli[id]) launch("model cache invalidation", () => options.models.invalidate(id));
      }
      lastCli = next.provider.cli;
      warmVersion();
      const snapshot = JSON.stringify(next.provider);
      if (snapshot !== lastProvider) {
        lastProvider = snapshot;
        launch("provider usage warmup", () => options.usage.warmEnabledProviders(true));
      }
    });
    return releaseSettings;
  });
  return {
    stop,
    start: () => {
      if (!active()) return;
      options.availability.onChange((list) => { if (active()) options.publish(list); });
      launch("provider availability", () => options.availability.verifyAllEnabled(), () => {
        options.publish(options.availability.listAvailability());
        warmVersion();
        launch("provider usage warmup", () => options.usage.warmEnabledProviders(true));
        launch("provider status", () => options.status.refresh());
        scheduleRefresh();
        const providers = startupModelProviderIds(options.availability.listAvailability());
        launch("model cache", () => options.models.refreshProviders(providers));
      });
    },
  };
}
