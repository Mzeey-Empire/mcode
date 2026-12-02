import { useEffect, useRef } from "react";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { $getSelection, $isRangeSelection, TextNode, type LexicalEditor } from "lexical";
import { readPullRequestMenuTrigger } from "@/features/pull-requests/composer-menu/pull-request-menu-model";
import { $createPullRequestNode, type PullRequestNodeData } from "./PullRequestNode";
import { replaceActiveTrigger } from "./SlashCommandPlugin";

/** Props for the plugin that watches for the `#` that opens the pull request menu. */
interface PullRequestPluginProps {
  /** Called when the caret sits on a `#` word, with the text before the caret and its text node's key. */
  readonly onTrigger: (textBeforeCaret: string, nodeKey: string) => void;
  /** Called whenever the caret is not on a `#` word, so the owner can close the menu. */
  readonly onDismiss: () => void;
}

function $caretTextBefore(): { readonly nodeKey: string; readonly text: string } | null {
  const selection = $getSelection();
  if (!$isRangeSelection(selection) || !selection.isCollapsed() || selection.anchor.type !== "text") return null;
  const node = selection.anchor.getNode();
  if (!(node instanceof TextNode)) return null;
  return { nodeKey: node.getKey(), text: node.getTextContent().slice(0, selection.anchor.offset) };
}

/**
 * Lexical plugin that reports the `#` word under the caret. A `#` counts at the start of the text or after
 * whitespace, and a space after the word ends it.
 */
export function PullRequestPlugin({ onTrigger, onDismiss }: PullRequestPluginProps): null {
  const [editor] = useLexicalComposerContext();
  const onTriggerRef = useRef(onTrigger);
  onTriggerRef.current = onTrigger;
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  useEffect(() => {
    return editor.registerUpdateListener(({ editorState }) => {
      editorState.read(() => {
        const caret = $caretTextBefore();
        if (caret && readPullRequestMenuTrigger(caret.nodeKey, caret.text)) {
          onTriggerRef.current(caret.text, caret.nodeKey);
          return;
        }
        onDismissRef.current();
      });
    });
  }, [editor]);

  return null;
}

/** Replaces the `#` word before the caret with a chip for the picked pull request. */
export function insertPullRequestNode(editor: LexicalEditor, data: PullRequestNodeData): void {
  replaceActiveTrigger(
    editor,
    (nodeKey, textBeforeCaret) => readPullRequestMenuTrigger(nodeKey, textBeforeCaret)?.start ?? null,
    () => $createPullRequestNode(data),
  );
}

/**
 * Types a space at the caret. Escape on the `#` menu does this, so the typed `#` and query stay in the draft and the
 * space ends the word, which closes the menu.
 */
export function insertSpaceAtCaret(editor: LexicalEditor): void {
  editor.update(() => {
    const selection = $getSelection();
    if ($isRangeSelection(selection)) selection.insertText(" ");
  });
}
