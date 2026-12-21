import * as NodeNet from "node:net";
import { runBoundary } from "@mcode/shared/effect";
import { Effect, Option } from "effect";
import type { ActionPortCandidate } from "./action-port-detector.js";

/** Checks TCP acceptance on the printed loopback address, without claiming app health. */
export async function probeActionPort(candidate: ActionPortCandidate): Promise<boolean> {
  return runBoundary(probeActionPortEffect(candidate));
}

/** Owns TCP listeners, sockets and the probe deadline in the calling fiber. */
export function probeActionPortEffect(candidate: ActionPortCandidate): Effect.Effect<boolean> {
  if (candidate.host === "localhost") {
    return connectLocalhost(candidate.port);
  }
  const host = candidate.host === "::" || candidate.host === "::1" ? "::1" : "127.0.0.1";
  return connect(host, candidate.port);
}

function connectLocalhost(port: number): Effect.Effect<boolean> {
  const accepting = (host: string) => connect(host, port).pipe(
    Effect.flatMap((reachable) => reachable ? Effect.succeed(true) : Effect.fail(false)),
  );
  return Effect.race(accepting("::1"), accepting("127.0.0.1")).pipe(
    Effect.catch(() => Effect.succeed(false)),
  );
}

function connect(host: string, port: number): Effect.Effect<boolean> {
  return Effect.acquireUseRelease(
    Effect.sync(() => NodeNet.createConnection({ host, port })),
    (socket) => Effect.callback<boolean>((resume) => {
      socket.once("connect", () => resume(Effect.succeed(true)));
      socket.once("error", () => resume(Effect.succeed(false)));
    }).pipe(Effect.timeoutOption(500), Effect.map(Option.getOrElse(() => false))),
    (socket) => Effect.sync(() => {
      socket.removeAllListeners();
      socket.destroy();
    }),
  );
}
