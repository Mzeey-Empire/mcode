/** Decide whether database work should hold the main window for this launch. */
export function classifyLaunch(input: { recordedVersion: string | null; currentVersion: string; databaseExists: boolean }): "same" | "updated" | "fresh" {
  if (input.recordedVersion === input.currentVersion) return "same";
  return input.recordedVersion === null && !input.databaseExists ? "fresh" : "updated";
}

