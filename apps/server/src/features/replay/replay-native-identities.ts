import * as NodeCrypto from "node:crypto";
import type { ProviderRecordingEntry } from "@mcode/contracts/models/provider-recording";

const identityKeys = new Set([
  "id", "uuid", "session_id", "sessionId", "conversation_id", "conversationId",
  "thread_id", "threadId", "turn_id", "turnId", "item_id", "itemId",
  "tool_use_id", "toolUseId", "toolUseID", "tool_call_id", "toolCallId", "call_id", "callId",
  "parent_tool_use_id", "parentToolCallId", "parentItemId", "parent_item_id",
  "task_id", "taskId", "agent_id", "agentId", "process_id", "processId",
  "senderThreadId", "receiverThreadId", "receiverThreadIds", "childThreadId",
  "parentThreadId", "parentCollaborationItemId", "sourceAgentToolCallId", "targetItemId",
  "reviewId", "nativeEventId", "nativeItemId", "nativeThreadId", "nativeTurnId",
  "api_message_id", "begun_message_ids", "prompt_id", "backgroundTaskId", "runId", "run_id",
  "clientTurnId", "attachedToThreadId", "forkedFromId",
]);

const modelKeys = new Set(["model", "modelId", "model_id", "defaultModelId"]);
const payloadKeys = new Set(["input", "updatedInput", "arguments", "args", "toolInput", "output", "content", "structuredContent", "input_schema", "inputSchema", "outputSchema", "schema", "metadata"]);

function mapContent(value: unknown, identity: (id: string) => string): unknown {
  if (!Array.isArray(value)) return value;
  return value.map((block) => {
    if (block?.type === "tool_use") return mapIdentities(block, identity, "", false);
    if (block?.type === "tool_result" && typeof block.tool_use_id === "string") {
      return { ...block, tool_use_id: identity(block.tool_use_id) };
    }
    return block;
  });
}

function mapIdentities(value: unknown, identity: (id: string) => string, key = "", envelope = true): unknown {
  if (typeof value === "string") return identityKeys.has(key) ? identity(value) : value;
  if (Array.isArray(value)) return value.map((item) => mapIdentities(item, identity, key, false));
  if (value === null || typeof value !== "object") return value;
  const rpc = envelope && ["jsonrpc", "method", "result"].some((name) => name in value);
  return Object.fromEntries(Object.entries(value).map(([name, item]) => {
    const translatedKey = key === "agentsStates" ? identity(name) : name;
    // Tool data is opaque; only native Claude content blocks carry identities in content arrays.
    if (name === "content") return [translatedKey, mapContent(item, identity)];
    if (payloadKeys.has(name) || (rpc && name === "id")) return [translatedKey, item];
    return [translatedKey, mapIdentities(item, identity, name, false)];
  }));
}

function catalogueIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((model) => typeof model?.id === "string" ? [model.id] : []);
}

function isModelId(key: string, value: unknown): value is string {
  return modelKeys.has(key) && typeof value === "string";
}

function harvestModels(value: unknown, ids: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) harvestModels(item, ids);
    return;
  }
  if (value === null || typeof value !== "object") return;
  for (const [key, item] of Object.entries(value)) {
    if (payloadKeys.has(key)) continue;
    if (isModelId(key, item)) ids.add(item);
    if (key === "models") for (const id of catalogueIds(item)) ids.add(id);
    harvestModels(item, ids);
  }
}

/** Isolates native persistence identities across plays, sharing the existing MCP identity bindings. */
export class ReplayNativeIdentities {
  private readonly forward = new Map<string, string>();
  private readonly reverse = new Map<string, string>();

  constructor(entries: ProviderRecordingEntry[], private readonly appIdentities: ReadonlyMap<string, string>) {
    const runToken = NodeCrypto.randomUUID();
    const messages = entries.filter((entry): entry is Extract<ProviderRecordingEntry, { kind: "in" | "out" }> => entry.kind === "out").map((entry) => {
      try { return JSON.parse(entry.line); }
      catch { throw new Error("Replay output could not be decoded"); }
    });
    // Model catalogue ids stay stable even when the catalogue uses the generic `id` field.
    const modelIds = new Set<string>();
    for (const message of messages) harvestModels(message, modelIds);
    const harvest = (value: string): string => {
      if (value !== "" && !modelIds.has(value)) {
        const hex = NodeCrypto.createHash("sha256").update(runToken + value).digest("hex");
        const translated = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
        this.forward.set(value, translated);
        this.reverse.set(translated, value);
      }
      return value;
    };
    for (const message of messages) mapIdentities(message, harvest);
  }

  /** Translates provider identities and typed references while preserving tool data and prose. */
  output(value: unknown): unknown { return this.translate(value, this.forward); }

  /** Translates a known native identity supplied outside a provider message. */
  outputId(id: string): string { return this.appIdentities.has(id) ? id : this.forward.get(id) ?? id; }

  /** Restores recorded identities before the existing input correlators compare adapter replies. */
  input(value: unknown): unknown { return this.translate(value, this.reverse); }

  private translate(value: unknown, identities: ReadonlyMap<string, string>): unknown {
    return mapIdentities(value, (id) => this.appIdentities.has(id) ? id : identities.get(id) ?? id);
  }
}
