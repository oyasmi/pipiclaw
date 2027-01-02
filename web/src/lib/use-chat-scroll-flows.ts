import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  AUTO_LOAD_OLDER_THRESHOLD_PX,
  clampScrollTop,
  distanceFromBottom,
  isNearBottom,
  loadSavedScrollAnchor,
  saveScrollAnchor,
  selectHighestPriorityCommit,
} from "@/lib/chat-scroll-flows";

interface UseChatScrollFlowsOptions {
  scrollRef: RefObject<HTMLDivElement | null>;
  conversationId?: string | null;
  hasTimeline: boolean;
  loading: boolean;
  streaming: boolean;
  itemCount: number;
  tailFingerprint?: number | string;
  hasOlder?: boolean;
  loadingOlder?: boolean;
  onLoadOlder?: () => void;
}

export function useChatScrollFlows(opts: UseChatScrollFlowsOptions) {
  const {
    scrollRef,
    conversationId,
    hasTimeline,
    loading,
    streaming,
    itemCount,
    tailFingerprint,
    hasOlder,
    loadingOlder,
    onLoadOlder,
  } = opts;

  const initialSavedAnchor = conversationId ? loadSavedScrollAnchor(conversationId) : null;
  const stickToBottomRef = useRef(!initialSavedAnchor);
  const lastScrollTopRef = useRef(0);
  const rafRef = useRef<number | null>(null);
  const prependPrevHeightRef = useRef<number | null>(null);
  const restorationAnchorRef = useRef<{ anchorId: string; offsetPx: number } | null>(initialSavedAnchor);
  const layoutDirtyRef = useRef(false);
  const restoredForConvRef = useRef<string | null>(null);
  const lastAutoLoadKeyRef = useRef<string | null>(null);
  const loadingRef = useRef(loading);
  const conversationIdRef = useRef(conversationId);
  loadingRef.current = loading;
  conversationIdRef.current = conversationId;
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);

  const captureAnchor = useCallback((): { anchorId: string; offsetPx: number } | null => {
    const el = scrollRef.current;
    if (!el) return null;
    const containerRect = el.getBoundingClientRect();
    const nodes = el.querySelectorAll<HTMLElement>("[data-scroll-anchor-id]");
    for (const node of nodes) {
      const rect = node.getBoundingClientRect();
      if (rect.bottom > containerRect.top + 4) {
        const anchorId = node.getAttribute("data-scroll-anchor-id");
        if (anchorId && !anchorId.startsWith("opt_user_")) {
          return { anchorId, offsetPx: rect.top - containerRect.top };
        }
      }
    }
    return null;
  }, [scrollRef]);

  const flushFrame = useCallback(() => {
    rafRef.current = null;
    const el = scrollRef.current;
    if (!el) return;

    const kind = selectHighestPriorityCommit({
      restoration: restorationAnchorRef.current,
      prependPrevHeight: prependPrevHeightRef.current,
      followBottom: stickToBottomRef.current,
      layoutDirty: layoutDirtyRef.current,
    });

    if (kind === "restoration") {
      if (loadingRef.current) return;
      const target = restorationAnchorRef.current;
      restorationAnchorRef.current = null;
      if (conversationIdRef.current) {
        restoredForConvRef.current = conversationIdRef.current;
      }
      if (target) {
        const escaped =
          typeof CSS !== "undefined" && typeof CSS.escape === "function"
            ? CSS.escape(target.anchorId)
            : target.anchorId.replace(/"/g, '\\"');
        const node = el.querySelector<HTMLElement>(`[data-scroll-anchor-id="${escaped}"]`);
        if (node) {
          const delta = node.getBoundingClientRect().top - el.getBoundingClientRect().top - target.offsetPx;
          el.scrollTop = clampScrollTop(el.scrollTop + delta, el.scrollHeight, el.clientHeight);
          lastScrollTopRef.current = el.scrollTop;
          stickToBottomRef.current = isNearBottom(el);
          setShowJumpToBottom(!stickToBottomRef.current && distanceFromBottom(el) > 120);
        } else {
          stickToBottomRef.current = true;
          el.scrollTop = el.scrollHeight;
        }
      }
      prependPrevHeightRef.current = null;
      layoutDirtyRef.current = false;
      return;
    }

    if (kind === "prepend") {
      const prevHeight = prependPrevHeightRef.current;
      prependPrevHeightRef.current = null;
      if (prevHeight !== null) {
        const delta = el.scrollHeight - prevHeight;
        if (delta > 0) {
          el.scrollTop = clampScrollTop(el.scrollTop + delta, el.scrollHeight, el.clientHeight);
          lastScrollTopRef.current = el.scrollTop;
        }
      }
      layoutDirtyRef.current = false;
      return;
    }

    if (kind === "follow") {
      if (conversationIdRef.current && !loadingRef.current) {
        restoredForConvRef.current = conversationIdRef.current;
      }
      el.scrollTop = el.scrollHeight;
      lastScrollTopRef.current = el.scrollTop;
      setShowJumpToBottom(false);
      layoutDirtyRef.current = false;
      return;
    }

    if (kind === "layout") {
      layoutDirtyRef.current = false;
      el.scrollTop = clampScrollTop(el.scrollTop, el.scrollHeight, el.clientHeight);
      lastScrollTopRef.current = el.scrollTop;
    }
  }, [scrollRef]);

  const scheduleCommit = useCallback(() => {
    if (rafRef.current !== null) return;
    rafRef.current = requestAnimationFrame(flushFrame);
  }, [flushFrame]);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, []);

  // Reset restoration marker and scroll baseline before paint when switching conversations.
  useLayoutEffect(() => {
    restoredForConvRef.current = null;
    prependPrevHeightRef.current = null;
    lastAutoLoadKeyRef.current = null;
    lastScrollTopRef.current = 0;
    if (!conversationId) {
      stickToBottomRef.current = true;
      restorationAnchorRef.current = null;
      return;
    }
    const saved = loadSavedScrollAnchor(conversationId);
    if (saved) {
      restorationAnchorRef.current = saved;
      stickToBottomRef.current = false;
    } else {
      restorationAnchorRef.current = null;
      stickToBottomRef.current = true;
    }
  }, [conversationId]);

  // Apply initial restoration before paint once timeline items for this conversation mount.
  useLayoutEffect(() => {
    if (loading) {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      return;
    }
    if (!hasTimeline) return;
    if (conversationId && restoredForConvRef.current !== conversationId) {
      const el = scrollRef.current;
      if (el) {
        flushFrame();
        return;
      }
      scheduleCommit();
      return;
    }
    if (stickToBottomRef.current || prependPrevHeightRef.current !== null) {
      scheduleCommit();
    }
  }, [
    hasTimeline,
    loading,
    conversationId,
    itemCount,
    tailFingerprint,
    streaming,
    scrollRef,
    flushFrame,
    scheduleCommit,
  ]);

  // Keep tail anchored across resize/reflow when following bottom.
  // Observe both the scroll container and its inner content wrapper so streaming height growth triggers commits.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (stickToBottomRef.current) {
        scheduleCommit();
      } else {
        layoutDirtyRef.current = true;
        scheduleCommit();
      }
    });
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, [hasTimeline, scrollRef, scheduleCommit]);

  const markPrependStart = useCallback(() => {
    const el = scrollRef.current;
    if (el) {
      prependPrevHeightRef.current = el.scrollHeight;
      stickToBottomRef.current = false;
    }
  }, [scrollRef]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el || loadingRef.current) return;
    if (conversationId && restoredForConvRef.current !== conversationId && restorationAnchorRef.current !== null) {
      return;
    }
    const currentTop = clampScrollTop(el.scrollTop, el.scrollHeight, el.clientHeight);
    const movedUp = currentTop < lastScrollTopRef.current - 1;
    lastScrollTopRef.current = currentTop;

    if (movedUp) {
      stickToBottomRef.current = false;
      restorationAnchorRef.current = null;
    } else if (isNearBottom(el)) {
      stickToBottomRef.current = true;
      if (conversationId) saveScrollAnchor(conversationId, null);
    }

    const dist = distanceFromBottom(el);
    setShowJumpToBottom(!stickToBottomRef.current && dist > 120);

    if (conversationId && !stickToBottomRef.current) {
      const anchor = captureAnchor();
      if (anchor) saveScrollAnchor(conversationId, anchor);
    }

    if (hasOlder && !loadingOlder && onLoadOlder && currentTop <= AUTO_LOAD_OLDER_THRESHOLD_PX && itemCount > 0) {
      const key = `${conversationId ?? ""}:${itemCount}`;
      if (lastAutoLoadKeyRef.current !== key) {
        lastAutoLoadKeyRef.current = key;
        markPrependStart();
        onLoadOlder();
      }
    }
  }, [scrollRef, conversationId, captureAnchor, hasOlder, loadingOlder, onLoadOlder, itemCount, markPrependStart]);

  const scrollToTop = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottomRef.current = false;
    el.scrollTop = 0;
    lastScrollTopRef.current = 0;
    setShowJumpToBottom(distanceFromBottom(el) > 120);
  }, [scrollRef]);

  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottomRef.current = true;
    restorationAnchorRef.current = null;
    if (conversationId) saveScrollAnchor(conversationId, null);
    el.scrollTop = el.scrollHeight;
    lastScrollTopRef.current = el.scrollTop;
    setShowJumpToBottom(false);
  }, [scrollRef, conversationId]);

  return {
    showJumpToBottom,
    handleScroll,
    markPrependStart,
    scrollToTop,
    scrollToBottom,
  };
}
