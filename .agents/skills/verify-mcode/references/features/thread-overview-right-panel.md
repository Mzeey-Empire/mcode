# Overview and right panel proof

Hosts: both
Layer: app

Panel maximize is an in-app state, not native fullscreen. Overview is unavailable while the panel is maximized.

Create an owned thread and clean it by its exact identifier with worktree cleanup enabled, never by title. Classify a stale build as an environment failure, a selector mismatch as a harness defect, and missing proof as a gap.

Use [layout policy](../../../../../apps/web/src/lib/composer-layout.ts) for dimensions rather than copying constants into the proof.

On both web and Electron, select the owned thread in a wide window with the right panel closed. Check `thread-overview-card` has `data-presentation="docked"`. Close it with `header-overview-toggle`, navigate to the project and back, and check it stays closed for that session. Reopen it.

Open the right panel with `header-panel-toggle`, then choose **Open Files** in its empty state. The card no longer docks. Open Overview with its header toggle and check `data-presentation="overlay"`. Dismiss it, expand Files with `panel-header-expand`, and check the Overview toggle is unavailable. Restore the panel, hide it with `panel-header-toggle`, and check Overview is available again.

Resize below the dock threshold in the layout policy. Open Overview and check it uses the overlay. Capture the wide docked card, open-panel overlay, maximized panel, and narrow overlay on each host. The chat canvas width controls docking; conversation spacing beside the docked card varies with that width. Do not infer either from the outer window width alone.

Select the proof through [the feature map](README.md).
