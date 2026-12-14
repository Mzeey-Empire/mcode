# Windows console evidence

Hosts: api
Layer: app

On Windows, launch the managed runtime and pass [verify-mcode-api](../../../verify-mcode-api/SKILL.md)'s Doctor check before collecting evidence. This is an app-level API proof; it does not require the integrated web/Electron base check. Use [the runtime verifier](../../scripts/runtime.mjs):

```sh
bun .agents/skills/verify-mcode/scripts/verify-mcode.mjs runtime console-audit --tree all
bun .agents/skills/verify-mcode/scripts/verify-mcode.mjs runtime console-audit --tree all --watch 20
```

The first command takes a snapshot. Run the second alongside the owned action, such as shutdown, and retain its receipt with the action's start and finish times. An idle watch does not prove that action. Stop only a runtime this run started, with `bun run --shell system agent:down`.

Each audit captures the current PID files once. After a restart, pass Doctor again and start a fresh audit for the replacement processes. In desktop mode, the receipt can name only the desktop tree and report a missing standalone server PID file; check the actual `trees` before claiming server coverage.

Inspect both `findings` and `consoleWindowSightings`: a visible window attributed to the audited tree fails the command, while session-wide sightings need manual correlation even when `ok` is true. Terminal-hosted consoles cannot be attributed from an uncorrelated sighting. Report that as an evidence gap. A clean receipt covers only the sampled trees and interval, not provider launches or cleanup actions that were not exercised.

Select the proof through [the feature map](README.md).
