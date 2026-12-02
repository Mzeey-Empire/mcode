/** The path a folder browser opens at for a Location: that folder, ending in a separator so its folders list. */
export function browseStart(location: string): string {
  const trimmed = location.trim();
  if (trimmed === "") return "~/";
  if (/[\\/]$/.test(trimmed)) return trimmed;
  return `${trimmed}${trimmed.includes("\\") && !trimmed.includes("/") ? "\\" : "/"}`;
}
