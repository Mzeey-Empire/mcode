---
name: electorn-live-testing
description: Drive the Mcode Electron desktop app with Playwright and capture what it shows. Use to start the desktop app, screenshot a screen, hover an element, or check a UI change live.
---

# Electron live testing

Read [runtime operations](../../../docs/agents/runtime.md) for startup. Use [the session helper](scripts/electron-session.mjs) for connection, sizing, capture, video, frame probes, and application module lookup. Script arguments belong to each script's help.

Never print runtime tokens or seeded credentials. A missing automation dependency is an environment blocker: request authority before installing it. If authorised, install Playwright only through [the scratch helper](scripts/ensure-playwright.mjs), never into a repository manifest.

Use a persistent Node REPL with top-level var bindings. Prefer Playwright locators; use computer use for native-window or visual facts the DOM cannot establish.

For Browser lifecycle changes, cover an existing tab, multiple tabs, hidden-tab preservation, focus stealing, popup targeting, and restart. Read stores through appModuleUrl: after Vite edits a bare module path can create a second, empty store.

Warm each measured path and report sample count, median, minimum, and maximum. Frame probes measure motion that recordings can omit when frames do not repaint. Do not infer performance from one run.

Rebuild and cleanly relaunch after main-process or preload changes. Final lifecycle evidence also needs a clean relaunch. Stop the runtime only if this workflow started it; stop hand-launched Electron with its stop script. Never kill Electron by process name.
