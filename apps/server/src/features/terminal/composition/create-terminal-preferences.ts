import type { Database } from "bun:sqlite";
import type { HostRuntime } from "@mcode/shared/node/host-runtime";
import type { ApplicationDatabaseWriter } from "../../../runtime/persistence/sqlite/application-database-writer.js";
import type { SettingsService } from "../../settings/settings-service.js";
import { WorkspaceTerminalPreferencesService } from "../preferences/workspace-terminal-preferences-service.js";
import { TerminalProfileService, createTerminalProfileServiceOptions } from "../profiles/terminal-profile-service.js";

/** Build shared terminal preferences and profile discovery with explicit host facts. */
export function createTerminalPreferences(deps: {
  readonly database: Database;
  readonly writer: ApplicationDatabaseWriter;
  readonly settings: SettingsService;
  readonly hostRuntime: HostRuntime;
}) {
  const preferences = new WorkspaceTerminalPreferencesService(deps.database, deps.writer);
  const profiles = new TerminalProfileService(
    deps.settings,
    preferences,
    createTerminalProfileServiceOptions(deps.hostRuntime.platform),
  );
  return { preferences, profiles };
}
