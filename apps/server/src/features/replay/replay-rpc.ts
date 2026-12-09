import { ReplayMethods } from "@mcode/contracts/ws/methods";
import type { WebSocketRequest, WebSocketResponse } from "@mcode/contracts/ws/protocol";
import type { ReplayEngine } from "./replay-engine.js";

/** Dispatches only methods explicitly registered by the development bootstrap. */
export async function routeReplayMessage(request: WebSocketRequest, engine?: ReplayEngine): Promise<WebSocketResponse> {
  if (!engine) return { id: request.id, error: { code: "METHOD_NOT_FOUND", message: "Unknown method" } };
  switch (request.method) {
    case "replay.list":
      ReplayMethods()["replay.list"].params.parse(request.params);
      return { id: request.id, result: await engine.list() };
    case "replay.status": {
      const params = ReplayMethods()["replay.status"].params.parse(request.params);
      return { id: request.id, result: await engine.status(params.fixtureId) };
    }
    case "replay.command": {
      const params = ReplayMethods()["replay.command"].params.parse(request.params);
      return { id: request.id, result: await engine.command(params.fixtureId, params.command) };
    }
    default: return { id: request.id, error: { code: "METHOD_NOT_FOUND", message: "Unknown method" } };
  }
}
