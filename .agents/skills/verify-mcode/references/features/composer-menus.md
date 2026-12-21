# Composer menus

Hosts: both
Layer: app

The Composer's `/` (also `$`, `£` and `₦` for skills), `@` and `#` menus share one matcher in `apps/web/src/lib/fuzzy-match.ts`. A query finds a row by exact name, word, prefix, substring, initials or a typo (one edit for 4 to 6 letters, two from 7), best match first. A query of several words needs every word to match the row, in any order. A word of three or more letters can also match the start of a word in the row's description, which ranks below any name match. Rows stay in their group, and groups follow their best row. Each row bolds the letters that matched.

Rows the user picked recently rank first within their tier. On an empty query, up to five recent picks show as their own block above the usual groups. Recent picks live in the browser's localStorage, not the database.

## Scenario

On the default empty database, open a new thread in `fixture-repo` and type into the Composer:

1. `/reviw`: the menu lists the review commands with `revi` and `w` in bold. Before this matcher it said "No matches".
2. `/wcc` (initials): `writing-clearly-and-concisely` when that skill is installed for the user.
3. `@agnet`: `agent.txt` under Files.
4. `@readne`: `README.md` under Files.
5. `/stacked prs`: `gh-stack` first, found through its description, when that skill is installed.
6. Pick a `/` row with Tab, clear the Composer, and type `/`: the picked row leads, then `/goal`, `/plan` and the rest in their usual order.

Escape closes each menu and keeps the typed text.

## Gotchas

- The `/` rows come from the user's installed skills and commands, so the exact list varies by machine. The fixture repo has only `README.md` and `agent.txt`.
- A space no longer closes a menu. The menu closes after a space only when nothing matches. Enter on a query with a space sends the message unless the arrow keys moved the selection first.
- Words of one to three letters match only where a word starts, and forgive no typos: `/rvw` finds nothing by typo, only by initials.
- `#` needs a GitHub remote. The fixture repo has none, so the `#` menu says "No GitHub repository in this folder". Its matching is covered by `Composer.pull-request-menu.test.tsx`.
- Drive Git Bash with care: a leading `/` in a command argument becomes a Windows path. Pass queries through an environment variable.

Focused tests: `fuzzy-match.test.ts`, `mention-filter.test.ts`, `menu-trigger.test.ts`, `FileTagPopup.test.tsx`, `slash-command-tray-selection.test.tsx`, `pull-request-menu-model.test.ts`, `Composer.pull-request-menu.test.tsx`, `SlashCommandPlugin.test.tsx`, `useFileAutocomplete.test.ts`, `recentPicksStore.test.ts`.
