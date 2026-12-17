import type { ElementContent, Root, RootContent, Text } from "hast";
import type { SentenceFade } from "./useSentenceFades";

/** The newest text that fades in, about one line. Older text of a sentence, or a batch of them, shows at full strength at once. */
const FADE_FRAGMENT_CHARS = 64;

/**
 * Narrows fading sentences to their newest short fragment, starting at a word. A long sentence faded whole
 * left lines of text nearly invisible for the length of the fade, which read as ghost text.
 */
export function newestFadeFragment(ranges: readonly SentenceFade[], content: string): SentenceFade[] {
  const kept: SentenceFade[] = [];
  let budget = FADE_FRAGMENT_CHARS;
  for (let index = ranges.length - 1; index >= 0 && budget > 0; index -= 1) {
    const range = ranges[index]!;
    const length = range.end - range.start;
    if (length <= budget) {
      kept.push(range);
      budget -= length;
      continue;
    }
    const from = range.end - budget;
    // Starting inside a word would split it, so the fragment begins after the next space; with none, the cut stands.
    const space = content.slice(from, range.end).search(/\s/);
    kept.push({ ...range, start: space === -1 ? from : from + space + 1 });
    budget = 0;
  }
  return kept.reverse();
}

function renderedOffset(source: string, offset: number): number {
  return source.slice(0, offset)
    .replace(/\\[!-/:-@[-`{-~]|&(?:#(?:x[\da-f]+|\d+)|[a-z][\da-z]+);/gi, (entity) => {
      if (entity.startsWith("\\")) return entity.slice(1);
      // Only an entity token reaches the decoder, never HTML from the response.
      const decoder = document.createElement("textarea");
      decoder.innerHTML = entity;
      return decoder.value;
    }).length;
}

function wrapText(node: Text, ranges: readonly SentenceFade[], content: string): RootContent[] {
  if (node.position?.start.offset === undefined) return [node];
  const offset = node.position.start.offset;
  const source = content.slice(offset, node.position.end.offset);
  const parts: RootContent[] = [];
  let cursor = 0;
  for (const range of ranges) {
    const start = Math.max(cursor, renderedOffset(source, Math.max(0, range.start - offset)));
    const end = Math.min(node.value.length, renderedOffset(source, Math.max(0, range.end - offset)));
    if (end <= start) continue;
    if (start > cursor) parts.push({ type: "text", value: node.value.slice(cursor, start) });
    parts.push({
      type: "element", tagName: "span",
      properties: { className: ["animate-sentence-fade"], style: `animation-delay: -${Math.max(0, Date.now() - range.startedAt)}ms` },
      children: [{ type: "text", value: node.value.slice(start, end) }],
    });
    cursor = end;
  }
  if (cursor < node.value.length) parts.push({ type: "text", value: node.value.slice(cursor) });
  return parts;
}

/** Adds temporary sentence spans after Markdown has parsed its structure. */
export function sentenceFadeMarkdown(sentences: readonly SentenceFade[], content: string) {
  const ranges = newestFadeFragment(sentences, content);
  return () => (tree: Root) => {
    function wrap(node: RootContent): RootContent[] {
      if (node.type === "element" && node.tagName !== "code" && node.tagName !== "pre") {
        node.children = node.children.flatMap((child): ElementContent[] => {
          const wrapped = wrap(child);
          return wrapped.filter((part): part is ElementContent => part.type !== "doctype");
        });
      }
      return node.type === "text" ? wrapText(node, ranges, content) : [node];
    }
    tree.children = tree.children.flatMap(wrap);
  };
}
