# Narrative pipeline

## Ownership and durability

Provider adapters translate native progress into canonical events. Server acceptance, saving, and renderer projection have separate owners. Acceptance can precede saving; only a contiguous acknowledged prefix can be discarded from retained progress. Storage failure alone must not cancel the provider. Exhausted retention must stop execution explicitly.

Current runtime lifecycle takes precedence over saved outcomes for Stop, the footer, and queue dispatch. New activity belongs after the previous answer; identify it by message or execution identity rather than arrival order alone.

See [accepted progress](../../../apps/server/src/features/agents/canonical/canonical-accepted-progress.ts), [narrative projection](../../../apps/web/src/features/conversation/narrative/), and [conversation residency](../../../apps/web/src/features/conversation/).

## Reading and settling

A running turn renders inline; a settled turn folds its work. Fold children remain separate virtual rows. Tool rows never open themselves, and the user's per-call open state survives completion. Failures appear as meta text rather than red rows or badges.

Keep one viewport position mode. Upward scrolling stops tail following; sending resumes it. Reuse the existing virtual viewport rather than nesting scroll viewports.

When settling would fold the row under the reading anchor, open that fold for this visit so the reader keeps their place. Do not persist this automatic opening as a user preference. Wall-clock snapshots belong in state and effects rather than memoization.

## Provider identity and nesting

Use provider-native parent identity for parallel sub-agents. A dispatch-order stack cannot identify which parallel child emitted a tool: attributing every child to the latest dispatch silently puts all work under one agent.

Claude parent identity is translated in the [event mapper](../../../packages/providers/src/private/claude/claude-event-mapper.ts). Stack fallback belongs to server narrative state, not AgentService. Explicit-parent providers must not infer a parent for an unparented tool. For other providers, fallback is safe only when exactly one agent remains running.

Streaming text is not evidence that a sub-agent finished. Do not clear its fallback ancestry on a text delta; clear it when its result, a final message, or session termination settles that ancestry.

## Text and reasoning

Narration, reasoning, and the final response have separate meanings. Provider adapters supply boundary evidence; consumers must not infer completion from a final-looking paragraph or a quiet stream. The [Codex narrative constraints](../providers/codex-narrative-spec.md) describe the native boundary.

## React ownership

Never move or insert nodes within a React-owned subtree by hand. A cursor moved after markdown text can still belong elsewhere in React's tree; the next commit can fail and leave sub-agent bodies blank. Use a portal or an absolute overlay for independent decoration.

## Counts and proof

Steps include top-level sub-agent calls. Three Reads and one Agent are four steps, of which one is a sub-agent. Subtracting the Agent changes the meaning rather than fixing a double count.

Use the [feature proof map](../../../.agents/skills/verify-mcode/references/features/README.md) for live paths. Check parallel nesting, reasoning, streaming order, settling while reading, and reload. Report live evidence separately from focused test results.
