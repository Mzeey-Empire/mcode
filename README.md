# Mcode

AI agent orchestration desktop app. Run coding sessions across multiple providers and projects with git worktree isolation.

## Features

- **Multi-provider** - Claude, Codex, Cursor, Gemini, OpenCode, Devin, and GitHub Copilot. Enable or disable each provider in settings.
- **Concurrent sessions** - Run multiple agent sessions in parallel across different projects.
- **Config inheritance** - Picks up your existing provider config (`~/.claude/`, project `.claude/`, etc.).
- **Worktree isolation** - Run directly in a project, create an isolated worktree, or share an existing worktree.
- **Live streaming** - Agent output and tool calls stream in real time.
- **Keyboard-driven UX**

## Quick Start

**Prerequisites:** [Bun](https://bun.sh/) and [Git](https://git-scm.com/).
Bun runs repository installation, scripts, and tests. Electron supplies the
Node.js runtime for the backend and native modules, while Chromium renders the
frontend.

You also need at least one supported provider CLI installed:

| Provider | Install | Min version |
|----------|---------|-------------|
| [Claude Code](https://claude.ai/download) | `bun add --global @anthropic-ai/claude-code` | SDK-compatible version recommended; older versions show a warning |
| [Codex](https://github.com/openai/codex) | `bun add --global @openai/codex` | 0.135.0 |
| [GitHub Copilot](https://github.com/github/copilot) | `bun add --global @github/copilot` | — |

Mcode uses your installed Claude Code and does not bundle a copy. Update Claude Code when Settings reports that its version is too old.

```bash
git clone https://github.com/Mzeey-Empire/mcode.git
cd mcode
bun run setup
bun install
bun run doctor
bun run --shell system agent:up --desktop
bun run agent:ready
```

## Documentation

**Working on this codebase (humans or AI agents)?** Start here:

- **[AGENTS.md](AGENTS.md)** - Repo-wide conventions, harness setup, workflow gates. Routes to everything else.
- **[CONTEXT.md](CONTEXT.md)** - Domain glossary (providers, threads, forks, worktrees, handoff pipeline). Read before naming or reasoning about product concepts.

**Reference docs:**

- **[Architecture](ARCHITECTURE.md)** - System design, data model, IPC flow, and diagrams
- **[Provider architecture](docs/internals/providers/provider-architecture.md)** - How providers are wired up
- **[Settings schema](packages/contracts/src/models/settings.ts)** - All configurable settings

## Installing Pre-built Downloads

Mcode builds are currently **unsigned** while the project is in early development. Your OS will warn you before running them. This is expected and the binaries are safe — they are built in CI directly from this public repository (see [`.github/workflows/build-release.yml`](.github/workflows/build-release.yml)).

**Windows:** SmartScreen will show *"Windows protected your PC"*. Click **More info** → **Run anyway**.

**macOS:** Gatekeeper will say the app *"cannot be opened because the developer cannot be verified"*. Right-click the app → **Open** → **Open** in the dialog. Or run:

```bash
xattr -d com.apple.quarantine /Applications/Mcode.app
```

**Linux:** No warning. Make the AppImage executable with `chmod +x Mcode-*.AppImage`.

Proper code signing (Azure Trusted Signing for Windows, Apple Developer ID + notarization for macOS) is planned once the project matures.

## Notes

This project is in very early development. Expect bugs, breaking changes, and incomplete features. Use at your own risk for now.

## License

MIT
