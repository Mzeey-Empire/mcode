import { z } from "zod";
import { Effect } from "effect";
import type { AbortableBoundaryRunner } from "@mcode/shared/effect";
import type { PullRequestLinkService } from "../../pull-requests/links/pull-request-link-service.js";
import type { McodeSession, McodeSessionAuthority } from "../mcode-session-authority.js";
import { defineToolkit, type McodeTool } from "../mcode-toolkit.js";
import { listedSchema, parseInput, structuredResult, toToolResult } from "./thread-control-toolkit.js";
import { runToolkitEffect, toolkitAttempt, toolkitExternal, type ToolkitOperationError } from "./toolkit-effect.js";

const linkInput = z.object({ urls: z.array(z.string().max(2048)).min(1).max(20) }).strict();
const listInput = z.object({}).strict();
const unlinkInput = z.union([
  z.object({ url: z.string().max(2048) }).strict(),
  z.object({ number: z.number().int().positive().safe() }).strict(),
]);
const watchInput = z.union([
  z.object({ url: z.string().max(2048), until: z.enum(["checks", "merged"]).optional() }).strict(),
  z.object({ number: z.number().int().positive().safe(), until: z.enum(["checks", "merged"]).optional() }).strict(),
]);

/** Attach intentional PR link tools to the same sessions as delegation. */
export function createPullRequestsToolkit(options: {
  authority: Pick<McodeSessionAuthority, "authorizeThreadControl" | "signal">;
  service: () => Pick<PullRequestLinkService, "link" | "list" | "unlink" | "watch" | "unwatch">;
  effectRunner?: Pick<AbortableBoundaryRunner<never>, "runWithSignal">;
}) {
  const run = <A>(program: Effect.Effect<A, ToolkitOperationError>, signal: AbortSignal) =>
    runToolkitEffect(program, signal, options.effectRunner);
  const tools: McodeTool<McodeSession>[] = [{
    name: "link_pull_request",
    description: "Link 1 to 20 GitHub PR URLs to this thread. Call after creating or pushing every stack layer. Each URL reports its own outcome. Requires a live turn.",
    inputSchema: listedSchema(linkInput, "input") ?? { type: "object", properties: {} },
    call: (args, session, call) => toToolResult(async () => {
      options.authority.authorizeThreadControl(session, call.toolCallId);
      const lease = options.authority.signal(session.sessionId);
      const signal = AbortSignal.any([call.signal, ...(lease ? [lease] : [])]);
      return run(Effect.gen(function* () {
        const { urls } = yield* toolkitExternal(() => parseInput("link_pull_request", linkInput, args));
        const results: (Awaited<ReturnType<PullRequestLinkService["link"]>> & { url: string })[] = [];
        for (const url of urls) {
          yield* toolkitAttempt(() => options.authority.authorizeThreadControl(session, call.toolCallId));
          const result = yield* toolkitExternal((effectSignal) => options.service().link(session.threadId, url, "agent", effectSignal));
          results.push({ url, ...result });
        }
        return yield* toolkitAttempt(() => structuredResult({ results }));
      }), signal);
    }),
  }, {
    name: "list_thread_pull_requests",
    description: "List this thread's linked pull requests, including their repository, source and state.",
    inputSchema: listedSchema(listInput, "input") ?? { type: "object", properties: {} },
    call: (args, session, call) => toToolResult(() => run(Effect.gen(function* () {
      yield* toolkitExternal(() => parseInput("list_thread_pull_requests", listInput, args));
      return yield* toolkitAttempt(() => structuredResult({ pullRequests: options.service().list(session.threadId) }));
    }), call.signal)),
  }, {
    name: "unlink_pull_request",
    description: "Unlink a PR URL or number from this thread. URLs must match the stored repository. Requires a live turn.",
    inputSchema: { type: "object", properties: { url: { type: "string", maxLength: 2048 }, number: { type: "integer", minimum: 1 } }, oneOf: [{ required: ["url"] }, { required: ["number"] }], additionalProperties: false },
    call: (args, session, call) => toToolResult(async () => {
      options.authority.authorizeThreadControl(session, call.toolCallId);
      const lease = options.authority.signal(session.sessionId);
      return run(Effect.gen(function* () {
        const input = yield* toolkitExternal(() => parseInput("unlink_pull_request", unlinkInput, args));
        yield* toolkitAttempt(() => options.authority.authorizeThreadControl(session, call.toolCallId));
        const result = yield* toolkitExternal(() => options.service().unlink(session.threadId, input));
        return yield* toolkitAttempt(() => structuredResult(result));
      }), AbortSignal.any([call.signal, ...(lease ? [lease] : [])]));
    }),
  }, ...(["watch", "unwatch"] as const).map((action): McodeTool<McodeSession> => ({
    name: `${action}_pull_request`,
    description: `${action === "watch" ? "Watch" : "Stop watching"} a linked PR. Watches wake this idle thread on checks, reviews and comments. Requires a live turn; delegated children are refused.`,
    inputSchema: { type: "object", properties: { url: { type: "string", maxLength: 2048 }, number: { type: "integer", minimum: 1 }, ...(action === "watch" ? { until: { type: "string", enum: ["checks", "merged"] } } : {}) }, oneOf: [{ required: ["url"] }, { required: ["number"] }], additionalProperties: false },
    call: (args, session, call) => toToolResult(async () => {
      options.authority.authorizeThreadControl(session, call.toolCallId);
      const lease = options.authority.signal(session.sessionId);
      return run(Effect.gen(function* () {
        if (action === "watch") {
          const input = yield* toolkitExternal(() => parseInput("watch_pull_request", watchInput, args));
          yield* toolkitAttempt(() => options.authority.authorizeThreadControl(session, call.toolCallId));
          const result = yield* toolkitExternal(() => options.service().watch(session.threadId, input, input.until));
          return yield* toolkitAttempt(() => structuredResult(result));
        }
        const input = yield* toolkitExternal(() => parseInput("unwatch_pull_request", unlinkInput, args));
        yield* toolkitAttempt(() => options.authority.authorizeThreadControl(session, call.toolCallId));
        const result = yield* toolkitExternal(() => options.service().unwatch(session.threadId, input));
        return yield* toolkitAttempt(() => structuredResult(result));
      }), AbortSignal.any([call.signal, ...(lease ? [lease] : [])]));
    }),
  }))];
  return defineToolkit({ name: "pull-requests", grant: (session) => session.threadControl ? session : null, tools });
}
