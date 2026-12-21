import type { ProviderHostPorts } from "../../../host-ports.js";
import type { OpenCodeProviderPorts } from "../../../factory-types.js";
import { Effect, Result } from "effect";
import { OpenCodeHttpFailed, type OpenCodeHttpClient, type NativeOpenCodeHttpClient } from "../opencode-http-client.js";
import { OpenCodeProvider } from "../opencode-provider.js";

/** Preserve existing assertions while tests execute native commands and adapt HTTP boundary fakes. */
export function createTestOpenCodeProvider(host: ProviderHostPorts, ports: OpenCodeProviderPorts) {
  const native = new OpenCodeProvider(host, ports);
  const runner = host.effect.opencodeLifecycle?.runner ?? host.effect.runner;
  const run = <A>(program: Effect.Effect<A, { readonly cause: unknown }>, boundary = runner) => boundary.run(Effect.result(program)).then((result) => {
    if (Result.isFailure(result)) throw result.failure.cause;
    return result.success;
  });
  const httpOperation = <A>(operation: string, perform: () => Promise<A>) => Effect.tryPromise({
    try: perform, catch: (cause) => new OpenCodeHttpFailed({ operation, status: undefined, cause }),
  });
  return {
    native,
    id: native.id, descriptor: native.descriptor,
    on: native.on.bind(native), onTurnDiff: native.onTurnDiff.bind(native),
    sendTurn: (...input: Parameters<typeof native.sendTurn>) => run(native.sendTurn(...input)),
    stopSession: (...input: Parameters<typeof native.stopSession>) => run(native.stopSession(...input)),
    discardSession: (...input: Parameters<typeof native.discardSession>) => run(native.discardSession(...input)),
    shutdown: () => run(native.shutdown(), host.effect.runner),
    listModels: () => run(native.listModels()),
    describeStatus: () => run(native.describeStatus()),
    prepareImplement: (...input: Parameters<typeof native.prepareImplement>) => run(native.prepareImplement(...input)),
    getApprovalReviewSupport: (...input: Parameters<typeof native.getApprovalReviewSupport>) => run(native.getApprovalReviewSupport(...input)),
    resolveApproval: (...input: Parameters<typeof native.resolveApproval>) => run(native.resolveApproval(...input)),
    listPendingApprovals: native.listPendingApprovals.bind(native),
    configureTestSeams: (seams: Omit<Parameters<typeof native.configureTestSeams>[0], "http"> & { http?: OpenCodeHttpClient }) => {
      const http = seams.http;
      const adapted: NativeOpenCodeHttpClient | undefined = http ? {
        createSession: (...input) => httpOperation("createSession", () => http.createSession(...input)),
        promptAsync: (...input) => httpOperation("promptAsync", () => http.promptAsync(...input)),
        abortSession: (...input) => httpOperation("abortSession", () => http.abortSession(...input)),
        listModels: (...input) => httpOperation("listModels", () => http.listModels(...input)),
        listSessionMessages: (...input) => httpOperation("listSessionMessages", () => http.listSessionMessages(...input)),
        getSessionStatus: (...input) => httpOperation("getSessionStatus", () => http.getSessionStatus(...input)),
        replyPermission: (...input) => httpOperation("replyPermission", () => http.replyPermission(...input)),
        replyQuestion: (...input) => httpOperation("replyQuestion", () => http.replyQuestion(...input)),
        rejectQuestion: (...input) => httpOperation("rejectQuestion", () => http.rejectQuestion(...input)),
        subscribeEvents: (...input) => httpOperation("subscribeEvents", () => http.subscribeEvents(...input)),
      } : undefined;
      native.configureTestSeams({ ...seams, http: adapted });
    },
  };
}
