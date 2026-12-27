import type * as React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";

const LEFT_MIN = 264;
const LEFT_MAX = 420;
const LEFT_DEFAULT = 280;
const CENTER_MIN = 400;
const RIGHT_MIN = 300;
const MOBILE_BREAKPOINT = 768;
const TABLET_SIDEBAR_BREAKPOINT = 1024;
const INSPECTOR_OVERLAY_BREAKPOINT = 1360;
const STORAGE_LEFT = "pipiclaw.layout.leftWidth";
const STORAGE_RIGHT = "pipiclaw.layout.rightRatio";

interface ThreeColumnFrameProps {
  leftOpen: boolean;
  onLeftOpenChange: (open: boolean) => void;
  rightOpen: boolean;
  onRightOpenChange?: (open: boolean) => void;
  rightFullscreen: boolean;
  sidebar: React.ReactNode;
  main: React.ReactNode;
  inspector: React.ReactNode;
}

export function ThreeColumnFrame({
  leftOpen,
  onLeftOpenChange,
  rightOpen,
  onRightOpenChange,
  rightFullscreen,
  sidebar,
  main,
  inspector,
}: ThreeColumnFrameProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [viewportWidth, setViewportWidth] = useState(() => (typeof window !== "undefined" ? window.innerWidth : 1440));
  const wasCompactSidebarRef = useRef(viewportWidth < TABLET_SIDEBAR_BREAKPOINT);
  const desktopLeftOpenRef = useRef(leftOpen);
  const isMobile = viewportWidth < MOBILE_BREAKPOINT;
  const isCompactSidebar = viewportWidth < TABLET_SIDEBAR_BREAKPOINT;
  const isInspectorOverlay = viewportWidth < INSPECTOR_OVERLAY_BREAKPOINT;

  const [leftWidth, setLeftWidth] = useState(() => {
    try {
      const saved = Number(localStorage.getItem(STORAGE_LEFT));
      if (Number.isFinite(saved) && saved >= LEFT_MIN && saved <= LEFT_MAX) return saved;
    } catch {
      // Ignore storage access errors.
    }
    return LEFT_DEFAULT;
  });
  const [rightRatio, setRightRatio] = useState(() => {
    try {
      const saved = Number(localStorage.getItem(STORAGE_RIGHT));
      if (Number.isFinite(saved) && saved >= 0.25 && saved <= 0.7) return saved;
    } catch {
      // Ignore storage access errors.
    }
    return 0.36;
  });

  useEffect(() => {
    if (!isCompactSidebar && !wasCompactSidebarRef.current) {
      desktopLeftOpenRef.current = leftOpen;
    }
  }, [leftOpen, isCompactSidebar]);

  useEffect(() => {
    const onResize = () => {
      const nextWidth = window.innerWidth;
      setViewportWidth(nextWidth);
      const nextCompact = nextWidth < TABLET_SIDEBAR_BREAKPOINT;
      if (nextCompact && !wasCompactSidebarRef.current) {
        onLeftOpenChange(false);
      } else if (!nextCompact && wasCompactSidebarRef.current) {
        onLeftOpenChange(desktopLeftOpenRef.current);
      }
      wasCompactSidebarRef.current = nextCompact;
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [onLeftOpenChange]);

  useEffect(() => {
    if (!rightOpen || (!isInspectorOverlay && !isMobile && !rightFullscreen)) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const target = e.target;
      if (
        target instanceof Element &&
        (target.closest('[role="dialog"]') || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))
      ) {
        return;
      }
      onRightOpenChange?.(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [rightOpen, isInspectorOverlay, isMobile, rightFullscreen, onRightOpenChange]);

  // Clamp docked right inspector width so left + center (>= 400px) + right never overflows viewport.
  const maxDockedRight = Math.max(
    RIGHT_MIN,
    Math.min(Math.round(viewportWidth * 0.7), viewportWidth - (leftOpen ? leftWidth : 0) - CENTER_MIN),
  );
  const dockedRightWidth = Math.max(RIGHT_MIN, Math.min(maxDockedRight, Math.round(viewportWidth * rightRatio)));

  const startDragLeft = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      const startX = e.clientX;
      const initial = leftWidth;
      const onMove = (ev: MouseEvent) => {
        const total = containerRef.current?.clientWidth ?? window.innerWidth;
        const maxAllowed = Math.min(LEFT_MAX, total - CENTER_MIN - (rightOpen && !isInspectorOverlay ? RIGHT_MIN : 0));
        const next = Math.max(LEFT_MIN, Math.min(maxAllowed, initial + (ev.clientX - startX)));
        setLeftWidth(next);
        try {
          localStorage.setItem(STORAGE_LEFT, String(Math.round(next)));
        } catch {
          // Ignore storage error.
        }
      };
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    },
    [leftWidth, rightOpen, isInspectorOverlay],
  );

  const startDragRight = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      const total = containerRef.current?.clientWidth ?? window.innerWidth;
      const onMove = (ev: MouseEvent) => {
        const rawWidth = total - ev.clientX;
        const maxWidth = Math.min(total * 0.7, total - (leftOpen ? leftWidth : 0) - CENTER_MIN);
        const clamped = Math.max(RIGHT_MIN, Math.min(maxWidth, rawWidth));
        const ratio = clamped / total;
        setRightRatio(ratio);
        try {
          localStorage.setItem(STORAGE_RIGHT, ratio.toFixed(3));
        } catch {
          // Ignore storage error.
        }
      };
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    },
    [leftOpen, leftWidth],
  );

  return (
    <div ref={containerRef} className="relative flex h-full w-full overflow-hidden bg-background">
      {/* Left Sidebar: fixed width on desktop (>= 1024px), drawer overlay on tablet & mobile */}
      {isCompactSidebar
        ? leftOpen && (
            <div className="fixed inset-0 z-40 flex">
              <div className="h-full w-[290px] max-w-[85vw] border-r border-border bg-sidebar shadow-xl">{sidebar}</div>
              <button
                type="button"
                aria-label="关闭侧边栏"
                className="flex-1 bg-black/40 backdrop-blur-[1.5px]"
                onClick={() => onLeftOpenChange(false)}
              />
            </div>
          )
        : leftOpen &&
          !rightFullscreen && (
            <>
              <aside
                style={{ width: `${Math.min(leftWidth, viewportWidth - CENTER_MIN)}px` }}
                className="h-full shrink-0 bg-sidebar select-none"
              >
                {sidebar}
              </aside>
              <div
                role="separator"
                aria-orientation="vertical"
                onMouseDown={startDragLeft}
                className="z-10 -mx-0.5 w-1 shrink-0 cursor-col-resize bg-transparent transition-colors hover:bg-ring/35"
              />
            </>
          )}

      {/* Main Stage (protected >= 400px on desktop) */}
      <main
        className={cn(
          "@container flex h-full min-w-0 flex-1 flex-col bg-background",
          !isMobile && "min-w-[400px]",
          rightOpen && rightFullscreen && "hidden",
        )}
      >
        {main}
      </main>

      {/* Right Inspector */}
      {rightOpen &&
        (isMobile || rightFullscreen ? (
          <section className="fixed inset-0 z-40 flex h-full w-full flex-col bg-card">{inspector}</section>
        ) : isInspectorOverlay ? (
          <div className="fixed inset-0 z-40 flex justify-end">
            <button
              type="button"
              aria-label="收起右侧检视面板"
              className="flex-1 bg-black/40 backdrop-blur-[1.5px]"
              onClick={() => onRightOpenChange?.(false)}
            />
            <section className="flex h-full w-[min(520px,92vw)] shrink-0 flex-col border-l border-border bg-card shadow-xl">
              {inspector}
            </section>
          </div>
        ) : (
          <>
            <div
              role="separator"
              aria-orientation="vertical"
              onMouseDown={startDragRight}
              className="z-10 -mx-0.5 w-1 shrink-0 cursor-col-resize bg-transparent transition-colors hover:bg-ring/35"
            />
            <section
              style={{ width: `${dockedRightWidth}px`, minWidth: `${RIGHT_MIN}px` }}
              className="flex h-full shrink-0 flex-col border-l border-border bg-card"
            >
              {inspector}
            </section>
          </>
        ))}
    </div>
  );
}
