---
name: verify-mcode-desktop
description: Drive the Mcode Electron desktop app with Playwright and capture what it shows, minimized unless the window itself is under test. Use when bun run check:changed names verify-mcode-desktop, for a change in apps/desktop, the desktop bridge, or Preview, or to screenshot, hover, record, or resize the desktop app.
---

# Verify Mcode desktop

Route the branch with `bun run check:changed --since main`. It includes committed changes from the merge base with main plus local edits; use its `Verify with:` line even on a clean checkout.

Electron adds the main process, preload, the desktop bridge, native windows and menus, and Preview to the shared web client. Behavior that only exists there is proved only there. Drive it in the background: the window stays minimized unless the change is about the window itself or the user is taking over.

## Launch

1. Run `bun run --shell system agent:up --desktop`, then `bun run agent:ready`. Desktop mode runs Vite and Electron. Electron's server publishes its port to `.dev/ports.json`, so web and API clients share its server and database.
2. A web-mode runtime cannot host Electron. Run `bun run --shell system agent:down` before you switch modes.
3. Run `bun scripts/agent/drive/ensure-playwright.mjs` once. Install Playwright only through that scratch helper, never into a repository manifest. A missing automation dependency is an environment blocker: ask before the first install.
4. After a main-process or preload change, rebuild and relaunch cleanly: `agent:down`, then `agent:up --desktop`. Final lifecycle evidence also needs a clean relaunch.

Read [runtime operations](../../../docs/agents/runtime.md) when startup fails.

## Doctor

Run `bun run agent:ready`. `openSession({ host: "electron" })` then checks that the recorded mode is desktop, the server answers its health URL, and `.dev/electron-agent-runtime.json` exists. Each failure throws with the command to run.

## Drive

Use a persistent Node REPL with top-level `var` bindings so the session survives between steps.

```js
var root = process.cwd().replaceAll("\\", "/"); // start node in the worktree root
var { openSession } = await import("file:///" + root + "/scripts/agent/drive/session.mjs");
var desktop = await openSession({ repoRoot: root, host: "electron" });
var page = desktop.page;
```

- Connecting never reloads the page. The app signs in through the desktop process, not the seeded login cookie, so no step needs a reload.
- The window starts minimized. Pass `visible: true` only when the change is about the window itself (size, focus, minimize, native menus) or for a hand-off.
- The session blocks `page.setViewportSize`: in Electron it lays the page out at a fake size inside the unchanged window. Use `desktop.resize({ width, height })`, which resizes the real window through `setElectronWindowSize` and minimizes it again.
- The window turns off background throttling, so a minimized page still reports `visible` and keeps painting. A minimize test checks that the chat shows the latest state at restore.
- Prefer Playwright locators. Use computer use only for native-window or visual facts the DOM cannot establish.
- Read app stores through `appModuleUrl` from [app-probes.mjs](../../../scripts/agent/drive/app-probes.mjs): after a Vite edit, a bare module path loads a second, empty store.
- Use `pickModel` from [pick-model.mjs](../../../scripts/agent/drive/pick-model.mjs) before a test turn.
- For Browser lifecycle changes, cover an existing tab, multiple tabs, hidden-tab preservation, focus stealing, popup targeting, and restart.
- If Playwright's ESM import lacks a default export, load its CommonJS entry with `createRequire(root + "/.dev/playwright-scratch/package.json")("playwright")`.

Features: read the [feature index](../verify-mcode/references/features/README.md) and take the rows whose Hosts is `desktop` or `both` and Layer is `app`. A `both` row also needs [verify-mcode-web](../verify-mcode-web/SKILL.md). Use this skill for the Electron steps of `integrated` rows, then run their cross-process assertions through [verify-mcode](../verify-mcode/SKILL.md). Each feature file holds its scenarios and gotchas.

### Hand-launched Electron

`bun scripts/agent/drive/start-electron.mjs` starts a separate Electron with its own user data directory, named after its session record, under `.dev/`. Use it only when a proof needs an Electron that `agent:up --desktop` does not own, such as a verifier that names it. `connectElectronSession` from [electron-session.mjs](../../../scripts/agent/drive/electron-session.mjs) and `node scripts/agent/drive/capture.mjs` prefer the managed session when its record exists, otherwise they attach to the hand-launched session.

## Evidence

- Screenshot with `await desktop.capture(root + "/.dev/verification/desktop/after.png")`. Capture the trigger and the resulting state, and check the side effect through the public API as [verify-mcode-api](../verify-mcode-api/SKILL.md) describes.
- For a hover state or fixture usage on a hand-launched session, run `node scripts/agent/drive/capture.mjs --out <file.png> [--width <px> --height <px>] [--hover <selector>] [--usage-fixture <providerId>]`.
- A capture taken with `--usage-fixture` shows invented quota readings and gets a `.usage-fixture` file suffix. Say so wherever it appears, including the PR body.
- For a transition or flow, record video with the `desktop` returned by `openSession` above; a raw `connectElectronSession` session also works. This example uses an already installed `ffmpeg` on PATH. If none is installed, resolve one with `ensureFfmpeg(root)` from [ensure-ffmpeg.mjs](../../../scripts/agent/drive/ensure-ffmpeg.mjs) after approval for its scratch dependency install, then pass that path as `ffmpegPath`. Omitting `outPath` writes under the session's worktree. Await `stop()` to finalize the file.

```js
var { startVideoRecording } = await import("file:///" + root + "/scripts/agent/drive/record-video.mjs");
var outPath = root + "/.dev/verification/desktop/recording.mp4";
var recording = await startVideoRecording(desktop, { outPath, ffmpegPath: "ffmpeg" });
await new Promise((resolve) => setTimeout(resolve, 3000));
await recording.stop();
```
- Frame probes measure motion that recordings can omit when frames do not repaint: `page.evaluate(installFrameProbe, { selector, label })`, act, then `page.evaluate(readFrameProbe, label)`.
- Warm each measured path and report sample count, median, minimum, and maximum. One run is not a performance result.
- Capture only on the default empty database. After `bun run db:seed`, run `bun run agent:reset` first.
- UI pull requests embed Electron captures when check:changed names verify-mcode-desktop. Attach them with `gh pr create --attach`. Local `.dev/` paths are not evidence.
- Never print runtime tokens or seeded credentials.

## Replay a recorded thread

For thread, timeline or subagent UI checks without launching a provider, start with `bun run --shell system agent:up --replay` (add `--desktop` for Electron), then `bun run agent:ready`. Select a committed or local provider recording in the replay picker and use Play recording. Playback runs through the real adapters in an isolated database under `.dev/replays/run`.

The CLI is `scripts/agent/provider-replay.mjs`: `bun run agent:replay` lists recordings; `bun run agent:replay <recording-id>` plays one into a fresh thread. The recording id is its only argument; there are no list, seek, step or status subcommands. Label replay captures fixture-driven and use the playback controls in the app.

## Cleanup

- `await desktop.close()` disconnects Playwright. It leaves Electron running.
- Delete the threads you created by exact id, never by title or age.
- Stop the runtime only if this run started it: `bun run --shell system agent:down`. Stop a hand-launched Electron with `bun scripts/agent/drive/stop-electron.mjs`, which kills only the recorded process tree.
- Never kill Electron by process name.
- Evidence under `.dev/verification/` stays.

## Helpers

- [session.mjs](../../../scripts/agent/drive/session.mjs): `openSession`.
- [electron-session.mjs](../../../scripts/agent/drive/electron-session.mjs): `connectElectronSession`, `reloadElectronAppPage`, `disconnectElectronSession`.
- [window-state.mjs](../../../scripts/agent/drive/window-state.mjs): `setElectronWindowSize`, `setElectronWindowState`.
- [capture.mjs](../../../scripts/agent/drive/capture.mjs), [usage-fixture.mjs](../../../scripts/agent/drive/usage-fixture.mjs): screenshots with hover or fixture usage.
- [record-video.mjs](../../../scripts/agent/drive/record-video.mjs), [ensure-ffmpeg.mjs](../../../scripts/agent/drive/ensure-ffmpeg.mjs): video.
- [app-probes.mjs](../../../scripts/agent/drive/app-probes.mjs): `installFrameProbe`, `readFrameProbe`, `appModuleUrl`.
- [pick-model.mjs](../../../scripts/agent/drive/pick-model.mjs): `pickModel`.
- [start-electron.mjs](../../../scripts/agent/drive/start-electron.mjs), [stop-electron.mjs](../../../scripts/agent/drive/stop-electron.mjs): hand-launched Electron.
- [ensure-playwright.mjs](../../../scripts/agent/drive/ensure-playwright.mjs): scratch Playwright.
