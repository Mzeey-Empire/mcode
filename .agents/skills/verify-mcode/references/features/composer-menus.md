# Composer menus

Hosts: both
Layer: app

The Composer's `/` (also `$`, `£` and `₦` for skills), `@` and `#` menus share one matcher in `apps/web/src/lib/fuzzy-match.ts`. A query finds a row by exact name, word, prefix, substring, initials or a typo (one edit for 4 to 6 letters, two from 7), best match first. Rows stay in their group, and groups follow their best row. Each row bolds the letters that matched.

## Scenario

On the default empty database, open a new thread in `fixture-repo` and type into the Composer:

1. `/reviw`: the menu lists the review commands with `revi` and `w` in bold. Before this matcher it said "No matches".
2. `/wcc` (initials): `writing-clearly-and-concisely` when that skill is installed for the user.
3. `@agnet`: `agent.txt` under Files.
4. `@readne`: `README.md` under Files.

Escape closes each menu and keeps the typed text.

## Gotchas

- The `/` rows come from the user's installed skills and commands, so the exact list varies by machine. The fixture repo has only `README.md` and `agent.txt`.
- Queries under four letters forgive no typos: `/rvw` finds nothing by typo, only by initials.
- `#` needs a GitHub remote. The fixture repo has none, so the `#` menu says "No GitHub repository in this folder". Its matching is covered by `Composer.pull-request-menu.test.tsx`.
- Drive Git Bash with care: a leading `/` in a command argument becomes a Windows path. Pass queries through an environment variable.

Focused tests: `fuzzy-match.test.ts`, `mention-filter.test.ts`, `menu-trigger.test.ts`, `FileTagPopup.test.tsx`, `slash-command-tray-selection.test.tsx`, `pull-request-menu-model.test.ts`, `Composer.pull-request-menu.test.tsx`.
