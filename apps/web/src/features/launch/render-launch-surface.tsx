import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { LaunchSurface } from "./LaunchSurface";

/** Renders the launch card into the page's root element. */
export function renderLaunchSurface(root: HTMLElement): void {
  createRoot(root).render(
    <StrictMode>
      <LaunchSurface />
    </StrictMode>,
  );
}
