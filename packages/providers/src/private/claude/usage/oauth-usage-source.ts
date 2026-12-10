import type { QuotaCategory } from "@mcode/contracts/providers/usage";
import type { AnthropicOauthToken, IUsageSource } from "@mcode/shared/usage";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Data, Effect } from "effect";

const ENDPOINT = "https://api.anthropic.com/api/oauth/usage";
const BETA_HEADER = "oauth-2025-04-20";

class ClaudeCredentialReadFailed extends Data.TaggedError("ClaudeCredentialReadFailed")<{ readonly cause: unknown }> {}
class ClaudeUsageHttpFailed extends Data.TaggedError("ClaudeUsageHttpFailed")<{ readonly cause: unknown }> {}
class ClaudeUsageParseFailed extends Data.TaggedError("ClaudeUsageParseFailed")<{ readonly cause: unknown }> {}

interface RawUsageLimit {
  kind?: string | null;
  percent?: number | null;
  resets_at?: string | null;
  scope?: { model?: { display_name?: string | null } | null } | null;
}

interface RawUsageResponse {
  five_hour?: { utilization: number; resets_at: string };
  seven_day?: { utilization: number; resets_at: string };
  limits?: (RawUsageLimit | null)[] | null;
  extra_usage?: { used_cents: number; utilization: number };
}

/**
 * Reads the user's Claude Pro/Max plan utilization from the
 * /api/oauth/usage endpoint that Claude Code uses for its `/usage` command.
 */
export class AnthropicOAuthUsageSource implements IUsageSource {
  readonly id = "claude.oauth";
  private cachedToken: AnthropicOauthToken | null = null;

  /**
   * @param readToken Per-OS OAuth token reader (e.g. `readAnthropicOauthToken`
   *   from `@mcode/shared/usage`).
   * @param userAgent Sent on the request; defaults to "mcode".
   */
  constructor(
    private readonly readToken: () => Promise<AnthropicOauthToken | null>,
    private readonly userAgent = "mcode",
    private readonly runner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary },
  ) {}

  /** True when a valid OAuth token can be obtained. */
  async isAvailable(runner: BoundaryRunner<never> = this.runner): Promise<boolean> {
    return await this.run(this.getToken().pipe(Effect.map((token) => token !== null)), runner);
  }

  /** Returns quota categories, or null if the token is missing or the request fails. */
  async fetch(): Promise<QuotaCategory[] | null> {
    const self = this;
    return await this.run(Effect.gen(function* () {
      const token = yield* self.getToken();
      if (!token) return null;
      const controller = yield* Effect.acquireRelease(
        Effect.sync(() => new AbortController()),
        // The same signal covers headers and the body, including an owner closing mid-read.
        (controller) => Effect.sync(() => controller.abort()),
      );
      return yield* Effect.gen(function* () {
        const response = yield* Effect.tryPromise({
          try: () => globalThis.fetch(ENDPOINT, {
            method: "GET",
            signal: controller.signal,
            headers: {
              Authorization: `Bearer ${token.accessToken}`,
              "anthropic-beta": BETA_HEADER,
              "User-Agent": self.userAgent,
            },
          }),
          catch: (cause) => new ClaudeUsageHttpFailed({ cause }),
        });

        if (response.status === 401) {
          // The SDK refreshes credentials on its own turns; retry the store after rejection.
          self.cachedToken = null;
          return null;
        }
        if (!response.ok) return null;

        const body = yield* Effect.tryPromise({
          try: async () => (await response.json()) as RawUsageResponse,
          catch: (cause) => new ClaudeUsageParseFailed({ cause }),
        });
        return mapToCategories(body);
      }).pipe(
        Effect.catch(() => Effect.succeed(null)),
        Effect.timeoutOrElse({ duration: 5_000, orElse: () => Effect.succeed(null) }),
      );
    }).pipe(Effect.scoped));
  }

  private async run<A>(program: Effect.Effect<A, ClaudeCredentialReadFailed>, runner = this.runner): Promise<A> {
    const result = await runner.run(program.pipe(Effect.match({
      onSuccess: (value) => ({ ok: true, value } as const),
      onFailure: (error) => ({ ok: false, error } as const),
    })));
    if (!result.ok) throw result.error.cause;
    return result.value;
  }

  /**
   * Returns a valid cached token, or fetches a fresh one when the cache is
   * absent, expired, or was evicted after a 401.
   */
  private getToken(): Effect.Effect<AnthropicOauthToken | null, ClaudeCredentialReadFailed> {
    return Effect.suspend(() => {
      if (this.cachedToken && this.cachedToken.expiresAt > Date.now()) {
        return Effect.succeed(this.cachedToken);
      }
      // Re-read: token is absent, expired, or evicted after a 401.
      return Effect.tryPromise({
        try: this.readToken,
        catch: (cause) => new ClaudeCredentialReadFailed({ cause }),
      }).pipe(Effect.map((token) => {
        this.cachedToken = token;
        // Avoid an HTTP round-trip if the credential store itself returned a stale token.
        if (this.cachedToken && this.cachedToken.expiresAt <= Date.now()) {
          this.cachedToken = null;
        }
        return this.cachedToken;
      }));
    });
  }
}

/** Maps the raw API response fields to the shared QuotaCategory contract. */
function mapToCategories(body: RawUsageResponse): QuotaCategory[] {
  const categories: QuotaCategory[] = [];

  if (body.five_hour) {
    categories.push({
      label: "5-hour limit",
      used: body.five_hour.utilization,
      total: 100,
      isUnlimited: false,
      remainingPercent: clampPercent((100 - body.five_hour.utilization) / 100),
      resetDate: body.five_hour.resets_at,
    });
  }
  if (body.seven_day) {
    categories.push({
      label: "Weekly limit",
      used: body.seven_day.utilization,
      total: 100,
      isUnlimited: false,
      remainingPercent: clampPercent((100 - body.seven_day.utilization) / 100),
      resetDate: body.seven_day.resets_at,
    });
  }
  if (Array.isArray(body.limits)) {
    for (const limit of body.limits) {
      const category = mapScopedWeeklyLimit(limit);
      if (category) categories.push(category);
    }
  }
  if (body.extra_usage && body.extra_usage.used_cents > 0) {
    categories.push({
      label: "Pay-as-you-go",
      used: body.extra_usage.used_cents / 100,
      total: null,
      isUnlimited: true,
      remainingPercent: 1,
    });
  }
  return categories;
}

function mapScopedWeeklyLimit(limit: RawUsageLimit | null): QuotaCategory | undefined {
  if (limit?.kind !== "weekly_scoped") return;

  const displayName = limit.scope?.model?.display_name;
  const percent = limit.percent;
  if (typeof displayName !== "string" || displayName.length === 0) return;
  if (typeof percent !== "number" || !Number.isFinite(percent)) return;

  const resetDate = limit.resets_at;
  return {
    label: `Weekly limit · ${displayName}`,
    used: percent,
    total: 100,
    isUnlimited: false,
    remainingPercent: clampPercent((100 - percent) / 100),
    ...(typeof resetDate === "string" ? { resetDate } : {}),
  };
}

/**
 * Clamps a ratio to [0, 1], treating NaN as 0.
 * Callers use integer arithmetic `(100 - x) / 100` to avoid IEEE-754 drift.
 */
function clampPercent(value: number): number {
  if (Number.isNaN(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}
