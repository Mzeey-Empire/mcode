import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { LaunchSurface } from "./LaunchSurface";

/** Replaces the page preloader with the launch card. */
export function renderLaunchSurface(root: HTMLElement): void {
  createRoot(root).render(
    <StrictMode>
      <LaunchSurface />
    </StrictMode>,
  );
}
