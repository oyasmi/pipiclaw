import { useCallback, useLayoutEffect, useState } from "react";

/**
 * Tracks container width via a state-backed callback ref + ResizeObserver so master-detail panes
 * stay accurate across Radix `TabsContent` unmount/remount cycles and window resizes.
 */
export function useSplitPane(minSplitWidth = 760) {
  const [node, setNode] = useState<HTMLDivElement | null>(null);
  const [split, setSplit] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth >= minSplitWidth : true,
  );
  const [detailOpen, setDetailOpen] = useState(false);

  useLayoutEffect(() => {
    const measure = () => {
      if (node && node.clientWidth > 0) {
        setSplit(node.clientWidth >= minSplitWidth);
      } else if (typeof window !== "undefined") {
        setSplit(window.innerWidth >= minSplitWidth);
      }
    };
    measure();

    let observer: ResizeObserver | undefined;
    if (node && typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(measure);
      observer.observe(node);
    }
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [node, minSplitWidth]);

  const openDetail = useCallback(() => setDetailOpen(true), []);

  return { paneRef: setNode, split, detailOpen, setDetailOpen, openDetail };
}
