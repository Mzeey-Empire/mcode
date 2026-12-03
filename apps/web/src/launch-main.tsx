import "@fontsource-variable/jetbrains-mono/index.css";
import "@fontsource-variable/public-sans/wght.css";
import "@fontsource-variable/public-sans/wght-italic.css";
import { renderLaunchSurface } from "./features/launch/render-launch-surface";
import "./index.css";

// Entry of launch.html, the page of the database update card. It stays apart from main.tsx so the card window
// loads only the card: the server is not listening yet, so nothing here may open the transport or the app.
renderLaunchSurface(document.getElementById("root")!);
