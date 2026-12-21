/**
 * User settings service.
 * Reads and writes settings.json from the Mcode data directory,
 * watches for external changes, and broadcasts updates to connected clients.
 * One serialized owner awaits every disk operation, so overlapping updates
 * cannot lose each other and a change is published only after it is persisted.
 */

import { Context, Data, Effect, Layer } from "effect";
import { startBoundary, startTimeout } from "@mcode/shared/effect";
import * as NodeFS from "node:fs";
import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";

import { SettingsSchema, getDefaultSettings, type Settings, type PartialSettings } from "@mcode/contracts/models/settings";
import { type TerminalPreferencesUpdate, type TerminalSettings, type TerminalProfileRecovery, getDefaultTerminalSettingsDocument } from "@mcode/contracts/models/terminal-settings";
import { type TerminalCustomProfile, TerminalProfileReferenceSchema, TerminalCustomProfileSchema } from "@mcode/contracts/models/terminal";
import { getMcodeDir, logger } from "@mcode/shared";
import { broadcast } from "../../application/transport/push.js";
import { migrateTerminalSettingsDocument } from "../terminal/preferences/terminal-settings-migration.js";

const SETTINGS_MAX_BYTES = 512 * 1_024;
const TERMINAL_SETTINGS_BACKUP_NAME = "settings.json.pre-terminal-0.0.1.bak";

/** Raised when a malformed or future settings file must remain untouched. */
export class SettingsWriteBlockedError extends Error {
  readonly code = "SETTINGS_WRITE_BLOCKED" as const;

  constructor() {
    super("Settings writes are blocked until the settings file is repaired or reset");
    this.name = "SettingsWriteBlockedError";
  }
}

/** A settings update failed schema validation. */
export class InvalidSettings extends Data.TaggedError("InvalidSettings")<{ readonly message: string }> {}

/** An update would leave the server without an enabled provider. */
export class EveryProviderDisabled extends Data.TaggedError("EveryProviderDisabled")<{ readonly message: string }> {}

/** An atomic settings write failed. */
export class SettingsWriteFailed extends Data.TaggedError("SettingsWriteFailed")<{ readonly message: string }> {}

/** A damaged settings document must be repaired before it can be updated. */
export class SettingsWritesBlocked extends Data.TaggedError("SettingsWritesBlocked")<{ readonly message: string }> {}

/** Expected failures of a settings update at the RPC boundary. */
export type SettingsUpdateError = InvalidSettings | EveryProviderDisabled | SettingsWriteFailed | SettingsWritesBlocked;

/**
 * Deep-merge two plain objects. Primitive values and arrays in `source`
 * overwrite those in `target`; nested plain objects are merged recursively.
 */
function deepMerge<T extends Record<string, unknown>>(
  target: T,
  source: Record<string, unknown>,
): T {
  const result = { ...target };

  for (const key of Object.keys(source)) {
    const srcVal = source[key];
    const tgtVal = (result as Record<string, unknown>)[key];

    if (
      srcVal !== null &&
      typeof srcVal === "object" &&
      !Array.isArray(srcVal) &&
      tgtVal !== null &&
      typeof tgtVal === "object" &&
      !Array.isArray(tgtVal)
    ) {
      (result as Record<string, unknown>)[key] = deepMerge(
        tgtVal as Record<string, unknown>,
        srcVal as Record<string, unknown>,
      );
    } else {
      (result as Record<string, unknown>)[key] = srcVal;
    }
  }

  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function removeLegacyPreviewRenderingSetting(value: unknown): {
  readonly changed: boolean;
  readonly document: unknown;
} {
  if (!isRecord(value) || !isRecord(value.preview)) {
    return { changed: false, document: value };
  }

  if (!Object.prototype.hasOwnProperty.call(value.preview, "rendering")) {
    return { changed: false, document: value };
  }

  const preview = { ...value.preview };
  delete preview.rendering;
  const document = { ...value };
  if (Object.keys(preview).length === 0) {
    delete document.preview;
  } else {
    document.preview = preview;
  }
  return { changed: true, document };
}

function removeLegacyUnsafeWorktreePolicy(value: unknown): {
  readonly changed: boolean;
  readonly document: unknown;
} {
  if (!isRecord(value) || !isRecord(value.thread) || !isRecord(value.thread.completion)) {
    return { changed: false, document: value };
  }
  if (!Object.prototype.hasOwnProperty.call(value.thread.completion, "unsafeWorktreePolicy")) {
    return { changed: false, document: value };
  }

  const completion = { ...value.thread.completion };
  delete completion.unsafeWorktreePolicy;
  const thread = { ...value.thread };
  if (Object.keys(completion).length === 0) {
    delete thread.completion;
  } else {
    thread.completion = completion;
  }
  const document = { ...value };
  if (Object.keys(thread).length === 0) {
    delete document.thread;
  } else {
    document.thread = thread;
  }
  return { changed: true, document };
}

function removeLegacyCursorUsageEmailSetting(value: unknown): {
  readonly changed: boolean;
  readonly document: unknown;
} {
  if (!isRecord(value) || !isRecord(value.provider) || !isRecord(value.provider.cursor)) {
    return { changed: false, document: value };
  }
  if (!Object.prototype.hasOwnProperty.call(value.provider.cursor, "usageEmail")) {
    return { changed: false, document: value };
  }

  const cursor = { ...value.provider.cursor };
  delete cursor.usageEmail;
  const provider = { ...value.provider };
  if (Object.keys(cursor).length === 0) {
    delete provider.cursor;
  } else {
    provider.cursor = cursor;
  }
  const document = { ...value };
  if (Object.keys(provider).length === 0) {
    delete document.provider;
  } else {
    document.provider = provider;
  }
  return { changed: true, document };
}

function removeLegacyAgentLimits(value: unknown): {
  readonly changed: boolean;
  readonly document: unknown;
} {
  if (!isRecord(value)) {
    return { changed: false, document: value };
  }
  const document = { ...value };
  let changed = false;
  if (isRecord(value.agent) && ("maxConcurrent" in value.agent || "guardrails" in value.agent)) {
    const agent = { ...value.agent };
    delete agent.maxConcurrent;
    delete agent.guardrails;
    document.agent = agent;
    changed = true;
  }
  if (isRecord(value.model) && isRecord(value.model.defaults) && "fallbackId" in value.model.defaults) {
    const defaults = { ...value.model.defaults };
    delete defaults.fallbackId;
    document.model = { ...value.model, defaults };
    changed = true;
  }
  return { changed, document };
}

function getSettingsDefaults(): Settings {
  const defaults = getDefaultSettings();
  if (process.env.MCODE_AGENT_RUNTIME !== "1") {
    return defaults;
  }

  return {
    ...defaults,
    model: {
      ...defaults.model,
      defaults: {
        ...defaults.model.defaults,
        provider: "codex",
        id: "gpt-5.6-luna",
      },
    },
  };
}

/**
 * Filesystem operations the settings owner awaits. Production uses
 * `node:fs/promises`; a test can wrap it to hold one operation at an I/O barrier.
 */
export interface SettingsFileSystem {
  readFile(path: string, encoding: "utf-8"): Promise<string>;
  writeFile(path: string, data: string, encoding: "utf-8"): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  copyFile(from: string, to: string, mode: number): Promise<void>;
  mkdir(path: string, options: { recursive: true }): Promise<unknown>;
  rm(path: string, options: { force: true }): Promise<void>;
  stat(path: string): Promise<unknown>;
}

function errorCode(error: unknown): unknown {
  return error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
}

/** Terminal settings migration state reported to settings and Terminal callers. */
export type TerminalMigrationStatus =
  | { readonly status: "current" | "migrated" }
  | {
      readonly status: "blocked";
      readonly reason:
        | "malformed"
        | "future-version"
        | "missing-profile-reference"
        | "migration-write-failed";
    };

/**
 * Manages persistent user settings stored as JSON on disk.
 * Provides get/update operations with Zod validation and broadcasts
 * changes to all connected WebSocket clients.
 *
 * Every mutation and every reload runs through one promise queue, which orders
 * read, merge, write, snapshot update and publication. `get()` returns the
 * snapshot that queue last committed, so serving reads never touch the disk;
 * `load()` must finish before the first `get()`.
 */
class SettingsState {
  private readonly filePath: string;
  private readonly fs: SettingsFileSystem;
  private watcher: NodeFS.FSWatcher | null = null;
  private stopWatcher: (() => void) | null = null;
  private debounceTimer: (() => void) | null = null;
  private disposed = false;

  /** Text of the settings file when this owner last read or wrote it; null when it found none. */
  private persistedText: string | null = null;

  /** Settings the owner last committed: the persisted document, or defaults when the file is missing or unusable. */
  private snapshot: Settings | null = null;

  /** Tail of the owner queue; each operation starts after the previous one settles. */
  private queue: Promise<void> = Promise.resolve();

  /** Whether the parent directory has already been created, to avoid redundant mkdir calls. */
  private dirEnsured = false;

  /** In-process change listeners registered via `on("change", cb)`. */
  private changeListeners: Array<(next: Settings) => void> = [];
  private terminalMigrationStatus: TerminalMigrationStatus = { status: "current" };
  private blockedTerminalProfiles: readonly TerminalCustomProfile[] = [];
  private blockedTerminalProfileReference: TerminalProfileRecovery["unavailableProfileId"] = null;

  constructor(options: { readonly fileSystem?: SettingsFileSystem } = {}) {
    this.filePath = NodePath.join(getMcodeDir(), "settings.json");
    this.fs = options.fileSystem ?? NodeFSPromises;
  }

  /**
   * Read, validate and migrate the settings file, then start watching it.
   * A missing or malformed file loads Runtime-aware defaults instead of failing.
   */
  load(): Promise<void> {
    return this.serialize(async () => {
      const read = await this.readSettingsFile();
      if (read.ok) {
        this.snapshot = await this.adoptSettingsText(read.text);
      } else {
        // An unreadable file must stay untouched until it is repaired or reset.
        this.persistedText = null;
        this.blockTerminalMigration("malformed");
        this.snapshot = getSettingsDefaults();
      }
      await this.startWatching();
    });
  }

  /**
   * Return the settings the owner last committed. Never touches the disk.
   * Throws when called before `load()` has finished.
   */
  get(): Settings {
    if (this.snapshot === null) {
      throw new Error("SettingsService.get() was called before load() finished");
    }
    return this.snapshot;
  }

  /**
   * Deep-merge a partial settings object into the current settings,
   * write the result to disk, and broadcast a `settings.changed` push event.
   * Returns the merged settings with defaults applied.
   */
  update(partial: PartialSettings): Promise<Settings> {
    return this.serialize(async () => {
      this.assertWritesAllowed();
      const merged = deepMerge(
        this.get() as unknown as Record<string, unknown>,
        partial as Record<string, unknown>,
      );

      // Validate and strip unknown keys before writing to disk
      const result = SettingsSchema().safeParse(merged);
      if (!result.success) throw new InvalidSettings({ message: result.error.message });
      const validated = result.data;

      // Refuse updates that would disable every provider, which would render the app
      // unusable (every sendMessage would throw ProviderDisabledError). The UI enforces
      // this too, but a direct RPC call would otherwise bypass it.
      const anyEnabled = Object.values(validated.provider.enabled).some(Boolean);
      if (!anyEnabled) {
        throw new EveryProviderDisabled({ message: "At least one provider must remain enabled" });
      }

      await this.persistValidatedSettings(validated);
      return validated;
    });
  }

  /** Returns the current Terminal settings migration state. */
  getTerminalMigrationStatus(): TerminalMigrationStatus {
    this.get();
    return this.terminalMigrationStatus;
  }

  /** Returns bounded recovery data for a blocked Terminal settings document. */
  getTerminalRecoveryState(): TerminalProfileRecovery | null {
    const status = this.getTerminalMigrationStatus();
    if (status.status !== "blocked") return null;
    return {
      status: "blocked",
      reason: status.reason,
      blockedProfiles: [...this.blockedTerminalProfiles],
      unavailableProfileId: this.blockedTerminalProfileReference,
    };
  }

  /**
   * Replaces the Terminal subtree with `change(current)` and persists the complete
   * settings document. `change` runs inside the owner, so it sees every earlier update.
   */
  updateTerminalSettings(change: (current: TerminalSettings) => TerminalSettings): Promise<TerminalSettings> {
    return this.serialize(() => this.replaceTerminalSettings(change(this.writableTerminalSettings())));
  }

  /** Applies presentation, behavior, or accessibility changes through the dedicated Terminal seam. */
  updateTerminalPreferences(update: TerminalPreferencesUpdate): Promise<TerminalSettings> {
    return this.serialize(() => {
      const current = this.writableTerminalSettings();
      return this.replaceTerminalSettings({
        ...current,
        presentation: { ...current.presentation, ...update.presentation },
        behavior: { ...current.behavior, ...update.behavior },
        accessibility: { ...current.accessibility, ...update.accessibility },
      });
    });
  }

  /** Restores Terminal preferences and default selection while preserving custom profiles. */
  resetTerminalPreferences(): Promise<TerminalSettings> {
    return this.serialize(async () => {
      if (this.getTerminalMigrationStatus().status === "blocked") {
        const defaults = getDefaultSettings();
        const repaired = {
          ...defaults,
          terminal: {
            ...defaults.terminal,
            profiles: [...this.blockedTerminalProfiles],
          },
        };
        await this.persistValidatedSettings(repaired);
        this.terminalMigrationStatus = { status: "current" };
        this.clearBlockedTerminalRecovery();
        return repaired.terminal;
      }

      const current = this.get().terminal;
      const defaults = getDefaultTerminalSettingsDocument().terminal;
      return this.replaceTerminalSettings({
        ...defaults,
        profiles: current.profiles,
      });
    });
  }

  /** Runs `operation` after every earlier owner operation has settled. */
  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    if (this.disposed) return Promise.reject(new Error("SettingsService has been disposed"));
    const result = this.queue.then(operation);
    // The caller receives the outcome; the queue only needs to know it settled.
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  private writableTerminalSettings(): TerminalSettings {
    this.assertWritesAllowed();
    return this.get().terminal;
  }

  private async replaceTerminalSettings(terminal: TerminalSettings): Promise<TerminalSettings> {
    const validated = SettingsSchema().parse({ ...this.get(), terminal });
    await this.persistValidatedSettings(validated);
    return validated.terminal;
  }

  private assertWritesAllowed(): void {
    if (this.getTerminalMigrationStatus().status === "blocked") {
      throw new SettingsWriteBlockedError();
    }
  }

  /** Reads the settings file; `text` is null when the file does not exist. */
  private async readSettingsFile(): Promise<
    { readonly ok: true; readonly text: string | null } | { readonly ok: false; readonly error: unknown }
  > {
    try {
      return { ok: true, text: await this.fs.readFile(this.filePath, "utf-8") };
    } catch (error) {
      return errorCode(error) === "ENOENT" ? { ok: true, text: null } : { ok: false, error };
    }
  }

  /** Validates and migrates `raw` as the file's current text; a missing file (null) means first run. */
  private async adoptSettingsText(raw: string | null): Promise<Settings> {
    this.persistedText = raw;
    if (raw === null) {
      this.terminalMigrationStatus = { status: "current" };
      this.clearBlockedTerminalRecovery();
      return getSettingsDefaults();
    }
    if (Buffer.byteLength(raw, "utf8") > SETTINGS_MAX_BYTES) {
      this.blockTerminalMigration("malformed");
      return getSettingsDefaults();
    }
    let document: unknown;
    try {
      document = JSON.parse(raw);
    } catch {
      this.blockTerminalMigration("malformed");
      return getSettingsDefaults();
    }
    return (await this.readSettingsDocument(document)) ?? getSettingsDefaults();
  }

  private async readSettingsDocument(parsed: unknown): Promise<Settings | null> {
    const previewMigration = removeLegacyPreviewRenderingSetting(parsed);
    const worktreeMigration = removeLegacyUnsafeWorktreePolicy(previewMigration.document);
    const cursorUsageEmailMigration = removeLegacyCursorUsageEmailSetting(worktreeMigration.document);
    const agentLimitsMigration = removeLegacyAgentLimits(cursorUsageEmailMigration.document);
    const terminalMigration = migrateTerminalSettingsDocument(agentLimitsMigration.document);
    if (terminalMigration.status === "blocked") {
      this.blockTerminalMigration(terminalMigration.reason, terminalMigration.original);
      logger.warn("Settings file failed Terminal migration, returning temporary defaults", {
        reason: terminalMigration.reason,
      });
      return null;
    }

    const result = SettingsSchema().safeParse(terminalMigration.document);
    if (!result.success) {
      logger.warn("Settings file failed validation, returning defaults", {
        error: result.error.message,
      });
      this.clearBlockedTerminalRecovery();
      return null;
    }

    const migratedTerminalSettings = terminalMigration.status === "migrated";
    this.clearBlockedTerminalRecovery();
    this.terminalMigrationStatus = { status: terminalMigration.status };
    await this.persistSettingsMigration(
      result.data,
      previewMigration.changed
        || worktreeMigration.changed
        || cursorUsageEmailMigration.changed
        || agentLimitsMigration.changed
        || migratedTerminalSettings,
      migratedTerminalSettings,
    );
    return result.data;
  }

  private async persistSettingsMigration(
    settings: Settings,
    shouldPersist: boolean,
    requiresBackup: boolean,
  ): Promise<void> {
    if (!shouldPersist) return;
    try {
      if (requiresBackup) await this.preserveTerminalMigrationBackup();
      await this.writeAtomically(settings);
    } catch (error) {
      if (requiresBackup) {
        this.terminalMigrationStatus = {
          status: "blocked",
          reason: "migration-write-failed",
        };
      }
      logger.warn("Failed to persist migrated settings", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private blockTerminalMigration(
    reason: "malformed" | "future-version" | "missing-profile-reference",
    original?: unknown,
  ): void {
    this.terminalMigrationStatus = { status: "blocked", reason };
    this.blockedTerminalProfiles = reason === "missing-profile-reference"
      ? parseBlockedTerminalProfiles(original)
      : [];
    this.blockedTerminalProfileReference = reason === "missing-profile-reference"
      ? parseBlockedTerminalProfileReference(original)
      : null;
  }

  private clearBlockedTerminalRecovery(): void {
    this.blockedTerminalProfiles = [];
    this.blockedTerminalProfileReference = null;
  }

  private async persistValidatedSettings(validated: Settings): Promise<void> {
    try {
      await this.writeAtomically(validated);
    } catch (cause) {
      throw new SettingsWriteFailed({ message: cause instanceof Error ? cause.message : String(cause) });
    }
    this.snapshot = validated;
    this.publish(validated);
  }

  private publish(settings: Settings): void {
    broadcast("settings.changed", settings);
    for (const cb of this.changeListeners) {
      try {
        cb(settings);
      } catch (err) {
        logger.warn("SettingsService change listener threw", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  private async preserveTerminalMigrationBackup(): Promise<void> {
    const backupPath = NodePath.join(NodePath.dirname(this.filePath), TERMINAL_SETTINGS_BACKUP_NAME);
    try {
      // COPYFILE_EXCL keeps the first backup, which holds the pre-migration document.
      await this.fs.copyFile(this.filePath, backupPath, NodeFS.constants.COPYFILE_EXCL);
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
    }
  }

  private async writeAtomically(document: unknown): Promise<void> {
    if (!this.dirEnsured) {
      await this.fs.mkdir(NodePath.dirname(this.filePath), { recursive: true });
      this.dirEnsured = true;
      // If the directory didn't exist at load, the watcher could not be armed.
      // Now that the directory exists, arm it so future external edits are observed.
      if (this.watcher === null) {
        await this.startWatching();
      }
    }

    // Atomic write: write to a temp file then rename to avoid partial reads.
    const tmpPath = this.filePath + ".tmp";
    const text = JSON.stringify(document, null, 2);
    try {
      await this.fs.writeFile(tmpPath, text, "utf-8");
      await this.fs.rename(tmpPath, this.filePath);
    } catch (err) {
      try {
        await this.fs.rm(tmpPath, { force: true });
      } catch (cleanupError) {
        logger.warn("Failed to remove the temporary settings file", {
          error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
        });
      }
      throw err;
    }
    this.persistedText = text;
  }

  /** Like `existsSync`, any stat failure counts as absent, so the watcher falls back to the directory. */
  private async fileExists(): Promise<boolean> {
    try {
      await this.fs.stat(this.filePath);
      return true;
    } catch (error) {
      if (errorCode(error) !== "ENOENT") {
        logger.warn("Failed to stat the settings file, watching its directory instead", {
          code: errorCode(error),
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return false;
    }
  }

  /**
   * Subscribe to in-process settings changes. Called whenever settings are
   * updated via `update()` or reloaded after an external file edit. Returns
   * an unsubscribe function.
   */
  on(event: "change", cb: (next: Settings) => void): () => void {
    void event;
    this.changeListeners.push(cb);
    return () => {
      this.changeListeners = this.changeListeners.filter((l) => l !== cb);
    };
  }

  /** Stops new work and observation, then drains accepted operations before releasing listeners. */
  async dispose(): Promise<void> {
    this.disposed = true;
    this.stopWatching();
    await this.queue;
    this.changeListeners = [];
  }

  private stopWatching(): void {
    if (this.debounceTimer) {
      this.debounceTimer();
      this.debounceTimer = null;
    }
    if (this.watcher) {
      this.stopWatcher?.();
      this.stopWatcher = null;
      this.watcher = null;
    }
  }

  /**
   * Watch the settings file (or its parent directory) for external changes.
   * When the file changes, the owner re-reads it and broadcasts `settings.changed`.
   * Debounced at 100ms to avoid double-fires from editors that write + rename.
   */
  private async startWatching(): Promise<void> {
    if (this.disposed) return;
    const watchTarget = await this.fileExists() ? this.filePath : NodePath.dirname(this.filePath);
    // dispose() may have run during the probe; a watcher created now would never be closed.
    if (this.disposed) return;
    // Loading can arm the watcher from inside a migration write; never leave a second one running.
    this.stopWatching();

    this.stopWatcher = startBoundary(Effect.callback<void>((resume) => {
      try {
        const watcher = NodeFS.watch(watchTarget, (_eventType, filename) => {
          // When watching the directory, only react to the settings file.
          // `filename` can be null on some platforms (e.g. Linux inotify edge cases);
          // treat null as "unknown file" and let it through rather than silently dropping.
          if (
            watchTarget !== this.filePath &&
            filename !== null &&
            filename !== "settings.json"
          ) {
            return;
          }

          if (this.debounceTimer) {
            this.debounceTimer();
          }

          this.debounceTimer = startTimeout(100, () => {
            this.debounceTimer = null;
            this.serialize(() => this.reloadAfterExternalChange(watchTarget)).catch((error: unknown) => {
              logger.warn("Failed to reload settings after an external change", {
                error: error instanceof Error ? error.message : String(error),
              });
            });
          });
        });
        this.watcher = watcher;
        return Effect.sync(() => watcher.close());
      } catch (err) {
        logger.warn("Failed to watch settings file", {
          error: err instanceof Error ? err.message : String(err),
        });
        resume(Effect.void);
      }
    }));
  }

  private async reloadAfterExternalChange(watchTarget: string): Promise<void> {
    if (this.disposed) return;
    const exists = await this.fileExists();
    // If we were watching the file directly but it no longer exists
    // (e.g. the user deleted or replaced it), fall back to watching
    // the parent directory so we can recover when it reappears.
    if (watchTarget === this.filePath && !exists) {
      this.stopWatching();
      await this.startWatching();
      return;
    }

    const read = await this.readSettingsFile();
    if (!read.ok) {
      // Editors and scanners briefly hold the file on Windows; keep the committed settings
      // rather than falling back to defaults, and let the next file event reload.
      logger.warn("Failed to read the settings file after an external change, keeping the current settings", {
        code: errorCode(read.error),
        error: read.error instanceof Error ? read.error.message : String(read.error),
      });
    } else if (read.text === null || read.text !== this.persistedText) {
      // The snapshot already reflects persistedText, so only different text is adopted and published.
      const settings = await this.adoptSettingsText(read.text);
      this.snapshot = settings;
      this.publish(settings);
    }

    // If we started watching the directory and the file now exists,
    // switch to watching the file directly for more precise events.
    if (watchTarget !== this.filePath && exists) {
      this.stopWatching();
      await this.startWatching();
    }
  }
}

/** Promise compatibility facade over settings owned by the server layer, with synchronous snapshot reads. */
export class SettingsService {
  private readonly state: SettingsState;
  private readonly scopeOwned: boolean;

  constructor(options: { readonly fileSystem?: SettingsFileSystem; readonly state?: SettingsState } = {}) {
    this.state = options.state ?? new SettingsState(options);
    this.scopeOwned = options.state !== undefined;
  }

  /** Loads settings before synchronous snapshot consumers are constructed. */
  load(): Promise<void> {
    return this.state.load();
  }

  /** Reads the current validated snapshot. */
  get(): Settings {
    return this.state.get();
  }
  /** Merges, validates and persists a settings update. */
  update(partial: PartialSettings): Promise<Settings> {
    return this.state.update(partial);
  }
  /** Reads the Terminal migration state. */
  getTerminalMigrationStatus() {
    return this.state.getTerminalMigrationStatus();
  }
  /** Reads recovery information for a blocked Terminal document. */
  getTerminalRecoveryState() {
    return this.state.getTerminalRecoveryState();
  }
  /** Updates the Terminal subtree within the serialized settings owner. */
  updateTerminalSettings(change: (current: TerminalSettings) => TerminalSettings) {
    return this.state.updateTerminalSettings(change);
  }
  /** Updates Terminal preferences. */
  updateTerminalPreferences(update: TerminalPreferencesUpdate) {
    return this.state.updateTerminalPreferences(update);
  }
  /** Restores the default Terminal preferences. */
  resetTerminalPreferences() {
    return this.state.resetTerminalPreferences();
  }
  /** Subscribes to the same snapshot used by Effect operations. */
  on(event: "change", cb: (next: Settings) => void) {
    return this.state.on(event, cb);
  }
  /** The server runtime owns scoped watchers; standalone callers own their instance. */
  async dispose(): Promise<void> {
    if (!this.scopeOwned) await this.state.dispose();
  }

  /** Reads settings inside the server runtime. */
  readonly getEffect = Effect.sync(() => this.get());

  /** Preserves expected update failures in the Effect error channel. */
  updateEffect(partial: PartialSettings): Effect.Effect<Settings, SettingsUpdateError> {
    return Effect.tryPromise({
      try: () => this.update(partial),
      catch: (error) => error,
    }).pipe(Effect.catch((error) => {
      if (error instanceof SettingsWriteBlockedError) {
        return Effect.fail(new SettingsWritesBlocked({ message: error.message }));
      }
      if (error instanceof InvalidSettings || error instanceof EveryProviderDisabled || error instanceof SettingsWriteFailed) {
        return Effect.fail<SettingsUpdateError>(error);
      }
      return Effect.die(error);
    }));
  }
}

/** Settings and their scoped file observation, shared with synchronous consumers. */
export class SettingsEffects extends Context.Service<SettingsEffects, SettingsService>()("@mcode/server/Settings") {}

/** Builds the server's settings instance and owns its watcher until runtime disposal. */
export const SettingsLive = Layer.effect(SettingsEffects)(Effect.gen(function* () {
  const state = yield* Effect.acquireRelease(
    Effect.sync(() => new SettingsState()),
    (state) => Effect.promise(() => state.dispose()),
  );
  yield* Effect.tryPromise(() => state.load()).pipe(Effect.orDie);
  return new SettingsService({ state });
}));

function parseBlockedTerminalProfiles(value: unknown): readonly TerminalCustomProfile[] {
  if (!isRecord(value) || !isRecord(value.terminal)) return [];
  const result = TerminalCustomProfileSchema().array().max(32).safeParse(value.terminal.profiles);
  if (!result.success || new Set(result.data.map((profile) => profile.id)).size !== result.data.length) {
    return [];
  }
  return result.data;
}

function parseBlockedTerminalProfileReference(
  value: unknown,
): TerminalProfileRecovery["unavailableProfileId"] {
  if (!isRecord(value) || !isRecord(value.terminal)) return null;
  const result = TerminalProfileReferenceSchema().safeParse(value.terminal.defaultProfileId);
  return result.success ? result.data : null;
}
