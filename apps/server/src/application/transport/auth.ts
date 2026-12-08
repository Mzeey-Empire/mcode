/**
 * Centralized auth token extraction for HTTP and WebSocket requests.
 *
 * Shared by `ws-server.ts` connection handling, the `POST /shutdown` endpoint
 * and the terminal data socket so token validation logic lives in one place.
 */

import * as NodeHTTP from "node:http";
import * as NodeCrypto from "node:crypto";

/** Compares HTTP and WebSocket credentials without content-dependent timing. */
export function matchesAuthToken(presented: string | null | undefined, expected: string): boolean {
  if (typeof presented !== "string") return false;
  const actualBytes = Buffer.from(presented);
  const expectedBytes = Buffer.from(expected);
  return actualBytes.length === expectedBytes.length && NodeCrypto.timingSafeEqual(actualBytes, expectedBytes);
}

/** Minimal request shape required for token extraction. */
export type RequestLike = Pick<NodeHTTP.IncomingMessage, "url" | "headers">;

/**
 * Extract an auth token from a request using the following precedence:
 * 1. `?token=` query parameter
 * 2. `Authorization: Bearer <token>` header
 * 3. `mcode-auth` cookie
 *
 * Returns `null` when no token is present in any of the three locations.
 */
export function extractToken(req: RequestLike): string | null {
  // 1. Authorization header (cheapest check, no object allocation)
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
    return authHeader.slice(7);
  }

  // 2. Query param (only parse URL when header was absent)
  if (req.url) {
    const token = new URL(req.url, "http://localhost").searchParams.get("token");
    if (token !== null) return token;
  }

  // 3. Cookie
  const cookieHeader = req.headers.cookie;
  if (typeof cookieHeader === "string") {
    const match = cookieHeader.match(/(?:^|;\s*)mcode-auth=([^;]+)/);
    if (match) return match[1];
  }

  return null;
}

/**
 * Build a `Set-Cookie` header value that stores the mcode auth token.
 *
 * Cookie attributes: HttpOnly, SameSite=Strict, Path=/, 1-year max age.
 */
export function buildAuthCookie(token: string): string {
  return `mcode-auth=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`;
}

/** Outcome of checking that a client targets this single dev instance. */
export type InstanceCheckResult =
  | { ok: true }
  | { ok: false; code: "WRONG_INSTANCE"; expectedWorktree: string | null; presentedWorktree: string | null };

/** The tokens and worktree that identify this server instance to attaching clients. */
export interface InstanceAttachmentExpectation {
  readonly authToken: string;
  readonly singleInstance?: boolean;
  readonly instanceToken?: string | null;
  readonly worktreeIdentity?: string | null;
}

/** Query parameters used by browser clients to prove they target this dev instance. */
export const INSTANCE_TOKEN_QUERY_PARAM = "instanceToken";
export const WORKTREE_QUERY_PARAM = "worktree";

/** Validates the single-instance token and worktree identity from a WebSocket request. */
export function validateInstanceAttachment(
  req: RequestLike,
  expected: InstanceAttachmentExpectation,
): InstanceCheckResult {
  if (!expected.singleInstance) return { ok: true };

  const parsedUrl = new URL(req.url ?? "/", "http://localhost");
  const presentedInstanceToken = parsedUrl.searchParams.get(INSTANCE_TOKEN_QUERY_PARAM);
  const presentedWorktree = parsedUrl.searchParams.get(WORKTREE_QUERY_PARAM);
  const presentedAuthToken = extractToken(req);

  if (matchesInstanceAttachment(presentedAuthToken, presentedInstanceToken, presentedWorktree, expected)) return { ok: true };

  return {
    ok: false,
    code: "WRONG_INSTANCE",
    expectedWorktree: expected.worktreeIdentity ?? null,
    presentedWorktree,
  };
}

/** Checks every token and worktree value that identifies a single dev instance. */
function matchesInstanceAttachment(
  presentedAuthToken: string | null | undefined,
  presentedInstanceToken: string | null,
  presentedWorktree: string | null,
  expected: InstanceAttachmentExpectation,
): boolean {
  return matchesAuthToken(presentedAuthToken, expected.authToken)
    && matchesInstanceToken(presentedInstanceToken, expected.instanceToken)
    && matchesWorktreeIdentity(presentedWorktree, expected.worktreeIdentity);
}

/** Checks the per-instance attachment token. */
function matchesInstanceToken(presented: string | null, expected: string | null | undefined): boolean {
  return typeof expected === "string" && matchesAuthToken(presented, expected);
}

/** Checks the worktree identity that belongs to the instance token. */
function matchesWorktreeIdentity(presented: string | null, expected: string | null | undefined): boolean {
  return typeof presented === "string" && typeof expected === "string" && presented === expected;
}
