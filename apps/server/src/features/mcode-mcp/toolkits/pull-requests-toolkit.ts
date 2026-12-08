import { z } from "zod";
import type { PullRequestLinkService } from "../../pull-requests/links/pull-request-link-service.js";
import type { McodeSession, McodeSessionAuthority } from "../mcode-session-authority.js";
import { defineToolkit, type McodeTool } from "../mcode-toolkit.js";
import { listedSchema, parseInput, structuredResult, toToolResult } from "./thread-control-toolkit.js";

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
  service: () => PullRequestLinkService;
}) {
  const tools: McodeTool<McodeSession>[] = [{
    name: "link_pull_request",
    description: "Link 1 to 20 GitHub PR URLs to this thread. Call after creating or pushing every stack layer. Each URL reports its own outcome. Requires a live turn.",
    inputSchema: listedSchema(linkInput, "input") ?? { type: "object", properties: {} },
    call: (args, session, call) => toToolResult(async () => {
      options.authority.authorizeThreadControl(session, call.toolCallId);
      const lease = options.authority.signal(session.sessionId);
      const { urls } = await parseInput("link_pull_request", linkInput, args);
      const signal = AbortSignal.any([call.signal, ...(lease ? [lease] : [])]);
      const results = [];
      for (const url of urls) {
        signal.throwIfAborted();
        options.authority.authorizeThreadControl(session, call.toolCallId);
        results.push({ url, ...await options.service().link(session.threadId, url, "agent", signal) });
      }
      return structuredResult({ results });
    }),
  }, {
    name: "list_thread_pull_requests",
    description: "List this thread's linked pull requests, including their repository, source and state.",
    inputSchema: listedSchema(listInput, "input") ?? { type: "object", properties: {} },
    call: (args, session) => toToolResult(async () => {
      await parseInput("list_thread_pull_requests", listInput, args);
      return structuredResult({ pullRequests: options.service().list(session.threadId) });
    }),
  }, {
    name: "unlink_pull_request",
    description: "Unlink a PR URL or number from this thread. URLs must match the stored repository. Requires a live turn.",
    inputSchema: { type: "object", properties: { url: { type: "string", maxLength: 2048 }, number: { type: "integer", minimum: 1 } }, oneOf: [{ required: ["url"] }, { required: ["number"] }], additionalProperties: false },
    call: (args, session, call) => toToolResult(async () => {
      options.authority.authorizeThreadControl(session, call.toolCallId);
      const input = await parseInput("unlink_pull_request", unlinkInput, args);
      call.signal.throwIfAborted();
      options.authority.authorizeThreadControl(session, call.toolCallId);
      return structuredResult(await options.service().unlink(session.threadId, input));
    }),
  }, ...(["watch", "unwatch"] as const).map((action): McodeTool<McodeSession> => ({
    name: `${action}_pull_request`,
    description: `${action === "watch" ? "Watch" : "Stop watching"} a linked PR. Watches wake this idle thread on checks, reviews and comments. Requires a live turn; delegated children are refused.`,
    inputSchema: { type: "object", properties: { url: { type: "string", maxLength: 2048 }, number: { type: "integer", minimum: 1 }, ...(action === "watch" ? { until: { type: "string", enum: ["checks", "merged"] } } : {}) }, oneOf: [{ required: ["url"] }, { required: ["number"] }], additionalProperties: false },
    call: (args, session, call) => toToolResult(async () => {
      options.authority.authorizeThreadControl(session, call.toolCallId);
      call.signal.throwIfAborted();
      options.authority.authorizeThreadControl(session, call.toolCallId);
      if (action === "watch") {
        const input = await parseInput("watch_pull_request", watchInput, args);
        options.authority.authorizeThreadControl(session, call.toolCallId);
        return structuredResult(await options.service().watch(session.threadId, input, input.until));
      }
      const input = await parseInput("unwatch_pull_request", unlinkInput, args);
      options.authority.authorizeThreadControl(session, call.toolCallId);
      return structuredResult(await options.service().unwatch(session.threadId, input));
    }),
  }))];
  return defineToolkit({ name: "pull-requests", grant: (session) => session.threadControl ? session : null, tools });
}
