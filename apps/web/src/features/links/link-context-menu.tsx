import { ExternalLink, Globe, Link as LinkIcon, PanelRight } from "lucide-react";
import { useCallback, useState, type MouseEvent, type ReactNode } from "react";
import { ContextMenu, type ContextMenuItem } from "@/components/ui/context-menu";
import { ShortcutCombo } from "@/components/ui/shortcut-keys";
import { isMac } from "@/lib/platform";
import { useSettingsStore } from "@/stores/settingsStore";
import { useToastStore } from "@/stores/toastStore";
import {
  clicksTo,
  destinationsOf,
  hasInAppBrowser,
  isWebLink,
  linkKindOf,
  type LinkClickKind,
  type LinkDestination,
  type LinkKind,
  type LinkSettings,
} from "./link-destinations";
import { openLinkAt } from "./open-link";

const MODIFIER_KEY = isMac ? "⌘" : "Ctrl";

const DESKTOP_LABEL: Record<LinkDestination, string> = {
  panel: "Open in right panel",
  browser: "Open in in-app Browser",
  system: "Open in system browser",
};

const ICON: Record<LinkDestination, ReactNode> = {
  panel: <PanelRight />,
  browser: <Globe />,
  system: <ExternalLink />,
};

interface MenuDestination {
  readonly destination: LinkDestination;
  readonly label: string;
  readonly clicks: readonly LinkClickKind[];
}

/**
 * The places a link's menu lists. The web app has no in-app Browser, so its two browser choices are one
 * "Open in new tab" row that stands for whichever click opens either of them.
 */
function menuDestinations(kind: LinkKind, links: LinkSettings, inAppBrowser: boolean): MenuDestination[] {
  return destinationsOf(kind).flatMap((destination): MenuDestination[] => {
    if (inAppBrowser) return [{ destination, label: DESKTOP_LABEL[destination], clicks: clicksTo(kind, destination, links) }];
    if (destination === "panel") return [{ destination, label: DESKTOP_LABEL.panel, clicks: clicksTo(kind, "panel", links) }];
    if (destination === "browser") return [];
    const clicks = (["click", "modifiedClick"] as const).filter(
      (click) => !clicksTo(kind, "panel", links).includes(click),
    );
    return [{ destination, label: "Open in new tab", clicks }];
  });
}

function clickKeys(click: LinkClickKind): readonly string[] {
  return click === "click" ? ["Click"] : [MODIFIER_KEY, "Click"];
}

function BindingHint({ clicks }: { readonly clicks: readonly LinkClickKind[] }) {
  if (clicks.length === 0) return null;
  return (
    <span className="flex items-center gap-1 text-muted">
      {clicks.map((click) => (
        <ShortcutCombo key={click} keys={clickKeys(click)} />
      ))}
    </span>
  );
}

function copyLink(url: string): void {
  const toast = useToastStore.getState();
  const clipboard = navigator.clipboard;
  if (!clipboard?.writeText) {
    toast.show({ kind: "failed", title: "Couldn't copy link", meta: "Clipboard API is unavailable in this environment." });
    return;
  }
  clipboard.writeText(url).then(
    () => toast.show({ kind: "info", title: "Link copied" }),
    (error: unknown) => toast.show({ kind: "failed", title: "Couldn't copy link", meta: String(error) }),
  );
}

/** No rows beyond the standard ones; a stable value so a host that adds none never changes its props. */
const NO_EXTRA_ITEMS: readonly ContextMenuItem[] = [];

/**
 * The rows of a web link's context menu: every place the link can open, each marked with the click that
 * already opens it there, then Copy link, then any `extraItems` the link's own kind adds.
 */
export function linkMenuItems(
  url: string,
  threadId: string | null | undefined,
  links: LinkSettings,
  extraItems: readonly ContextMenuItem[] = NO_EXTRA_ITEMS,
): ContextMenuItem[] {
  const opens = menuDestinations(linkKindOf(url), links, hasInAppBrowser()).map(
    ({ destination, label, clicks }): ContextMenuItem => ({
      label,
      icon: ICON[destination],
      trailing: <BindingHint clicks={clicks} />,
      onClick: () => openLinkAt(url, destination, threadId),
    }),
  );
  return [
    ...opens,
    { label: "", onClick: () => undefined, divider: true },
    { label: "Copy link", icon: <LinkIcon />, onClick: () => copyLink(url) },
    ...extraItems,
  ];
}

/** What a host of many links adds: open the menu for the link under the pointer, and the menu to render. */
export interface LinkMenu {
  readonly openMenu: (url: string, event: MouseEvent) => void;
  readonly menu: ReactNode;
}

/**
 * A right-click menu shared by the links of one surface, such as a rendered markdown document. Anything
 * that is not an http(s) link keeps the browser's own menu. Render `menu` next to the links; it draws in a
 * portal, so it is never clipped.
 */
export function useLinkMenu(threadId: string | null | undefined, extraItems: readonly ContextMenuItem[] = NO_EXTRA_ITEMS): LinkMenu {
  const links = useSettingsStore((state) => state.settings.links);
  const [open, setOpen] = useState<{ url: string; x: number; y: number; anchor: Element } | null>(null);
  const close = useCallback(() => setOpen(null), []);
  const openMenu = useCallback((url: string, event: MouseEvent) => {
    if (!isWebLink(url)) return;
    event.preventDefault();
    event.stopPropagation();
    setOpen({ url, x: event.clientX, y: event.clientY, anchor: event.currentTarget });
  }, []);
  const menu = open ? (
    <ContextMenu x={open.x} y={open.y} anchor={open.anchor} items={linkMenuItems(open.url, threadId, links, extraItems)} onClose={close} />
  ) : null;
  return { openMenu, menu };
}

/** What a single link adds to its host: the handler that opens the menu, and the menu to render beside it. */
export interface LinkContextMenu {
  readonly onContextMenu: (event: MouseEvent) => void;
  readonly menu: ReactNode;
}

/** {@link useLinkMenu} for a host that is one link, such as a pull request row. */
export function useLinkContextMenu(
  url: string | null | undefined,
  threadId: string | null | undefined,
  extraItems: readonly ContextMenuItem[] = NO_EXTRA_ITEMS,
): LinkContextMenu {
  const { openMenu, menu } = useLinkMenu(threadId, extraItems);
  const onContextMenu = useCallback((event: MouseEvent) => {
    if (url) openMenu(url, event);
  }, [openMenu, url]);
  return { onContextMenu, menu };
}
