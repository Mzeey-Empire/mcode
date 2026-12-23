---
name: verify-mcode-web
description: Drive the Mcode web app in headless Chromium against this worktree's runtime and capture what it shows. Use when bun run check:changed names verify-mcode-web, or to prove a change under apps/web/src that does not touch the desktop bridge.
---

# Verify Mcode web

Route the branch with `bun run check:changed --since main`. It includes committed changes from the merge base with main plus local edits; use its `Verify with:` line even on a clean checkout.

The web app is the React client in `apps/web`, served by Vite and talking to the worktree server. Drive it headless. A web proof covers behavior that does not depend on Electron. A change that check:changed also routes to verify-mcode-desktop needs that proof as well.

## Launch

1. Run `bun run --shell system agent:up`, then `bun run agent:ready`. Web mode runs the server and Vite.
2. A desktop-mode runtime also serves the web app from the same server. Attach to it as it is: Electron publishes its server port to `.dev/ports.json`.
3. Run `bun scripts/agent/drive/ensure-playwright.mjs` once. It installs Playwright into `.dev/playwright-scratch`, never into a repository manifest. A missing Playwright is an environment blocker: ask before the first install.

Change runtime modes only with `bun run --shell system agent:down` first.

## Doctor

Run `bun run agent:ready`. It waits for the `healthUrl` in `.dev/ports.json` and the app URL. A failure means the runtime is down or stale: follow [runtime operations](../../../docs/agents/runtime.md). `openSession` repeats this check and throws with the command to run.

## Drive

Use a persistent Node REPL with top-level `var` bindings so the session survives between steps.

```js
var root = process.cwd().replaceAll("\\", "/"); // start node in the worktree root
var { openSession } = await import("file:///" + root + "/scripts/agent/drive/session.mjs");
var web = await openSession({ repoRoot: root, host: "web" });
var page = web.page;
```

- [session.mjs](../../../scripts/agent/drive/session.mjs) launches headless Chromium with the seeded login cookie and waits for `getByTestId("sidebar")`. Pass `visible: true` only when the user wants to watch.
- Prefer roles and test ids. Examples from the shared runtime proof: `getByRole("button", { name: "Open project <name>" })`, `getByRole("button", { name: "Toggle threads for <name>" })`, `[data-testid="thread-item"]` with `data-thread-id`.
- `web.resize({ width, height })` sets the viewport. `web.reload()` reloads and waits for the shell.
- Read app stores through `appModuleUrl` from [app-probes.mjs](../../../scripts/agent/drive/app-probes.mjs): after a Vite edit, a bare module path loads a second, empty store.
- Use `pickModel` from [pick-model.mjs](../../../scripts/agent/drive/pick-model.mjs) before a test turn. It allows only Haiku or Sonnet.
- Mutate only `.dev/fixture-repo`. Create owned threads and remember their ids.

Features: read the [feature index](../verify-mcode/references/features/README.md) and take the rows whose Hosts is `web` or `both` and Layer is `app`. A `both` row also needs [verify-mcode-desktop](../verify-mcode-desktop/SKILL.md). Use this skill for the web steps of `integrated` rows, then run their cross-process assertions through [verify-mcode](../verify-mcode/SKILL.md). Each feature file holds its scenarios and gotchas.

## Evidence

- Capture with `await web.capture(root + "/.dev/verification/web/after.png")`, with `before.png` from the base build. Capture the trigger and the resulting state, not only the final screen.
- For a transition or flow, record video from a session opened with `deviceScaleFactor: 2`, which doubles its pixels. `web.reload()` and `web.resize()` work mid-clip; the clip keeps its starting size and centres smaller sizes. This example uses an `ffmpeg` on PATH. If none is installed, resolve one with `ensureFfmpeg(root)` from [ensure-ffmpeg.mjs](../../../scripts/agent/drive/ensure-ffmpeg.mjs) after approval for its scratch dependency install. Await `stop()` to write the file.

```js
var { startVideoRecording } = await import("file:///" + root + "/scripts/agent/drive/record-video.mjs");
var recording = await startVideoRecording(web, { outPath: root + "/.dev/verification/web/recording.mp4", ffmpegPath: "ffmpeg" });
await new Promise((resolve) => setTimeout(resolve, 3000));
await recording.stop();
```
- Check the side effect through the public API too, such as the thread row, message, or setting the action changed. Use `openRuntimeVerificationSocket` as [verify-mcode-api](../verify-mcode-api/SKILL.md) describes.
- Capture only on the default empty database. After `bun run db:seed`, run `bun run agent:reset` first: the seeded copy holds real conversations.
- A UI pull request may embed web captures when check:changed does not name verify-mcode-desktop. Attach them with `gh pr create --attach`. Local `.dev/` paths are not evidence.
- Never print `.dev/ports.json`, runtime tokens, or the seed cookie.

## Cleanup

- `await web.close()` closes the browser this skill opened. It never stops the runtime.
- Delete the threads you created by exact id through `thread.delete`, never by title or age.
- Stop the runtime only if this run started it: `bun run --shell system agent:down`.
- Evidence under `.dev/verification/` stays.

## Helpers

- [session.mjs](../../../scripts/agent/drive/session.mjs): `openSession`, `openWebSession`.
- [record-video.mjs](../../../scripts/agent/drive/record-video.mjs), [ensure-ffmpeg.mjs](../../../scripts/agent/drive/ensure-ffmpeg.mjs): video.
- [app-probes.mjs](../../../scripts/agent/drive/app-probes.mjs): `appModuleUrl`, `installFrameProbe`, `readFrameProbe`.
- [pick-model.mjs](../../../scripts/agent/drive/pick-model.mjs): `pickModel`.
- [ensure-playwright.mjs](../../../scripts/agent/drive/ensure-playwright.mjs): `bun scripts/agent/drive/ensure-playwright.mjs`.
