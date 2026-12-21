import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as NodeFS from "node:fs";
import * as NodeFSPromises from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { getDefaultSettings, type Settings } from "@mcode/contracts/models/settings";

vi.mock("../../../application/transport/push.js", () => ({
  broadcast: vi.fn(),
}));

const openWatchers = vi.hoisted(() => new Set<unknown>());

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const watch = ((...args: Parameters<typeof actual.watch>) => {
    const watcher = actual.watch(...args);
    openWatchers.add(watcher);
    const close = watcher.close.bind(watcher);
    watcher.close = () => {
      openWatchers.delete(watcher);
      close();
    };
    return watcher;
  }) as typeof actual.watch;
  return { ...actual, watch, default: { ...actual, watch } };
});

import { SettingsService, SettingsWriteBlockedError, type SettingsFileSystem } from "../settings-service.js";
import { broadcast } from "../../../application/transport/push.js";

let directory: string;
let settingsPath: string;
const services: SettingsService[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-settings-"));
  settingsPath = NodePath.join(directory, "settings.json");
  vi.stubEnv("MCODE_DATA_DIR", directory);
  vi.stubEnv("MCODE_AGENT_RUNTIME", "");
});

afterEach(() => {
  for (const service of services.splice(0)) service.dispose();
  vi.unstubAllEnvs();
  NodeFS.rmSync(directory, { recursive: true, force: true });
});

async function loaded(fileSystem?: SettingsFileSystem): Promise<SettingsService> {
  const service = new SettingsService(fileSystem ? { fileSystem } : {});
  services.push(service);
  await service.load();
  return service;
}

function writeSettingsFile(document: unknown): string {
  const raw = typeof document === "string" ? document : JSON.stringify(document);
  NodeFS.writeFileSync(settingsPath, raw, "utf-8");
  return raw;
}

function readSettingsFile(): Record<string, unknown> {
  return JSON.parse(NodeFS.readFileSync(settingsPath, "utf-8")) as Record<string, unknown>;
}

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((next) => { resolve = next; });
  return { promise, resolve };
}

function realFileSystem(): SettingsFileSystem {
  return {
    readFile: (path, encoding) => NodeFSPromises.readFile(path, encoding),
    writeFile: (path, data, encoding) => NodeFSPromises.writeFile(path, data, encoding),
    rename: (from, to) => NodeFSPromises.rename(from, to),
    copyFile: (from, to, mode) => NodeFSPromises.copyFile(from, to, mode),
    mkdir: (path, options) => NodeFSPromises.mkdir(path, options),
    rm: (path, options) => NodeFSPromises.rm(path, options),
    stat: (path) => NodeFSPromises.stat(path),
  };
}

/** Holds the first temporary-file write at an external barrier until `release` is called. */
function writeBarrier() {
  const entered = deferred();
  const released = deferred();
  const writes: string[] = [];
  let held = false;
  const fileSystem: SettingsFileSystem = {
    ...realFileSystem(),
    async writeFile(path, data, encoding) {
      writes.push(data);
      if (!held) {
        held = true;
        entered.resolve();
        await released.promise;
      }
      await NodeFSPromises.writeFile(path, data, encoding);
    },
  };
  return { fileSystem, entered: entered.promise, release: released.resolve, writes };
}

function replaceSettingsFile(document: unknown): void {
  const staged = settingsPath + ".editor";
  NodeFS.writeFileSync(staged, JSON.stringify(document), "utf-8");
  NodeFS.renameSync(staged, settingsPath);
}

/** Runs `change`, then waits until a watcher of the data directory has seen settings.json change. */
async function watchedChange(change: () => void): Promise<void> {
  const seen = deferred();
  const watcher = NodeFS.watch(directory, (_event, filename) => {
    if (filename === "settings.json") seen.resolve();
  });
  try {
    change();
    await seen.promise;
    // The service debounces its watcher for 100 ms; outwait it so the event reaches the service.
    await new Promise((resolve) => setTimeout(resolve, 300));
  } finally {
    watcher.close();
  }
}

function deniedAccess(): Promise<never> {
  return Promise.reject(Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }));
}

const legacySettings = (
  engine: unknown,
  preview: Record<string, unknown> = {},
  root: Record<string, unknown> = {},
) => ({
  ...root,
  appearance: { theme: "dark" },
  preview: { ...preview, rendering: { engine } },
});

describe("SettingsService defaults", () => {
  it("uses Codex Luna when settings are missing in the agent runtime", async () => {
    vi.stubEnv("MCODE_AGENT_RUNTIME", "1");

    const settings = (await loaded()).get();

    expect(settings.model.defaults.provider).toBe("codex");
    expect(settings.model.defaults.id).toBe("gpt-5.6-luna");
    expect(NodeFS.existsSync(settingsPath)).toBe(false);
  });

  it("uses the normal Claude defaults when settings are missing outside the agent runtime", async () => {
    const settings = (await loaded()).get();

    expect(settings.model.defaults.provider).toBe("claude");
    expect(settings.model.defaults.id).toBe("claude-opus-4-8");
    expect(settings.model.defaults.reasoning).toBe(getDefaultSettings().model.defaults.reasoning);
  });

  it("preserves an explicit Claude model selection in a valid settings file", async () => {
    vi.stubEnv("MCODE_AGENT_RUNTIME", "1");
    const existing = getDefaultSettings();
    existing.model.defaults.provider = "claude";
    existing.model.defaults.id = "claude-opus-4-8";
    writeSettingsFile(existing);

    const settings = (await loaded()).get();

    expect(settings.model.defaults.provider).toBe("claude");
    expect(settings.model.defaults.id).toBe("claude-opus-4-8");
  });

  it("returns defaults for a malformed file, leaves it untouched and blocks writes", async () => {
    const raw = writeSettingsFile("{ not json");
    const listener = vi.fn();

    const service = await loaded();
    service.on("change", listener);

    expect(service.get()).toEqual(getDefaultSettings());
    expect(service.getTerminalMigrationStatus()).toEqual({ status: "blocked", reason: "malformed" });
    await expect(service.update({ appearance: { theme: "light" } })).rejects.toBeInstanceOf(SettingsWriteBlockedError);
    expect(NodeFS.readFileSync(settingsPath, "utf-8")).toBe(raw);
    expect(listener).not.toHaveBeenCalled();
  });

  it("loads defaults and blocks writes when the settings file can be neither read nor stat'd", async () => {
    const raw = writeSettingsFile({ ...getDefaultSettings(), appearance: { theme: "dark" } });

    const service = await loaded({ ...realFileSystem(), readFile: deniedAccess, stat: deniedAccess });

    expect(service.get()).toEqual(getDefaultSettings());
    expect(service.getTerminalMigrationStatus()).toEqual({ status: "blocked", reason: "malformed" });
    await expect(service.update({ appearance: { theme: "light" } })).rejects.toBeInstanceOf(SettingsWriteBlockedError);
    expect(NodeFS.readFileSync(settingsPath, "utf-8")).toBe(raw);
  });

  it("leaves no watcher running when disposed while load probes the settings file", async () => {
    writeSettingsFile(getDefaultSettings());
    const probing = deferred();
    const released = deferred();
    const service = new SettingsService({
      fileSystem: {
        ...realFileSystem(),
        async stat(path) {
          probing.resolve();
          await released.promise;
          return NodeFSPromises.stat(path);
        },
      },
    });
    const loading = service.load();
    await probing.promise;
    const watchersBefore = openWatchers.size;

    service.dispose();
    released.resolve();
    await loading;

    expect(openWatchers.size).toBe(watchersBefore);
  });

  it("refuses to read before load finishes", () => {
    const service = new SettingsService();
    services.push(service);

    expect(() => service.get()).toThrow(/before load/);
  });
});

describe("SettingsService updates", () => {
  it("persists a partial update, then publishes it to listeners and clients", async () => {
    const service = await loaded();
    const listener = vi.fn();
    service.on("change", listener);

    const updated = await service.update({ appearance: { theme: "light" } });

    expect(readSettingsFile()).toMatchObject({ appearance: { theme: "light" } });
    expect(updated.appearance.theme).toBe("light");
    expect(service.get()).toBe(updated);
    expect(listener).toHaveBeenCalledExactlyOnceWith(updated);
    expect(broadcast).toHaveBeenCalledExactlyOnceWith("settings.changed", updated);
  });

  it("stops notifying a listener after it unsubscribes", async () => {
    const service = await loaded();
    const listener = vi.fn();
    service.on("change", listener)();

    await service.update({});

    expect(listener).not.toHaveBeenCalled();
  });

  it("refuses an update that disables every provider and leaves the file alone", async () => {
    const service = await loaded();
    const disabled = Object.fromEntries(Object.keys(getDefaultSettings().provider.enabled).map((id) => [id, false]));

    await expect(service.update({ provider: { enabled: disabled } })).rejects.toThrow(/At least one provider/);
    expect(NodeFS.existsSync(settingsPath)).toBe(false);
  });

  it("queues a second partial update behind a held write and keeps both in the persisted document", async () => {
    writeSettingsFile(getDefaultSettings());
    const barrier = writeBarrier();
    const service = await loaded(barrier.fileSystem);
    const published: Settings[] = [];
    service.on("change", (next) => published.push(next));

    const first = service.update({ appearance: { theme: "light" } });
    await barrier.entered;
    const second = service.update({ agent: { defaults: { mode: "plan" } } });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(barrier.writes).toHaveLength(1);
    expect(published).toEqual([]);
    expect(readSettingsFile()).toMatchObject({ appearance: { theme: getDefaultSettings().appearance.theme } });

    barrier.release();
    await Promise.all([first, second]);

    expect(readSettingsFile()).toMatchObject({
      appearance: { theme: "light" },
      agent: { defaults: { mode: "plan" } },
    });
    expect(published.map((settings) => [settings.appearance.theme, settings.agent.defaults.mode])).toEqual([
      ["light", getDefaultSettings().agent.defaults.mode],
      ["light", "plan"],
    ]);
  });

  it("keeps the previous document and publishes nothing when the rename fails", async () => {
    const previous = getDefaultSettings();
    previous.appearance.theme = "dark";
    const raw = writeSettingsFile(previous);
    const service = await loaded({
      ...realFileSystem(),
      rename: async () => {
        throw Object.assign(new Error("EPERM: rename refused"), { code: "EPERM" });
      },
    });
    const listener = vi.fn();
    service.on("change", listener);
    const before = service.get();

    await expect(service.update({ appearance: { theme: "light" } })).rejects.toThrow("EPERM: rename refused");

    expect(NodeFS.readFileSync(settingsPath, "utf-8")).toBe(raw);
    expect(NodeFS.existsSync(settingsPath + ".tmp")).toBe(false);
    expect(listener).not.toHaveBeenCalled();
    expect(broadcast).not.toHaveBeenCalled();
    expect(service.get()).toBe(before);
  });

  it("keeps the previous document and publishes nothing when the temporary write fails", async () => {
    const raw = writeSettingsFile(getDefaultSettings());
    const service = await loaded({
      ...realFileSystem(),
      writeFile: async () => {
        throw Object.assign(new Error("ENOSPC: no space left"), { code: "ENOSPC" });
      },
    });
    const listener = vi.fn();
    service.on("change", listener);

    await expect(service.update({ appearance: { theme: "light" } })).rejects.toThrow("ENOSPC");

    expect(NodeFS.readFileSync(settingsPath, "utf-8")).toBe(raw);
    expect(listener).not.toHaveBeenCalled();
    // A later update still runs: the failed one did not wedge the owner.
    await expect(service.update({})).rejects.toThrow("ENOSPC");
  });
});

describe("SettingsService external replacement", () => {
  it("loads and publishes a settings file replaced by another process", async () => {
    writeSettingsFile(getDefaultSettings());
    const service = await loaded();
    const published: Settings[] = [];
    service.on("change", (next) => published.push(next));

    replaceSettingsFile({ ...getDefaultSettings(), appearance: { theme: "dark" } });

    await vi.waitFor(() => expect(service.get().appearance.theme).toBe("dark"), { timeout: 5_000 });
    expect(published.at(-1)?.appearance.theme).toBe("dark");
  });

  it("loads a replacement that lands during a held write once that write's rename fails", async () => {
    writeSettingsFile(getDefaultSettings());
    const barrier = writeBarrier();
    let renames = 0;
    const service = await loaded({
      ...barrier.fileSystem,
      async rename(from, to) {
        renames += 1;
        if (renames === 1) throw Object.assign(new Error("EPERM: rename refused"), { code: "EPERM" });
        await NodeFSPromises.rename(from, to);
      },
    });
    const published: Settings[] = [];
    service.on("change", (next) => published.push(next));

    const update = service.update({ appearance: { theme: "light" } });
    await barrier.entered;
    await watchedChange(() => replaceSettingsFile({ ...getDefaultSettings(), appearance: { theme: "dark" } }));
    barrier.release();

    await expect(update).rejects.toThrow("EPERM: rename refused");
    await vi.waitFor(() => expect(service.get().appearance.theme).toBe("dark"), { timeout: 5_000 });
    expect(published.map((settings) => settings.appearance.theme)).toEqual(["dark"]);

    await service.update({ agent: { defaults: { mode: "plan" } } });
    expect(readSettingsFile()).toMatchObject({ appearance: { theme: "dark" }, agent: { defaults: { mode: "plan" } } });
  }, 10_000);

  it("keeps the current settings and accepts updates when a reload read fails transiently", async () => {
    writeSettingsFile({ ...getDefaultSettings(), appearance: { theme: "dark" } });
    const readFailed = deferred();
    let failNextRead = false;
    const service = await loaded({
      ...realFileSystem(),
      async readFile(path, encoding) {
        if (failNextRead) {
          failNextRead = false;
          readFailed.resolve();
          throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
        }
        return NodeFSPromises.readFile(path, encoding);
      },
    });
    const published: Settings[] = [];
    service.on("change", (next) => published.push(next));

    failNextRead = true;
    replaceSettingsFile({ ...getDefaultSettings(), appearance: { theme: "light" } });
    await readFailed.promise;
    const updated = await service.update({ agent: { defaults: { mode: "plan" } } });

    expect(service.getTerminalMigrationStatus()).toEqual({ status: "current" });
    expect(updated.appearance.theme).toBe("dark");
    expect(published).toEqual([updated]);
    expect(readSettingsFile()).toMatchObject({ appearance: { theme: "dark" }, agent: { defaults: { mode: "plan" } } });
  }, 10_000);
});

describe("SettingsService migrations", () => {
  it("loads legacy agent limits and saves every other setting without the removed keys", async () => {
    const retained = getDefaultSettings();
    retained.appearance.theme = "dark";
    retained.agent.defaults.mode = "plan";
    retained.agent.defaults.permission = "supervised";
    retained.model.defaults.id = "custom-model";
    writeSettingsFile({
      ...retained,
      agent: { ...retained.agent, maxConcurrent: 7, guardrails: { maxBudgetUsd: 12, maxTurns: 8 } },
      model: { ...retained.model, defaults: { ...retained.model.defaults, fallbackId: "old-fallback" } },
    });

    const service = await loaded();

    expect(service.get()).toEqual(retained);
    expect(readSettingsFile()).toEqual(retained);
  });

  it.each(["webContentsView", "webview", "unknown-host"])(
    "removes legacy engine %s, validates the remainder, and persists it",
    async (engine) => {
      writeSettingsFile(legacySettings(
        engine,
        { memorySaver: { maxWarm: 5 }, unknownPreviewSetting: true },
        { unknownTopLevelSetting: true },
      ));

      const settings = (await loaded()).get();

      expect(settings.appearance.theme).toBe("dark");
      expect(settings.preview.memorySaver.maxWarm).toBe(5);
      expect(settings.preview).not.toHaveProperty("rendering");
      const persisted = readSettingsFile();
      expect(persisted).not.toHaveProperty("unknownTopLevelSetting");
      expect(persisted).not.toHaveProperty("preview.unknownPreviewSetting");
      expect(persisted).not.toHaveProperty("preview.rendering");
      expect(NodeFS.existsSync(settingsPath + ".tmp")).toBe(false);
    },
  );

  it("removes the retired Cursor usage email from persisted settings", async () => {
    writeSettingsFile({ provider: { cursor: { idleSessionTtlMinutes: 30, usageEmail: "dev@example.com" } } });

    const settings = (await loaded()).get();

    expect(settings.provider.cursor.idleSessionTtlMinutes).toBe(30);
    expect(settings.provider.cursor).not.toHaveProperty("usageEmail");
    expect(readSettingsFile()).not.toHaveProperty("provider.cursor.usageEmail");
  });

  it("removes the retired unsafe-worktree policy from persisted settings", async () => {
    writeSettingsFile({ thread: { completion: { retentionDays: 7, unsafeWorktreePolicy: "delete" } } });

    const settings = (await loaded()).get();

    expect(settings.thread.completion).toEqual({ retentionDays: 7, completeOnPrMerge: true });
    expect(readSettingsFile()).not.toHaveProperty("thread.completion.unsafeWorktreePolicy");
  });

  it("does not persist a migration when the remaining settings fail validation", async () => {
    const raw = writeSettingsFile(legacySettings("webview", { memorySaver: { maxWarm: 0 } }));

    const settings = (await loaded()).get();

    expect(settings.preview.memorySaver.maxWarm).toBe(3);
    expect(NodeFS.readFileSync(settingsPath, "utf-8")).toBe(raw);
  });

  it("retains validated settings when migration persistence fails", async () => {
    const raw = writeSettingsFile(legacySettings("webview", { memorySaver: { maxWarm: 5 } }));
    const service = await loaded({
      ...realFileSystem(),
      rename: async () => {
        throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      },
    });

    const settings = service.get();

    expect(settings.appearance.theme).toBe("dark");
    expect(settings.preview.memorySaver.maxWarm).toBe(5);
    expect(settings.preview).not.toHaveProperty("rendering");
    expect(NodeFS.readFileSync(settingsPath, "utf-8")).toBe(raw);
    expect(NodeFS.existsSync(settingsPath + ".tmp")).toBe(false);
  });

  it("does not rewrite current settings", async () => {
    const raw = writeSettingsFile({ ...getDefaultSettings(), appearance: { theme: "dark" } });
    const before = NodeFS.statSync(settingsPath).mtimeMs;

    await loaded();

    expect(NodeFS.readFileSync(settingsPath, "utf-8")).toBe(raw);
    expect(NodeFS.statSync(settingsPath).mtimeMs).toBe(before);
  });
});

describe("SettingsService Terminal settings persistence", () => {
  const backupPath = () => NodePath.join(directory, "settings.json.pre-terminal-0.0.1.bak");

  it("backs up the original document and persists the Terminal 0.0.1 migration", async () => {
    const raw = writeSettingsFile({
      appearance: { theme: "dark" },
      terminal: { scrollback: 0, confirmOnKill: "panel" },
    });

    const service = await loaded();
    const settings = service.get();

    expect(settings.meta.schemaVersion).toBe("0.0.1");
    expect(settings.terminal.behavior).toMatchObject({
      scrollback: 5_000,
      confirmOnKill: "withChildProcesses",
    });
    expect(NodeFS.readFileSync(backupPath(), "utf-8")).toBe(raw);
    expect(readSettingsFile()).toMatchObject({ meta: { schemaVersion: "0.0.1" } });
    expect(service.getTerminalMigrationStatus()).toEqual({ status: "migrated" });
  });

  it("keeps an earlier backup instead of overwriting it", async () => {
    NodeFS.writeFileSync(backupPath(), "earliest", "utf-8");
    writeSettingsFile({ terminal: { scrollback: 0, confirmOnKill: "panel" } });

    await loaded();

    expect(NodeFS.readFileSync(backupPath(), "utf-8")).toBe("earliest");
  });

  it("blocks Terminal writes when the migration cannot be persisted", async () => {
    writeSettingsFile({ terminal: { scrollback: 0, confirmOnKill: "panel" } });
    const service = await loaded({
      ...realFileSystem(),
      rename: async () => {
        throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      },
    });

    expect(service.getTerminalMigrationStatus()).toEqual({ status: "blocked", reason: "migration-write-failed" });
    await expect(service.update({ appearance: { theme: "light" } })).rejects.toBeInstanceOf(SettingsWriteBlockedError);
  });

  it("blocks writes for a future document until explicit reset repairs it", async () => {
    const raw = writeSettingsFile({ meta: { schemaVersion: "0.1.0" }, terminal: {} });
    const service = await loaded();

    expect(service.getTerminalMigrationStatus()).toEqual({ status: "blocked", reason: "future-version" });
    await expect(service.update({ appearance: { theme: "dark" } })).rejects.toBeInstanceOf(SettingsWriteBlockedError);
    expect(NodeFS.readFileSync(settingsPath, "utf-8")).toBe(raw);

    await service.resetTerminalPreferences();

    expect(service.getTerminalMigrationStatus()).toEqual({ status: "current" });
    expect(service.get().terminal.profiles).toEqual([]);
    expect(readSettingsFile()).toMatchObject({ meta: { schemaVersion: getDefaultSettings().meta.schemaVersion } });
  });

  it("preserves valid custom profiles when reset repairs a missing default reference", async () => {
    const defaults = getDefaultSettings();
    const preservedProfile = {
      id: "custom:22222222-2222-4222-8222-222222222222" as const,
      name: "Tool",
      executable: "tool",
      arguments: ["--login"],
    };
    writeSettingsFile({
      ...defaults,
      terminal: {
        ...defaults.terminal,
        defaultProfileId: "custom:11111111-1111-4111-8111-111111111111",
        profiles: [preservedProfile],
      },
    });
    const service = await loaded();

    const reset = await service.resetTerminalPreferences();

    expect(reset.defaultProfileId).toBe("automatic");
    expect(reset.profiles).toEqual([preservedProfile]);
    expect(service.getTerminalMigrationStatus()).toEqual({ status: "current" });
  });

  it("resets preferences while preserving custom profiles", async () => {
    const service = await loaded();
    const profile = {
      id: "custom:11111111-1111-4111-8111-111111111111" as const,
      name: "Tool",
      executable: "tool",
      arguments: [],
    };
    await service.updateTerminalSettings((current) => ({
      ...current,
      defaultProfileId: profile.id,
      profiles: [profile],
      presentation: { ...current.presentation, fontSize: "xl" },
    }));

    const reset = await service.resetTerminalPreferences();

    expect(reset.defaultProfileId).toBe("automatic");
    expect(reset.presentation.fontSize).toBe("sm");
    expect(reset.profiles).toEqual([profile]);
    expect(readSettingsFile()).toMatchObject({ terminal: { defaultProfileId: "automatic", profiles: [profile] } });
  });
});
