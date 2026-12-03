import type { FileDiffMetadata } from "@pierre/diffs";

/** The file fields a placeholder diff needs; Review and pull request files both carry them. */
interface PlaceholderFile {
  readonly path: string;
  readonly previousPath: string | null;
  readonly changeType: string;
}

/** An empty diff for a file whose patch is loading, absent or not text, so the viewer still has an item to hang a note on. */
export function placeholderFileDiff(file: PlaceholderFile): FileDiffMetadata {
  return {
    name: file.path,
    prevName: file.previousPath ?? undefined,
    type:
      file.changeType === "added"
        ? "new"
        : file.changeType === "deleted"
          ? "deleted"
          : file.changeType === "renamed" || file.changeType === "copied"
            ? "rename-changed"
            : "change",
    hunks: [],
    splitLineCount: 0,
    unifiedLineCount: 0,
    isPartial: true,
    deletionLines: [],
    additionLines: [],
  };
}

/**
 * Pierre renders its expand-context controls as icon-only `role="button"`
 * divs inside the shadow root with no accessible name and no render hook, so
 * the names are applied after each render.
 */
export function labelExpandButtons(node: HTMLElement): void {
  const root = node.shadowRoot ?? node;
  for (const button of root.querySelectorAll<HTMLElement>("[data-expand-button]:not([data-expand-all-button])")) {
    // Pierre names the direction the hidden range grows from: "up" reveals the lines that follow the code above,
    // under a down chevron, so the names follow what the reader sees rather than pierre's attribute.
    const label = button.hasAttribute("data-expand-up")
      ? "Show unchanged lines below"
      : button.hasAttribute("data-expand-down")
        ? "Show unchanged lines above"
        : "Show unchanged lines";
    button.setAttribute("aria-label", label);
  }
}

/**
 * Maps the app's diff tokens onto pierre's override variables and styles the
 * collapsed-context bands per Paper 10a. Custom properties inherit through the
 * shadow boundary, so var(--diff-*) resolves to the document theme.
 */
export const DIFF_UNSAFE_CSS = `
:host {
  --diffs-bg: var(--background);
  --diffs-bg-addition-override: var(--diff-add-bg);
  --diffs-bg-deletion-override: var(--diff-remove-bg);
  --diffs-bg-addition-emphasis-override: var(--diff-add-bg-hover);
  --diffs-bg-deletion-emphasis-override: var(--diff-remove-bg-hover);
  --diffs-addition-color-override: var(--diff-add-text);
  --diffs-deletion-color-override: var(--diff-remove-text);
  --diffs-font-family: var(--font-mono);
  --diffs-font-features: "liga" 0, "calt" 0;
  --diffs-bg-separator-override: var(--diff-band);
  font-variant-ligatures: none;
  font-feature-settings: "liga" 0, "calt" 0;
}
pre, code {
  font-variant-ligatures: none;
  font-feature-settings: "liga" 0, "calt" 0;
}
[data-separator] {
  font-family: var(--font-mono);
  font-size: 12px;
}
[data-separator-content], [data-expand-button] {
  color: var(--muted);
}
[data-separator-content] {
  padding-inline: 10px 12px;
}
/* Pierre sizes basic bands to the gutter and the label text; Paper runs them edge to edge.
   It makes [data-code] a size container only for "line-info", so 100cqi needs this here.
   Split layouts that render [data-code] as display: contents have no box to measure,
   so their bands keep Pierre's sizing rather than resolving 100cqi against the viewport. */
[data-code] {
  container-type: inline-size;
}
pre:not([data-diff-type="split"][data-overflow="wrap"], [data-dehydrated][data-diff-type="split"][data-overflow="scroll"])
  [data-separator="line-info-basic"] [data-separator-wrapper] {
  width: 100cqi;
}
[data-separator="line-info-basic"][data-expand-index] [data-separator-wrapper] {
  grid-template-columns: 32px 1fr;
}
/* Pierre lays touch multi-button bands out as two side-by-side buttons, not stacked ones. */
@media (pointer: coarse) {
  [data-separator="line-info-basic"][data-expand-index] [data-separator-wrapper][data-separator-multi-button] {
    grid-template-columns: 34px 34px 1fr;
  }
}
`;
