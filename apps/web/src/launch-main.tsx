import "@fontsource-variable/jetbrains-mono/index.css";
import "@fontsource-variable/public-sans/wght.css";
import "@fontsource-variable/public-sans/wght-italic.css";
import { renderLaunchSurface } from "./features/launch/render-launch-surface";
import "./index.css";

renderLaunchSurface(document.getElementById("root")!);
