import type { ComponentType } from "react";
import type { SettingsProviderId } from "@mcode/contracts/models/settings";
import {
  ClaudeIcon,
  CodexIcon,
  CopilotIcon,
  CursorProviderIcon,
  DevinIcon,
  GeminiIcon,
  OpenCodeIcon,
} from "@/components/chat/ProviderIcons";
import { cn } from "@/lib/utils";

/**
 * Provider icon sizes. 16 and 20 are the product roles; 12 is the mark inside
 * a disc and in dense rows that their section tickets have not restyled yet;
 * 14 is the composer capsule's model part, beside its 13px compact text;
 * 10 is only the rear mark of {@link ProviderIconStack}, and 12 is its rear mark at size 14; 24 is a subagent tile's avatar.
 */
export type ProviderIconSize = 10 | 12 | 14 | 16 | 20 | 24;

// A size class, not only width and height attributes: parents such as Button
// size every descendant SVG that lacks a `size-*` class.
const SIZE_CLASS: Record<ProviderIconSize, string> = {
  10: "size-2.5",
  12: "size-3",
  14: "size-3.5",
  16: "size-4",
  20: "size-5",
  24: "size-6",
};

type ProviderMark = ComponentType<{ size?: number; className?: string }>;

const PROVIDER_MARKS: Record<SettingsProviderId, ProviderMark> = {
  claude: ClaudeIcon,
  codex: CodexIcon,
  copilot: CopilotIcon,
  cursor: CursorProviderIcon,
  devin: DevinIcon,
  gemini: GeminiIcon,
  opencode: OpenCodeIcon,
};

// An own-key check, so ids such as "toString" do not resolve to prototype members.
function isKnownProvider(provider: string): provider is SettingsProviderId {
  return Object.prototype.hasOwnProperty.call(PROVIDER_MARKS, provider);
}

function providerMark(provider: string): ProviderMark | undefined {
  return isKnownProvider(provider) ? PROVIDER_MARKS[provider] : undefined;
}

/** Props for {@link ProviderIcon}. */
export interface ProviderIconProps {
  /** Provider id, for example `"claude"` or `"codex"`. Thread rows carry it as a plain string. */
  provider: string;
  size?: ProviderIconSize;
  className?: string;
}

/**
 * The one way to show a provider. Renders the provider's authentic mark with no
 * recolour: monochrome marks are ink even inside muted text, Claude keeps its
 * own fill.
 * An unknown id renders a muted placeholder ring of the same size so rows keep
 * their alignment.
 */
export function ProviderIcon({ provider, size = 16, className }: ProviderIconProps) {
  const Mark = providerMark(provider);
  if (!Mark) {
    return (
      <span
        aria-hidden
        data-provider-icon="unknown"
        className={cn("inline-block shrink-0 rounded-full border border-muted/60", SIZE_CLASS[size], className)}
      />
    );
  }
  return (
    <span aria-hidden data-provider-icon={provider} className={cn("inline-flex shrink-0 text-ink", className)}>
      <Mark size={size} className={SIZE_CLASS[size]} />
    </span>
  );
}

const DISC_SIZE_PX = 20;
const DISC_STEP_PX = 12;

/** Props for {@link ProviderDiscStack}. */
export interface ProviderDiscStackProps {
  /** One provider id per subagent, in display order. Only the first `max` render. */
  providers: readonly string[];
  max?: number;
  className?: string;
}

/**
 * Overlapping provider discs for overview rows. Shows at most `max` discs; the
 * text beside the stack carries the total, so the stack is decorative.
 */
export function ProviderDiscStack({ providers, max = 3, className }: ProviderDiscStackProps) {
  const visible = providers.slice(0, max);
  if (visible.length === 0) return null;
  return (
    <span
      aria-hidden
      data-testid="provider-disc-stack"
      className={cn("relative block shrink-0", className)}
      style={{ width: DISC_SIZE_PX + DISC_STEP_PX * (visible.length - 1), height: DISC_SIZE_PX }}
    >
      {visible.map((provider, index) => (
        <span
          // Providers repeat within a stack, so the position is the identity.
          key={index}
          data-testid="provider-disc"
          className="absolute top-0 flex size-5 items-center justify-center rounded-full border-[1.5px] border-panel bg-selected-solid"
          style={{ left: DISC_STEP_PX * index }}
        >
          <ProviderIcon provider={provider} size={12} />
        </span>
      ))}
    </span>
  );
}

const PROVIDER_LABELS: Record<SettingsProviderId, string> = {
  claude: "Claude",
  codex: "Codex",
  copilot: "GitHub Copilot",
  cursor: "Cursor",
  devin: "Devin",
  gemini: "Gemini",
  opencode: "OpenCode",
};

/** The display name for a provider id; an unknown id shows as itself. */
export function providerLabel(provider: string): string {
  return isKnownProvider(provider) ? PROVIDER_LABELS[provider] : (provider || "Provider");
}

/** The front mark's size in a {@link ProviderIconStack}: 12 (the default) or 14. */
export type ProviderIconStackSize = 12 | 14;

// Each size lists its whole box in static strings so Tailwind can see the classes. The box is the
// front mark plus 4px and the rear mark is 2px smaller than the front. The 14 mask is centred on the
// front mark with a radius 1px beyond it; the 12 mask keeps its original box-corner centre.
const STACK_SPEC: Record<ProviderIconStackSize, { box: string; rear: ProviderIconSize; mask: string }> = {
  12: { box: "size-4", rear: 10, mask: "[mask-image:radial-gradient(circle_at_100%_100%,transparent_7px,black_7.5px)]" },
  14: { box: "size-[18px]", rear: 12, mask: "[mask-image:radial-gradient(circle_at_11px_11px,transparent_8px,black_8.5px)]" },
};

/** Props for {@link ProviderIconStack}. */
export interface ProviderIconStackProps {
  /** The thread's current provider, drawn in front at the bottom right. */
  current: string;
  /** The provider used before it, drawn behind at the top left. */
  previous: string;
  /** The front mark's size; the rear mark is 2px smaller. Defaults to 12, in a 16px box. */
  size?: ProviderIconStackSize;
  className?: string;
}

/**
 * Two provider marks stacked inside one box (16px at the default size), so a thread that switched
 * provider keeps its title aligned with single-provider rows. The rear mark is
 * masked by a circle 1px wider than the front mark, which reads as a ring in
 * the row's background whatever that background is (rest, hover, selected).
 * Decorative: the caller labels the slot.
 */
export function ProviderIconStack({ current, previous, size = 12, className }: ProviderIconStackProps) {
  const spec = STACK_SPEC[size];
  return (
    <span aria-hidden data-testid="provider-icon-stack" className={cn("relative block shrink-0", spec.box, className)}>
      <ProviderIcon
        provider={previous}
        size={spec.rear}
        className={cn("absolute left-0 top-0", spec.mask)}
      />
      <ProviderIcon provider={current} size={size} className="absolute bottom-0 right-0" />
    </span>
  );
}
