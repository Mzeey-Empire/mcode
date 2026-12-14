import { SettingsService } from "../settings-service.js";

/** Loads shared settings before consumers read the committed snapshot. */
export async function createSettingsService(): Promise<SettingsService> {
  const settings = new SettingsService();
  await settings.load();
  return settings;
}
