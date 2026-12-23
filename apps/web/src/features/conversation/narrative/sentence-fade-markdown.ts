import type { ElementContent, Root, RootContent, Text } from "hast";
import type { SentenceFade } from "./useSentenceFades";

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
export function sentenceFadeMarkdown(ranges: readonly SentenceFade[], content: string) {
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
