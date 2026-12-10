import { inject, injectable } from "tsyringe";
import { Effect, Result } from "effect";
import { ProviderOperationFailed } from "@mcode/providers";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { NativeProviderRegistry, ProviderResources } from "../composition/provider-resources.js";
import { PROVIDER_CATALOG, getCatalogEntry } from "@mcode/contracts/providers/catalog";
import { type ProviderAvailability } from "@mcode/contracts/providers/availability";
import { type ProviderId } from "@mcode/contracts/providers/interfaces";
import type { ProviderStatusFacts } from "@mcode/contracts/providers/provider-status";
import { logger } from "@mcode/shared";
import { SettingsService } from "../../settings/settings-service.js";
import {
  ProviderDisabledError,
  ProviderCliMissingError,
} from "./provider-availability-errors.js";
import whichModule from "which";
import * as NodeFS from "node:fs";

type CliRuntime = {
  status: "found" | "not_found" | "unchecked";
  resolvedPath: string | null;
  message?: string;
  warning?: string;
};

/** Provider IDs whose CLI path is user-configurable via `settings.provider.cli`. */
type CliProvider = "codex" | "claude" | "copilot" | "cursor" | "opencode" | "devin";

/** Narrows a ProviderId to those that carry a configurable CLI path setting. */
function hasCliPath(id: ProviderId): id is CliProvider {
  return id === "codex" || id === "claude" || id === "copilot" || id === "cursor" || id === "opencode" || id === "devin";
}

/** Executable names to try on PATH when no custom CLI path is set (Cursor installs vary by platform). */
function cliPathLookupBinaries(id: ProviderId): readonly string[] {
  if (id === "cursor") return ["cursor-agent", "agent"];
  return [getCatalogEntry(id).cliBinary];
}

/** Thin shim over `which` + fs so tests can inject stubs. */
export interface CliResolver {
  which(binary: string): Promise<string>;
  statExecutable(path: string): Promise<boolean>;
}

export const defaultResolver: CliResolver = {
  which: (binary) => whichModule(binary),
  statExecutable: async (path) => {
    try {
      await NodeFS.promises.access(path, NodeFS.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  },
};

/**
 * Tracks per-provider enabled flag + CLI verification state.
 * Use `assertEnabled` before read-only discovery calls (e.g. `listModels`) —
 * it checks the enabled flag and `comingSoon` without requiring a CLI binary.
 * Use `assertUsable` before send/execution calls that require the CLI binary.
 */
@injectable()
export class ProviderAvailabilityService {
  private cliCache = new Map<ProviderId, CliRuntime>();

  constructor(
    @inject(SettingsService) private readonly settings: SettingsService,
    @inject(NativeProviderRegistry.key) private readonly registry: Pick<typeof NativeProviderRegistry.Service, "resolveAll">,
    @inject("CliResolver") private readonly resolver: CliResolver = defaultResolver,
    @inject(ProviderResources.key, { isOptional: true }) private readonly resources: typeof ProviderResources.Service = ProviderResources.make(),
    @inject("EffectRunner", { isOptional: true }) private readonly effectRunner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary },
  ) {}

  /** Build the full availability list from catalog + settings + cached CLI state. */
  listAvailability(): ProviderAvailability[] {
    const s = this.settings.get();
    const registered = new Map<ProviderId, ReturnType<typeof this.registry.resolveAll>[number]>(this.registry.resolveAll().map((provider) => [provider.id, provider]));

    return PROVIDER_CATALOG.map((entry): ProviderAvailability => {
      const cliRuntime: CliRuntime = this.cliCache.get(entry.id) ?? {
        status: "unchecked",
        resolvedPath: null,
      };
      const configuredPath = hasCliPath(entry.id) ? s.provider.cli[entry.id] : "";
      return {
        id: entry.id,
        enabled: s.provider.enabled[entry.id],
        hasAdapter: registered.has(entry.id),
        beta: entry.beta,
        comingSoon: entry.comingSoon,
        capabilities: [...(registered.get(entry.id)?.descriptor.capabilities ?? [])],
        cli: {
          status: cliRuntime.status,
          ...(cliRuntime.message ? { message: cliRuntime.message } : {}),
          ...(cliRuntime.warning ? { warning: cliRuntime.warning } : {}),
          resolvedPath: cliRuntime.resolvedPath,
          configuredPath,
        },
      };
    });
  }

  /**
   * Rechecks enabled CLIs that are missing or carry a version warning before returning a client-requested snapshot,
   * so an install or upgrade made outside Mcode shows without a restart.
   */
  async refreshAvailability(): Promise<ProviderAvailability[]> {
    const stale = this.listAvailability().filter((row) => row.enabled && (row.cli.status === "not_found" || row.cli.warning));
    const changes = await Promise.all(stale.map(async (row) => {
      const previous = this.cliCache.get(row.id);
      const current = await this.verifyCli(row.id);
      return JSON.stringify(previous) !== JSON.stringify(current);
    }));
    if (changes.some(Boolean)) this.broadcastAvailability();
    return this.listAvailability();
  }

  /**
   * Resolve and validate the CLI binary for the given provider.
   * When `settings.provider.cli[id]` is set, checks that exact path for execute
   * permissions; otherwise falls back to PATH lookup via `which`.
   * Caches the result for subsequent `listAvailability` calls.
   */
  async verifyCli(id: ProviderId): Promise<CliRuntime> {
    const result = await this.resources.run(this.effectRunner,
      Effect.tryPromise({ try: () => this.resolveCli(id), catch: (cause) => new ProviderOperationFailed({ cause, provider: id, operation: "verifyCli" }) }).pipe(
        Effect.flatMap((result) => id === "claude" && !this.resources.closed ? this.verifyClaude(result) : Effect.succeed(result)),
        Effect.tap((result) => Effect.sync(() => this.cliCache.set(id, result))),
        Effect.result,
      ));
    if (Result.isFailure(result)) throw result.failure.cause;
    return result.success;
  }

  private async resolveCli(id: ProviderId): Promise<CliRuntime> {
    const s = this.settings.get();
    const configured = hasCliPath(id) ? s.provider.cli[id] : "";

    let result: CliRuntime;
    if (configured) {
      const ok = await this.resolver.statExecutable(configured);
      result = ok
        ? { status: "found", resolvedPath: configured }
        : { status: "not_found", resolvedPath: null };
    } else {
      let resolved: string | null = null;
      for (const binary of cliPathLookupBinaries(id)) {
        if (this.resources.closed) break;
        try {
          resolved = await this.resolver.which(binary);
          break;
        } catch {
          /* try next candidate */
        }
      }
      result = resolved
        ? { status: "found", resolvedPath: resolved }
        : { status: "not_found", resolvedPath: null };
    }
    return result;
  }

  private verifyClaude(result: CliRuntime) {
    return Effect.gen({ self: this }, function* () {
      const provider = this.registry.resolveAll().find((entry) => entry.id === "claude");
      const facts: ProviderStatusFacts | undefined = provider?.describeStatus ? yield* provider.describeStatus() : undefined;
      if (facts?.cli) {
        const current: CliRuntime = facts.cli.problem
          ? { status: "not_found", resolvedPath: facts.cli.resolvedPath, message: facts.cli.problem }
          : { status: "found", resolvedPath: facts.cli.resolvedPath, ...(facts.cli.warning ? { warning: facts.cli.warning } : {}) };
        return current;
      }
      if (result.status === "not_found") result.message = "Claude Code is not installed. Install Claude Code or configure its CLI path.";
      return result;
    });
  }

  /**
   * Throw if the provider is disabled or coming-soon. Does NOT check CLI
   * binary status, so read-only discovery calls (e.g. listModels) work even
   * when the CLI is missing - SDK-based providers don't need the binary.
   */
  assertEnabled(id: ProviderId): void {
    const entry = getCatalogEntry(id);
    if (entry.comingSoon || !this.settings.get().provider.enabled[id]) {
      throw new ProviderDisabledError(id);
    }
  }

  /**
   * Throw a typed error if the provider is unusable. Returns normally otherwise.
   * CLI `unchecked` state is treated as "probably ok" — the first send will
   * re-verify and surface the real error if the binary is missing.
   */
  async assertUsable(id: ProviderId): Promise<void> {
    this.assertEnabled(id);
    let cached = this.cliCache.get(id);
    if (cached?.status === "not_found") {
      const previous = cached;
      cached = await this.verifyCli(id);
      if (JSON.stringify(previous) !== JSON.stringify(cached)) this.broadcastAvailability();
    }
    if (cached?.status === "not_found") {
      const configuredPath = hasCliPath(id) ? this.settings.get().provider.cli[id] : "";
      throw new ProviderCliMissingError(id, configuredPath, cached.message);
    }
  }

  /** Run verification for every provider whose enabled flag is true and that has an adapter. */
  async verifyAllEnabled(): Promise<void> {
    const s = this.settings.get();
    const registered = new Set<ProviderId>(this.registry.resolveAll().map((p) => p.id));
    const targets = PROVIDER_CATALOG.filter(
      (entry) => s.provider.enabled[entry.id] && registered.has(entry.id),
    );
    await Promise.all(targets.map((entry) => this.verifyCli(entry.id)));
  }

  private broadcastListeners: Array<(list: ProviderAvailability[]) => void> = [];
  private settingsSubscribed = false;
  /** Snapshot of `settings.provider` from the last broadcast — used to skip no-op re-verifies. */
  private lastProviderSnapshot: string | null = null;

  /** Register a broadcast callback invoked whenever availability changes due to a settings update. */
  onChange(cb: (list: ProviderAvailability[]) => void): void {
    if (this.resources.closed) return;
    this.broadcastListeners.push(cb);
    this.resources.onDispose(this.effectRunner, () => {
      this.broadcastListeners = this.broadcastListeners.filter((listener) => listener !== cb);
    });
    // Subscribe to SettingsService once, no matter how many onChange callers there are.
    if (!this.settingsSubscribed) {
      this.settingsSubscribed = true;
      this.lastProviderSnapshot = JSON.stringify(this.settings.get().provider);
      this.resources.subscribe(this.effectRunner, () => this.settings.on("change", (s) => {
        this.resources.start(this.effectRunner, Effect.promise(() => this.handleSettingsChange(s)));
      }));
    }
  }

  private async handleSettingsChange(
    next: ReturnType<SettingsService["get"]>,
  ): Promise<void> {
    if (this.resources.closed) return;
    // Settings emits on every update — skip when the provider slice didn't change
    // to avoid respawning `which`/`fs.access` probes on unrelated edits (theme, terminal, etc.).
    const snapshot = JSON.stringify(next.provider);
    if (snapshot === this.lastProviderSnapshot) return;
    this.lastProviderSnapshot = snapshot;

    try {
      await this.verifyAllEnabled();
    } catch (err) {
      if (this.resources.closed) return;
      // Log and continue — listeners still need to receive the updated availability
      // snapshot. Per-provider CLI entries will stay at their prior cached status.
      logger.warn("verifyAllEnabled failed during settings change", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    this.broadcastAvailability();
  }

  private broadcastAvailability(): void {
    if (this.resources.closed) return;
    const list = this.listAvailability();
    for (const cb of this.broadcastListeners) {
      try {
        cb(list);
      } catch (err) {
        // Isolate listeners: one throwing callback must not prevent others from firing.
        logger.warn("provider availability onChange listener threw", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
}
