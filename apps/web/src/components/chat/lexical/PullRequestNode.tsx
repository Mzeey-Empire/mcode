/**
 * Lexical DecoratorNode for a pull request picked in the composer's `#` menu.
 *
 * Draws the pull request's icon and number and reads as its GitHub address in the editor's text, so the message
 * that is sent carries the address, not a new kind of mention. A draft keeps text only, so a restored draft or an
 * edited message shows the address instead of this chip and sends the same reference.
 */
import type { JSX } from "react";
import {
  DecoratorNode,
  type EditorConfig,
  type LexicalEditor,
  type LexicalNode,
  type NodeKey,
  type SerializedLexicalNode,
} from "lexical";
import { PullRequestComposerChip } from "@/features/pull-requests/tokens/PullRequestComposerChip";
import type { PullRequestTokenState } from "@/features/pull-requests/tokens/pull-request-token-model";

/** What the chip knows about its pull request: the address, and the state and title the pick showed. */
export interface PullRequestNodeData {
  readonly url: string;
  readonly state: PullRequestTokenState | null;
  readonly title: string | null;
}

/** JSON-serialized form of a PullRequestNode for editor state persistence. */
export interface SerializedPullRequestNode extends SerializedLexicalNode, PullRequestNodeData {
  readonly type: "pull-request";
}

/** Inline decorator node for a picked pull request. */
export class PullRequestNode extends DecoratorNode<JSX.Element> {
  __data: PullRequestNodeData;

  static getType(): string {
    return "pull-request";
  }

  static clone(node: PullRequestNode): PullRequestNode {
    return new PullRequestNode(node.__data, node.__key);
  }

  constructor(data: PullRequestNodeData, key?: NodeKey) {
    super(key);
    this.__data = data;
  }

  getUrl(): string {
    return this.getLatest().__data.url;
  }

  isInline(): boolean {
    return true;
  }

  getTextContent(): string {
    return this.getUrl();
  }

  createDOM(_config: EditorConfig): HTMLElement {
    const span = document.createElement("span");
    span.style.display = "inline";
    return span;
  }

  updateDOM(): false {
    return false;
  }

  exportJSON(): SerializedPullRequestNode {
    return { type: "pull-request", ...this.__data, version: 1 };
  }

  static importJSON(serializedNode: SerializedPullRequestNode): PullRequestNode {
    const { url, state, title } = serializedNode;
    return $createPullRequestNode({ url, state: state ?? null, title: title ?? null });
  }

  decorate(_editor: LexicalEditor, _config: EditorConfig): JSX.Element {
    const { url, state, title } = this.__data;
    return <PullRequestComposerChip url={url} known={{ state, title }} />;
  }
}

/** Creates a chip for a picked pull request. */
export function $createPullRequestNode(data: PullRequestNodeData): PullRequestNode {
  return new PullRequestNode(data);
}

/** Type guard: returns true when the node is a PullRequestNode. */
export function $isPullRequestNode(node: LexicalNode | null | undefined): node is PullRequestNode {
  return node instanceof PullRequestNode;
}
