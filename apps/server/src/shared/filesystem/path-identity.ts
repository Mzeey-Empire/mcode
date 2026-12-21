import * as NodePath from "node:path";
import * as NodeFSPromises from "node:fs/promises";

const MAX_CANONICALIZE_DEPTH = 64;

/** Remove the Windows extended-length namespace while preserving the filesystem path. */
export function stripWindowsPathNamespace(value: string, platform: NodeJS.Platform): string {
  if (platform !== "win32") return value;
  if (/^\\\\\?\\UNC\\/i.test(value)) return `\\\\${value.slice(8)}`;
  if (/^\\\\\?\\[A-Za-z]:\\/i.test(value)) return value.slice(4);
  return value;
}

/** Normalize a path for identity comparisons across Windows path spellings without blocking I/O. */
export async function normalizePathForComparisonAsync(value: string, platform: NodeJS.Platform): Promise<string> {
  return toComparisonIdentity(await canonicalizePathForComparisonAsync(value, platform), platform);
}

function toComparisonIdentity(canonical: string, platform: NodeJS.Platform): string {
  const normalized = canonical.replace(/\\/g, "/").replace(/\/+$/, "");
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

/** Resolve existing Windows path segments so short and long aliases share one identity. */
async function canonicalizePathForComparisonAsync(value: string, platform: NodeJS.Platform): Promise<string> {
  const lexical = NodePath.resolve(stripWindowsPathNamespace(value, platform));
  if (platform !== "win32") return lexical;

  let cursor = lexical;
  const missing: string[] = [];
  for (let depth = 0; depth < MAX_CANONICALIZE_DEPTH; depth += 1) {
    try {
      // libuv resolves Windows 8.3 aliases and links to their long canonical spelling.
      return NodePath.resolve(stripWindowsPathNamespace(await NodeFSPromises.realpath(cursor), platform), ...missing);
    } catch {
      const parent = NodePath.dirname(cursor);
      if (parent === cursor) return lexical;
      missing.unshift(NodePath.basename(cursor));
      cursor = parent;
    }
  }
  return lexical;
}

/** Normalize a canonical path for filesystem operations without changing its casing. */
export function normalizeFilesystemPath(value: string, platform: NodeJS.Platform): string {
  return NodePath.resolve(stripWindowsPathNamespace(value, platform));
}
