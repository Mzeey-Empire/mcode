import type { Element, ElementContent, Root } from "hast";
import type { BlockEntrance } from "./useBlockReveal";

/** Put on a block that is entering; index.css animates it and the markdown components pass it through. */
export const BLOCK_REVEAL_CLASS = "animate-block-reveal";

/** The tags of blocks that enter as one unit. A list is not one: each of its items is. */
const BLOCK_TAGS = new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "pre", "table", "hr"]);

function entranceOf(node: Element, entrances: readonly BlockEntrance[]): BlockEntrance | undefined {
  const offset = node.position?.start.offset;
  return offset === undefined ? undefined : entrances.find((entrance) => entrance.start <= offset && offset < entrance.end);
}

function addEntrance(node: Element, entrance: BlockEntrance): void {
  const className = node.properties.className;
  node.properties.className = [...(Array.isArray(className) ? className.map(String) : className ? [String(className)] : []), BLOCK_REVEAL_CLASS];
  if (entrance.delayMs < 0) node.properties.style = `animation-delay: ${entrance.delayMs}ms`;
}

/** Walks the blocks of a document, and of the lists inside it, so a list item enters on its own. */
function markEntering(parent: Root | Element, entrances: readonly BlockEntrance[]): void {
  for (const child of parent.children as ElementContent[]) {
    if (child.type !== "element") continue;
    if (child.tagName === "ul" || child.tagName === "ol") {
      markEntering(child, entrances);
    } else if (child.tagName === "li") {
      const entrance = entranceOf(child, entrances);
      // An item that is not entering may still hold a block that is: a second paragraph, or a nested item.
      if (entrance) addEntrance(child, entrance);
      else markEntering(child, entrances);
    } else if (BLOCK_TAGS.has(child.tagName)) {
      const entrance = entranceOf(child, entrances);
      if (entrance) addEntrance(child, entrance);
    }
  }
}

/** Marks the blocks that are entering after Markdown has parsed their structure. */
export function blockRevealMarkdown(entrances: readonly BlockEntrance[]) {
  return () => (tree: Root) => markEntering(tree, entrances);
}
