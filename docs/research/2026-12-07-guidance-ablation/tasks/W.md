Add a "Crash dumps" switch to Settings > Troubleshooting in the Mcode web app (apps/web).

Background: the desktop app can save Electron crash dumps (minidumps) on this computer. The settings flag `diagnostics.crashDumps` already exists in the settings schema, and the desktop bridge already exposes `window.desktopBridge.app.getCrashDumps()`, `deleteCrashDumps()` and `relaunch()` (see `apps/web/src/transport/desktop-bridge.d.ts`). Dumps can hold message text, code and tokens, so users need a visible opt-in switch and a way to clear what was saved. Nothing in the web app shows this setting yet.

What to build:
- A setting with id `troubleshooting.crashDumps`, label "Crash dumps", placed on the Troubleshooting page between "Troubleshooting logs" and "Hardware acceleration". It is off by default and saves to `diagnostics.crashDumps`. Settings search finds it by the word "crash".
- It exists only in the desktop app: show it only when the desktop bridge provides all three of getCrashDumps, deleteCrashDumps and relaunch.
- Hint text, exactly: "Saved only on this computer when Mcode crashes. Can include your messages, code, and tokens. Applies after Mcode restarts."
- The row shows neither the dump folder path nor the saved size.
- The setting applies at the next launch. `getCrashDumps()` returns `{ enabledAtLaunch, directory, totalBytes }`. Show a "Restart" button whenever the saved value differs from `enabledAtLaunch`; clicking it calls `relaunch()`.
- Turning the switch off saves first. If the save fails, nothing else happens. After a successful save, read the dumps again; if `totalBytes` is above zero, open a dialog titled "Delete crash dumps?" whose text reads "Removes <size>. This can't be undone." with buttons "Keep" and "Delete". Sizes are in MB with one decimal (1,048,576 bytes is "1.0 MB"). Keep closes the dialog. Delete calls `deleteCrashDumps()` and closes the dialog when it succeeds. Turning the switch on never opens the dialog.
- Errors never show Electron's raw error text:
  - If reading the dumps fails when the page opens, show an alert: "Couldn't read the crash dumps folder. Reopen this page to try again." Clear it once a later read succeeds.
  - If deleting fails, keep the dialog open, show an alert in it: "Couldn't delete every crash dump. Close anything using them, then try again.", read the dumps again so the dialog shows the remaining size, and let Delete be tried again.

Add or update tests for the behaviour you build. You are working alone and nobody will answer questions, so make reasonable decisions and finish the task.