# Database upgrade screen prototype

A point-in-time prototype for [#2771](https://github.com/mzeey-empire/mcode/issues/2771): the small window Mcode shows while it updates the user's data after an app update, and what it shows when that fails. It is design material, not product code. Do not maintain it after the feature ships.

Open `launch-window.html` in a browser. It is one offline file in Mcode's own tokens, fonts and icons.

- `?state=<name>` shows one state: `running`, `saving`, `updated`, `failed-checking`, `failed-fix`, `failed`, `failed-details`, `failed-copied`, `failed-disk`, `refused`.
- `?state=play` plays each flow with its motion, hands-free or a step at a time.
- `?theme=light` or `?theme=dark` forces a theme.

The links, grey notes and play bar outside the window are prototype controls, not UI. Paths and errors are made up.

## What was decided

- The card is its own small window, as drawn, and the main window opens once it closes. It appears only when there is work to do. It shows a title, a progress bar, the stage and a count, and no choices.
- On success the window closes and the main window opens by itself.
- After any update, the sidebar's update slot shows "Updated to v<version>". Its card is one "What's new" list and a link to the full release notes. Data changes the user would notice are written as release notes. The pill goes once the card has been opened; Settings, About keeps a "What's new" link for the installed version.
- On failure the same window grows: a title, one sentence on the state of the data and the next step, and one primary action. Details holds the error, the backup location and Open data folder. The failure states are: checking for a fix, a fix is available, no fix yet, disk full, and data from a newer version.
- The primary action is the ink-filled default button. Amber is kept for "needs you".
