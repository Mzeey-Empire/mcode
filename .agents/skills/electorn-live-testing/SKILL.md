---
name: electorn-live-testing
description: Drive the Mcode Electron desktop app with Playwright and capture what it shows. Use to start the desktop app, screenshot a screen, hover an element, or check a UI change live.
---

# Electron live testing

Read [runtime operations](../../../docs/agents/runtime.md) for startup. The scripts own the mechanics; their arguments belong to each script's help:

- [electron-session.mjs](../../../scripts/agent/drive/electron-session.mjs): `connectElectronSession`, `reloadElectronAppPage`, `disconnectElectronSession`.
- [window-state.mjs](../../../scripts/agent/drive/window-state.mjs): `setElectronWindowSize`, `setElectronWindowState`.
- [capture.mjs](../../../scripts/agent/drive/capture.mjs): screenshots, including `--usage-fixture`.
- [record-video.mjs](../../../scripts/agent/drive/record-video.mjs): `startVideoRecording`, after [ensure-ffmpeg.mjs](../../../scripts/agent/drive/ensure-ffmpeg.mjs).
- [app-probes.mjs](../../../scripts/agent/drive/app-probes.mjs): `installFrameProbe`, `readFrameProbe`, `appModuleUrl`.
- [pick-model.mjs](../../../scripts/agent/drive/pick-model.mjs): `pickModel`.

Connecting never reloads the page, and the app signs in through the desktop process, not the seeded login cookie, so no step needs a reload. If Playwright's ESM import lacks a default export, load its CommonJS entry with `createRequire("<repo>/.dev/playwright-scratch/package.json")("playwright")`.

The session blocks `page.setViewportSize`: in Electron it lays the page out at a fake size inside the unchanged window. Resize the real window with `setElectronWindowSize`. The window turns off background throttling, so a minimized page still reports `visible` and keeps painting; a minimize test checks that the chat shows the latest state at restore.

Never print runtime tokens or seeded credentials. A missing automation dependency is an environment blocker: request authority before installing it. If authorised, install Playwright only through [the scratch helper](../../../scripts/agent/drive/ensure-playwright.mjs), never into a repository manifest.

Use a persistent Node REPL with top-level var bindings. Prefer Playwright locators; use computer use for native-window or visual facts the DOM cannot establish.

For Browser lifecycle changes, cover an existing tab, multiple tabs, hidden-tab preservation, focus stealing, popup targeting, and restart. Read stores through appModuleUrl: after Vite edits a bare module path can create a second, empty store.

Warm each measured path and report sample count, median, minimum, and maximum. Frame probes measure motion that recordings can omit when frames do not repaint. Do not infer performance from one run.

Capture only on the default empty database: after `bun run db:seed`, run `bun run agent:reset` first. A capture taken with `--usage-fixture` shows invented quota readings, not live data; say so wherever it appears, including the PR body.

Rebuild and cleanly relaunch after main-process or preload changes. Final lifecycle evidence also needs a clean relaunch. Stop the runtime only if this workflow started it; stop hand-launched Electron with its stop script. Never kill Electron by process name.
