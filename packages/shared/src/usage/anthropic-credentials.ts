import * as NodeChildProcess from "node:child_process";
import * as NodeFSPromises from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { Effect } from "effect";
import { runBoundary } from "../effect/boundary.js";

/**
 * OAuth token plus its expiry timestamp (epoch ms) as written by Claude Code.
 */
export interface AnthropicOauthToken {
  accessToken: string;
  expiresAt: number;
}

interface CredentialsFile {
  claudeAiOauth?: {
    accessToken?: string;
    expiresAt?: number;
    refreshToken?: string;
  };
}

/**
 * Read the Anthropic OAuth access token written by Claude Code.
 * Returns null when the file is missing, unreadable, or unparseable.
 *
 * Per-OS storage:
 *  - darwin: macOS Keychain entry "Claude Code-credentials" (read via the
 *            `security` CLI; no prompts once access has been granted).
 *  - linux:  ~/.claude/.credentials.json (plain JSON, file-mode protected).
 *  - win32:  %USERPROFILE%\.claude\.credentials.json (plain JSON in the
 *            user's profile directory; relies on NTFS ACLs for confidentiality).
 *            Earlier Claude Code releases shipped a DPAPI-encrypted blob; this
 *            reader treats both the same — JSON parse simply fails on a
 *            ciphertext blob and the caller gets null.
 *
 * @param platform - The host platform that stores the credentials.
 */
export function readAnthropicOauthToken(
  platform: NodeJS.Platform,
): Promise<AnthropicOauthToken | null> {
  return runBoundary(readRawCredentials(platform).pipe(
    Effect.flatMap((raw) => Effect.try(() => {
      if (raw == null) return null;
      const parsed = JSON.parse(raw) as CredentialsFile;
      const oauth = parsed.claudeAiOauth;
      if (!oauth?.accessToken || typeof oauth.expiresAt !== "number") return null;
      return { accessToken: oauth.accessToken, expiresAt: oauth.expiresAt };
    })),
    Effect.catch(() => Effect.succeed(null)),
  ));
}

/**
 * Read raw credentials string from the platform-specific storage backend.
 * Returns null when credentials are unavailable or an error occurs.
 */
function readRawCredentials(platform: NodeJS.Platform): Effect.Effect<string | null, unknown> {
  if (platform === "darwin") {
    // macOS stores credentials in the system Keychain; the `security` CLI
    // can retrieve the password field without prompting when the app has
    // already been granted access.
    return Effect.callback<string, unknown>((resume) => {
      try {
        const child = NodeChildProcess.execFile(
          "security",
          ["find-generic-password", "-s", "Claude Code-credentials", "-w"],
          (err, out) => {
            resume(err ? Effect.fail(err) : Effect.succeed(out));
          },
        );
        return Effect.sync(() => { child.kill(); });
      } catch (error) {
        resume(Effect.fail(error));
      }
    }).pipe(Effect.map((stdout) => stdout.trim() || null));
  }

  // Linux and Windows both write a plain JSON file at ~/.claude/.credentials.json.
  // Confidentiality relies on the surrounding directory permissions (Linux:
  // 0700 on .claude/; Windows: NTFS ACLs scoped to the user profile).
  if (platform === "linux" || platform === "win32") {
    return Effect.tryPromise(() => NodeFSPromises.readFile(NodePath.join(NodeOS.homedir(), ".claude", ".credentials.json"), "utf8"));
  }

  return Effect.succeed(null);
}
