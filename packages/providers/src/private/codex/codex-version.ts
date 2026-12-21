import type { ProviderProcessRunner } from "../../host-ports.js";
import { isSemver } from "../../version-policy.js";

/** Shell metacharacters that must not appear in a CLI path passed to `shell: true`. */
const SHELL_METACHAR_RE = /[;&|`$(){}!<>"'\s\n\r]/;

function parseVersion(output: string): string | null {
  return output.trim().split(/\s+/).find(isSemver) ?? null;
}

function isVersionTimeout(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if ("code" in error && error.code === "ETIMEDOUT") return true;
  // execFile reports a timeout as a killed process, while spawnSync used ETIMEDOUT.
  return "killed" in error && error.killed === true && "code" in error && error.code === null;
}

/**
 * Cached version check results keyed by cliPath. Successes are cached for the
 * app lifetime: the check is a min-version gate, and a CLI upgrade mid-run
 * cannot move below the minimum. Failures are never cached, so a user fixing
 * a broken install recovers on the next send. The cache is warmed off the
 * send path at startup via {@link warmCodexVersionCache}.
 */
const versionCache = new Map<string, { result: Awaited<ReturnType<typeof checkCodexVersion>>; checkedAt: number }>();

/**
 * The CLI path most recently checked or warmed. Both run with the configured path (at
 * startup, on a settings change, and on every send), so this tracks the CLI in use.
 */
let currentCliPath: string | null = null;
let replayVersion: string | null = null;

function isReplay(): boolean {
  return process.env.NODE_ENV === "development" && process.env.MCODE_PROVIDER_REPLAY_MODE === "replay";
}

function cachedVersionResult(cliPath: string): Awaited<ReturnType<typeof checkCodexVersion>> | undefined {
  // The recording owns replay capabilities, regardless of the installed CLI or its cached version.
  if (isReplay()) {
    return replayVersion === null ? { ok: false, error: "Codex version probe unavailable in replay" }
      : { ok: true, version: replayVersion };
  }
  return versionCache.get(cliPath)?.result;
}

/**
 * The cached version for the given path, defaulting to the CLI in use. Never spawns.
 */
export function currentCodexVersion(cliPath = currentCliPath): string | null {
  if (isReplay()) return replayVersion;
  const cached = cliPath === null ? undefined : versionCache.get(cliPath)?.result;
  return cached?.ok ? cached.version : null;
}

/**
 * Checks whether the Codex CLI is reachable and returns its version string.
 *
 * Runs `<cliPath> --version` through the host runner with a 5-second timeout.
 * `shell: true` is required on Windows to resolve `.cmd` shims from npm
 * global installs.
 *
 * @param cliPath - Absolute path to the Codex CLI binary, or `"codex"` to
 *   rely on PATH resolution.
 * @returns `{ ok: true, version }` on success, or `{ ok: false, error }` when
 *   the binary cannot be found or no semver string appears in its output.
 */
export async function checkCodexVersion(
  cliPath: string,
  runProcess: ProviderProcessRunner,
): Promise<{ ok: true; version: string } | { ok: false; error: string }> {
  currentCliPath = cliPath;
  if (SHELL_METACHAR_RE.test(cliPath)) {
    return { ok: false, error: `Codex CLI path contains invalid characters: "${cliPath}"` };
  }

  const cached = cachedVersionResult(cliPath);
  if (cached) {
    return cached;
  }

  const notFoundError =
    cliPath === "codex"
      ? "Codex CLI not found. Install it with: npm install -g @openai/codex\n\nOr set a custom path in Settings > Providers > Codex CLI path."
      : `Codex CLI not found at "${cliPath}". Check the path in Settings > Providers > Codex CLI path.`;

  let output: string;
  try {
    const { stdout, stderr } = await runProcess({ command: cliPath, args: ["--version"], shell: true, timeout: 5000 });
    output = stdout + stderr;
  } catch (error) {
    if (isVersionTimeout(error)) {
      return {
        ok: false,
        error:
          "Codex CLI timed out (5s). The CLI may be slow to start. Check your network or set a custom path in Settings > Providers > Codex CLI path.",
      };
    }
    return { ok: false, error: notFoundError };
  }

  const version = parseVersion(output);

  if (version === null) {
    return { ok: false, error: notFoundError };
  }

  const success = { ok: true as const, version };
  versionCache.set(cliPath, { result: success, checkedAt: Date.now() });
  return success;
}

/**
 * Warms the version cache off the send path with a non-blocking `--version`
 * probe. Call at app startup (and on CLI-path settings changes) so the
 * {@link checkCodexVersion} gate in `sendTurn` is a pure cache
 * hit. No-op when the path is already cached
 * or contains shell metacharacters; failures are not cached (the send-path
 * check surfaces the user-facing error with fresh state).
 */
export async function warmCodexVersionCache(cliPath: string, runProcess: ProviderProcessRunner): Promise<void> {
  if (isReplay()) {
    replayVersion = null;
    try {
      const { stdout, stderr } = await runProcess({ command: cliPath, args: ["--version"], shell: true, timeout: 5000 });
      replayVersion = parseVersion(stdout + stderr);
    } catch {
      // A recording without a version probe must not inherit the prior selection's capabilities.
    }
    return;
  }
  await checkCodexVersion(cliPath, runProcess);
}

/** Clears installed versions after an update, and isolates version-check tests. */
export function clearVersionCache(): void {
  versionCache.clear();
  currentCliPath = null;
  replayVersion = null;
}
