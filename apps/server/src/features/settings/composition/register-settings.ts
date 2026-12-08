import { type DependencyContainer } from "tsyringe";

import { SettingsService } from "../settings-service.js";

/** Register the user settings service and its string-keyed alias. */
export function registerSettingsService(container: DependencyContainer, service = new SettingsService()): void {
  container.registerInstance(SettingsService, service);
  container.register("SettingsService", {
    useFactory: (c) => c.resolve(SettingsService),
  });
}
