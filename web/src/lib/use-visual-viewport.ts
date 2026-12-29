import { useEffect } from "react";

/**
 * Sync `--pipi-vv-height` and `--pipi-vv-offset-bottom` on touch devices using `visualViewport`
 * so on-screen soft keyboards (iOS/iPadOS) never cover the Composer or leave outer viewport offset.
 */
export function useVisualViewport(): void {
  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    const vv = window.visualViewport;
    if (!vv) return;
    const root = document.documentElement;
    let rafId: number | null = null;

    const apply = () => {
      rafId = null;
      const height = Math.round(vv.height);
      const bottomOffset = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
      root.style.setProperty("--pipi-vv-height", `${height}px`);
      root.style.setProperty("--pipi-vv-offset-bottom", `${bottomOffset}px`);
      if (vv.offsetTop > 0) {
        window.scrollTo(0, 0);
      }
    };

    const schedule = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(apply);
    };

    apply();
    vv.addEventListener("resize", schedule);
    vv.addEventListener("scroll", schedule);
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      vv.removeEventListener("resize", schedule);
      vv.removeEventListener("scroll", schedule);
      root.style.removeProperty("--pipi-vv-height");
      root.style.removeProperty("--pipi-vv-offset-bottom");
    };
  }, []);
}
