import type { ComponentType } from "react";
import {
  hasInAppBrowser,
  type LinkClickKind,
  type LinkDestination,
  type LinkKind,
} from "@/features/links/link-destinations";
import { isMac } from "@/lib/platform";
import { useSettingsStore, type SettingsPatch } from "@/stores/settingsStore";
import { Keycaps } from "../Keycaps";
import type { SettingRowProps } from "../setting-def";
import { SettingRowFrame } from "../Setting";
import type { SettingsPickOption } from "../SettingsSelectPicker";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

const MODIFIER_KEY = isMac ? "⌘" : "Ctrl";

const CHOICE_LABEL: Record<LinkDestination, string> = {
  panel: "Right panel",
  browser: "In-app Browser",
  system: "System browser",
};

/**
 * What a row offers on this client. The web app has no in-app Browser, so its "browser" choice is a new tab
 * and the system browser choice is not listed: both open the same new tab.
 */
function choicesOf(kind: LinkKind, inAppBrowser: boolean): SettingsPickOption[] {
  const destinations: readonly LinkDestination[] =
    kind === "pullRequest" ? ["panel", "browser", "system"] : ["browser", "system"];
  return destinations
    .filter((destination) => inAppBrowser || destination !== "system")
    .map((destination) => ({
      value: destination,
      label: !inAppBrowser && destination === "browser" ? "New tab" : CHOICE_LABEL[destination],
      disabled: false,
    }));
}

function patchOf(kind: LinkKind, click: LinkClickKind, destination: LinkDestination): SettingsPatch {
  if (kind === "pullRequest") {
    return { links: { pullRequest: click === "click" ? { click: destination } : { modifiedClick: destination } } };
  }
  // The picker never offers the right panel for another web link; the contract rejects it too.
  const web = destination === "panel" ? "browser" : destination;
  return { links: { web: click === "click" ? { click: web } : { modifiedClick: web } } };
}

/**
 * A Links settings row for one click of one link kind: the click drawn as keycaps on the page, a plain
 * label in search results, and a right-aligned select of where that click opens the link.
 */
export function linkChoiceRow(kind: LinkKind, click: LinkClickKind): ComponentType<SettingRowProps> {
  return function LinkChoiceRow({ def, variant }: SettingRowProps) {
    const stored = useSettingsStore((state) => state.settings.links[kind][click]);
    const update = useSettingsStore((state) => state.update);
    const inAppBrowser = hasInAppBrowser();
    // A choice saved on the desktop as System browser shows as the new tab it is here, until the person picks again.
    const value = !inAppBrowser && stored === "system" ? "browser" : stored;
    const keys = click === "click" ? ["Click"] : [MODIFIER_KEY, "Click"];
    return (
      <SettingRowFrame def={def} variant={variant} label={variant === "page" ? <Keycaps keys={keys} /> : undefined} className="min-h-13">
        <Select
          value={value}
          onValueChange={(next) => {
            if (next === "panel" || next === "browser" || next === "system") void update(patchOf(kind, click, next));
          }}
          items={choicesOf(kind, inAppBrowser)}
        >
          <SelectTrigger size="compact" aria-label={def.label} data-testid={`settings-links-${kind}-${click}`} className="w-auto rounded-full border-0 bg-transparent shadow-none">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {choicesOf(kind, inAppBrowser).map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
          </SelectContent>
        </Select>
      </SettingRowFrame>
    );
  };
}
