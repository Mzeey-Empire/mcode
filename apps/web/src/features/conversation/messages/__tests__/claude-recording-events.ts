import type { AgentEvent } from "@mcode/contracts/events/agent-event";

/** What a Claude recording says about one turn: the events its stream produced and the answer it ended with. */
export interface RecordedClaudeTurn {
  /** Stream events in order, up to and including the end-of-message boundary. */
  readonly stream: readonly AgentEvent[];
  /** The text deltas joined, which the saved assistant message carries. */
  readonly answer: string;
}

interface WireMessage {
  type?: string;
  event?: { type?: string; index?: number; delta?: { type?: string; text?: string; thinking?: string; stop_reason?: string }; content_block?: { type?: string } };
}

/**
 * Maps the `stream_event` lines of a recorded Claude turn to the agent events the Claude mapper emits for them.
 * Only three shapes are covered, because the web package cannot import the provider adapter: thinking blocks,
 * text deltas (which carry no `isFinalResponse`, as `emitTextDelta` leaves it unset), and the message's
 * `stop_reason`, which becomes the boundary. The providers mapper test pins that last fact.
 * The recording's thinking is empty, so `options.thinking` fills its first thinking delta to give the turn reasoning to fold.
 */
export function claudeRecordingEvents(recording: string, threadId: string, options: { thinking?: string } = {}): RecordedClaudeTurn {
  const state: MapState = { openThinking: new Set(), pendingThinking: options.thinking };
  const stream: AgentEvent[] = [];
  let answer = "";
  for (const event of streamEvents(recording)) {
    const mapped = mapThinking(event, threadId, state) ?? mapText(event, threadId) ?? mapBoundary(event, threadId);
    if (!mapped) continue;
    if (mapped.type === "textDelta") answer += mapped.delta;
    stream.push(mapped);
  }
  return { stream, answer };
}

interface MapState {
  openThinking: Set<number>;
  pendingThinking: string | undefined;
}

type WireEvent = NonNullable<WireMessage["event"]>;

function streamEvents(recording: string): WireEvent[] {
  return recording.split("\n").flatMap((line): WireEvent[] => {
    if (!line) return [];
    const entry = JSON.parse(line) as { kind?: string; line?: string };
    if (entry.kind !== "out" || !entry.line) return [];
    const wire = JSON.parse(entry.line) as WireMessage;
    return wire.type === "stream_event" && wire.event ? [wire.event] : [];
  });
}

function mapThinking(event: WireEvent, threadId: string, state: MapState): AgentEvent | undefined {
  const index = event.index ?? 0;
  const reasoning = (delta: string, done?: true): AgentEvent => ({
    type: "reasoningDelta", threadId, delta, reasoningItemId: `recorded:thinking:${index}`, ...(done ? { done } : {}),
  });
  if (event.type === "content_block_start") return startThinking(event, index, state) ? reasoning("") : undefined;
  if (event.type === "content_block_stop") return state.openThinking.delete(index) ? reasoning("", true) : undefined;
  const delta = thinkingDelta(event, index, state);
  return delta === undefined ? undefined : reasoning(delta);
}

function startThinking(event: WireEvent, index: number, state: MapState): boolean {
  if (event.content_block?.type !== "thinking") return false;
  state.openThinking.add(index);
  return true;
}

/** The next thinking text, or undefined when the event is not a delta of an open thinking block. */
function thinkingDelta(event: WireEvent, index: number, state: MapState): string | undefined {
  if (event.type !== "content_block_delta" || event.delta?.type !== "thinking_delta" || !state.openThinking.has(index)) return undefined;
  const delta = state.pendingThinking ?? event.delta.thinking ?? "";
  state.pendingThinking = undefined;
  return delta;
}

function mapText(event: WireEvent, threadId: string): AgentEvent | undefined {
  const text = event.type === "content_block_delta" && event.delta?.type === "text_delta" ? event.delta.text : undefined;
  return text ? { type: "textDelta", threadId, delta: text } : undefined;
}

function mapBoundary(event: WireEvent, threadId: string): AgentEvent | undefined {
  const stopReason = event.type === "message_delta" ? event.delta?.stop_reason : undefined;
  return typeof stopReason === "string" ? { type: "assistantMessageBoundary", threadId, isFinalResponse: stopReason === "end_turn" } : undefined;
}
