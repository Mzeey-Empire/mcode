import { runBoundary } from "@mcode/shared/effect";
import { Data, Effect } from "effect";

/** localStorage key used to persist the mcode auth token across page loads and reconnects. */
export const AUTH_TOKEN_STORAGE_KEY = "mcode-auth-token";

class PortDiscoveryFailed extends Data.TaggedError("PortDiscoveryFailed") {}

type DiscoveredServer = { port: number; freshToken: string };

function probePorts(controller: AbortController, portMin: number, portMax: number, token: string) {
  return Effect.callback<DiscoveredServer, PortDiscoveryFailed>((resume) => {
    let remaining = portMax - portMin;
    const unavailable = () => {
      if (--remaining === 0) resume(Effect.fail(new PortDiscoveryFailed()));
    };
    for (let port = portMin; port < portMax; port++) {
      fetch(`http://localhost:${port}/health`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        signal: controller.signal,
      }).then(async (response) => {
        if (!response.ok) {
          unavailable();
          return;
        }
        controller.abort();
        // A health response from a restarted server carries its current token.
        let freshToken = token;
        try {
          const body: unknown = await response.json();
          if (body && typeof body === "object" && "authToken" in body &&
            typeof body.authToken === "string" && body.authToken.length > 0) {
            freshToken = body.authToken;
          }
        } catch {
          // Fall back to the saved token if response parsing fails.
        }
        resume(Effect.succeed({ port, freshToken }));
      }).catch(unavailable);
    }
  });
}

/** Discovers a server with a clock-driven deadline and aborts probes when its scope ends. */
export function scanPortRangeEffect(portMin: number, portMax: number, token: string): Effect.Effect<string | null> {
  const scan = Effect.scoped(Effect.gen(function* () {
    const controller = yield* Effect.acquireRelease(
      Effect.sync(() => new AbortController()),
      (resource) => Effect.sync(() => resource.abort()),
    );
    const result = yield* probePorts(controller, portMin, portMax, token);
    return yield* Effect.try({
      try: () => {
        localStorage.setItem(AUTH_TOKEN_STORAGE_KEY, result.freshToken);
        return `ws://localhost:${result.port}?token=${result.freshToken}`;
      },
      catch: () => new PortDiscoveryFailed(),
    });
  }));
  return scan.pipe(
    Effect.catchTag("PortDiscoveryFailed", () => Effect.succeed(null)),
    Effect.timeoutOrElse({ duration: 5000, orElse: () => Effect.succeed(null) }),
  );
}

/** Scans for the server and returns its URL with a fresh health-response auth token. */
export function scanPortRange(portMin: number, portMax: number, token: string): Promise<string | null> {
  return runBoundary(scanPortRangeEffect(portMin, portMax, token));
}
