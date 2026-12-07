import { useEffect, useState } from "react";
import { ResizeSeam } from "@/components/ui/resize-seam";
import {
  SIDEBAR_MIN_WIDTH,
  sidebarMaxWidth,
  useSidebarWidthStore,
} from "./sidebarWidthStore";

function useViewportWidth(): number {
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  useEffect(() => {
    const handleResize = () => {
      setViewportWidth(window.innerWidth);
      useSidebarWidthStore.getState().fitToViewport();
    };
    handleResize();
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);
  return viewportWidth;
}

/**
 * The docked sidebar's right edge: drag or arrow keys resize it, a double-click
 * returns it to the default width. Sits inside the sidebar's positioned frame.
 */
export function SidebarResizeSeam() {
  const width = useSidebarWidthStore((s) => s.width);
  const setWidth = useSidebarWidthStore((s) => s.setWidth);
  const resetWidth = useSidebarWidthStore((s) => s.resetWidth);
  const viewportWidth = useViewportWidth();

  return (
    <ResizeSeam
      label="Resize sidebar"
      width={width}
      min={SIDEBAR_MIN_WIDTH}
      max={sidebarMaxWidth(viewportWidth)}
      onWidthChange={setWidth}
      onReset={resetWidth}
      testId="sidebar-resize-seam"
    />
  );
}
