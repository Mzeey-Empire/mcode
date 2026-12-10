import { SettingsService } from "../settings-service.js";

/** Build the shared user settings service. */
export function createSettingsService(): SettingsService {
  return new SettingsService();
}
