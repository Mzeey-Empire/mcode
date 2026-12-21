import { Effect } from "effect";
import { ClaudeQueryFailed } from "./claude-process.js";

/** Collects the three text forms within the caller's query scope. */
export function collectCompletionText(
  query: AsyncIterable<unknown>,
): Effect.Effect<string, ClaudeQueryFailed> {
  return Effect.gen(function* () {
    let resultText = "";
    let assistantText = "";
    let deltaText = "";
    const iterator = query[Symbol.asyncIterator]();
    while (true) {
      const next = yield* Effect.tryPromise({ try: () => iterator.next(), catch: (cause) => new ClaudeQueryFailed({ cause }) });
      if (next.done) break;
      const output = next.value as Record<string, unknown>;
      yield* Effect.try({ try: () => {
        if (output.type === "result") resultText = readResultText(output, resultText);
        if (output.type === "assistant") assistantText += readAssistantText(output);
        if (output.type === "stream_event") deltaText += readDeltaText(output);
      }, catch: (cause) => new ClaudeQueryFailed({ cause }) });
    }
    const text = resultText || assistantText || deltaText;
    if (!text) return yield* Effect.fail(new ClaudeQueryFailed({ cause: new Error("Claude SDK returned no text content") }));
    return text.trim();
  });
}

function readResultText(
  output: Record<string, unknown>,
  previous: string,
): string {
  if (output.is_error) throw resultError(output, "Claude SDK");
  return typeof output.result === "string" && output.result
    ? output.result
    : previous;
}

function readAssistantText(output: Record<string, unknown>): string {
  const content =
    (
      output.message as
        { content?: Array<{ type: string; text?: string }> } | undefined
    )?.content ?? [];
  return content
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("");
}

function readDeltaText(output: Record<string, unknown>): string {
  const event = output.event as
    { type?: string; delta?: { type?: string; text?: string } } | undefined;
  return event?.type === "content_block_delta" &&
    event.delta?.type === "text_delta"
    ? (event.delta.text ?? "")
    : "";
}

function resultError(output: Record<string, unknown>, prefix: string): Error {
  const errors = Array.isArray(output.errors)
    ? output.errors.filter((item): item is string => typeof item === "string")
    : [];
  return new Error(`${prefix} error: ${errors.join(", ") || "unknown error"}`);
}
