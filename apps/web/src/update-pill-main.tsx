import "@fontsource-variable/jetbrains-mono/index.css";
import "@fontsource-variable/public-sans/wght.css";
import "@fontsource-variable/public-sans/wght-italic.css";
import { createRoot } from "react-dom/client";
import { SidebarFrame } from "@/components/sidebar/Sidebar";
import { SidebarFooter } from "@/components/sidebar/SidebarFooter";
import { useUpdateStore } from "@/stores/updateStore";
import "./index.css";

/**
 * Dev-only page for apps/web/scripts/update-pill-parity.mjs: the real sidebar frame and footer with the update slot,
 * for a desktop bridge the script fakes. It never opens the transport, so it cannot reach a running server.
 */
const app = window.desktopBridge?.app;
if (!app) throw new Error("update-pill.html needs the fake desktop bridge the parity script installs");

const hydrate = async () => {
  useUpdateStore.setState({ version: await app.getVersion(), stage: "stable" });
};
void hydrate();

createRoot(document.getElementById("root")!).render(
  <div className="flex h-screen bg-page">
    <SidebarFrame className={undefined} settingsOpen={false}>
      <div className="min-h-0 flex-1" />
      <SidebarFooter settingsOpen={false} onOpenSettings={() => {}} />
    </SidebarFrame>
  </div>,
);
