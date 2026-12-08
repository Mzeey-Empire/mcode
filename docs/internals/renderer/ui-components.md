# UI primitives

Use the [shared UI primitives](../../../apps/web/src/components/ui/) rather than styling raw buttons and inputs. Use Badge for status labels. Reserve amber SplitButton styling for the state's primary action, and keep button alignment free of translate nudges and glow rings.

A fade mask also masks its element's fill, border, and shadow. Put those on a wrapper and avoid another animation on the masked element.

Layer roles live in [the theme tokens](../../../apps/web/src/index.css).

For visible behavior, use the app skill that `bun run check:changed` names: [verify-mcode-web](../../../.agents/skills/verify-mcode-web/SKILL.md) or [verify-mcode-desktop](../../../.agents/skills/verify-mcode-desktop/SKILL.md). A focused unit check can replace a live check only when the change has no rendering, focus, pointer, or lifecycle effect.
