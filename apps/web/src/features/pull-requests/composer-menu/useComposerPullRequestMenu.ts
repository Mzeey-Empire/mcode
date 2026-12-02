import { useCallback, type MutableRefObject } from "react";
import type { LexicalEditor } from "lexical";
import { insertPullRequestNode, insertSpaceAtCaret } from "@/components/chat/lexical";
import type { PullRequestMenuItem } from "./pull-request-menu-model";
import { handlePullRequestMenuKey, usePullRequestMenu, type UsePullRequestMenuReturn } from "./usePullRequestMenu";

/** The `#` menu together with the editor edits its keys and picks make. */
export interface ComposerPullRequestMenu extends UsePullRequestMenuReturn {
  /** Replaces the `#` word before the caret with a chip for the pick. */
  readonly pick: (item: PullRequestMenuItem) => void;
  /** Routes a navigation key from the editor; returns whether the menu took it. */
  readonly handleKey: (key: string) => boolean;
}

/**
 * Wires the `#` menu to the composer's editor. A pick becomes a chip that reads as the pull request's address. Escape
 * appends a space after the typed `#` and query rather than deleting them, so the draft keeps what was typed.
 */
export function useComposerPullRequestMenu({
  workspaceId,
  threadId,
  editorRef,
}: {
  readonly workspaceId: string | null | undefined;
  readonly threadId: string | undefined;
  readonly editorRef: MutableRefObject<LexicalEditor | null>;
}): ComposerPullRequestMenu {
  const menu = usePullRequestMenu({ workspaceId, threadId });
  const { onDismiss } = menu;

  const pick = useCallback((item: PullRequestMenuItem) => {
    const editor = editorRef.current;
    if (editor) insertPullRequestNode(editor, { url: item.url, state: item.state, title: item.title });
  }, [editorRef]);

  const escape = useCallback(() => {
    onDismiss();
    if (editorRef.current) insertSpaceAtCaret(editorRef.current);
  }, [editorRef, onDismiss]);

  const handleKey = useCallback(
    (key: string) => handlePullRequestMenuKey(key, menu, pick, escape),
    [menu, pick, escape],
  );

  return { ...menu, pick, handleKey };
}
