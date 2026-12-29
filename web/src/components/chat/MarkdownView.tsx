import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { MermaidBlock } from "@/components/chat/MermaidBlock";
import { renderSafeMarkdown, splitMarkdownByMermaid } from "@/lib/markdown";
import { cn } from "@/lib/utils";

const STREAM_RENDER_INTERVAL_MS = 32;

interface MarkdownViewProps {
  content: string;
  className?: string;
  streaming?: boolean;
  onOpenMarkdownPath?: (path: string) => void;
}

const MarkdownSegmentView = memo(function MarkdownSegmentView({ content }: { content: string }) {
  const html = useMemo(() => renderSafeMarkdown(content), [content]);
  return (
    <div
      // biome-ignore lint/security/noDangerouslySetInnerHtml: Content is strictly sanitized by DOMPurify inside renderSafeMarkdown.
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
});

/**
 * Coalesces rapid streaming Markdown updates to at most one parse per ~32ms / animation frame.
 * First non-empty chunk renders synchronously (0ms TTFT); non-streaming content and streaming->false
 * transitions always flush synchronously so completed prose and tests never observe stale text.
 */
function useThrottledMarkdownContent(content: string, streaming: boolean): string {
  const [throttledContent, setThrottledContent] = useState(content);
  const latestContentRef = useRef(content);
  latestContentRef.current = content;
  const lastCommittedAtRef = useRef(content.length > 0 ? Date.now() : 0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rafRef = useRef<number | null>(null);

  const cancelPending = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (rafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);

  // Cancel any pending throttle timer/rAF strictly on unmount (not on every content change,
  // which would turn throttling into indefinite debouncing during rapid token bursts).
  useEffect(() => cancelPending, [cancelPending]);

  useEffect(() => {
    if (!streaming) {
      cancelPending();
      if (throttledContent !== content) {
        lastCommittedAtRef.current = Date.now();
        setThrottledContent(content);
      }
      return;
    }

    if (content === throttledContent) return;

    if (throttledContent.length === 0 && content.length > 0) {
      cancelPending();
      lastCommittedAtRef.current = Date.now();
      setThrottledContent(content);
      return;
    }

    if (timerRef.current !== null || rafRef.current !== null) return;

    const commit = () => {
      timerRef.current = null;
      rafRef.current = null;
      lastCommittedAtRef.current = Date.now();
      setThrottledContent(latestContentRef.current);
    };

    const elapsed = Date.now() - lastCommittedAtRef.current;
    const remaining = Math.max(0, STREAM_RENDER_INTERVAL_MS - elapsed);
    if (remaining <= 16 && typeof requestAnimationFrame === "function") {
      rafRef.current = requestAnimationFrame(commit);
    } else {
      timerRef.current = setTimeout(commit, remaining);
    }
  }, [cancelPending, content, streaming, throttledContent]);

  return !streaming || (throttledContent.length === 0 && content.length > 0) ? content : throttledContent;
}

export const MarkdownView = memo(function MarkdownView({
  content,
  className,
  streaming = false,
  onOpenMarkdownPath,
}: MarkdownViewProps) {
  const displayContent = useThrottledMarkdownContent(content, streaming);
  const segments = useMemo(() => splitMarkdownByMermaid(displayContent), [displayContent]);
  const singleMarkdownContent = segments.length === 1 && segments[0]?.kind === "markdown" ? segments[0].content : null;
  const singleHtml = useMemo(
    () => (singleMarkdownContent !== null ? renderSafeMarkdown(singleMarkdownContent) : null),
    [singleMarkdownContent],
  );

  const handleClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;

      const copyBtn = target.closest<HTMLButtonElement>("button[data-copy-code]");
      if (copyBtn) {
        const code = copyBtn.closest(".pipi-code-block")?.querySelector("pre code")?.textContent ?? "";
        void navigator.clipboard
          .writeText(code)
          .then(() => {
            copyBtn.textContent = "已复制";
            setTimeout(() => {
              copyBtn.textContent = "复制";
            }, 1500);
          })
          .catch(() => toast.error("复制失败"));
        return;
      }

      const anchor = target.closest<HTMLAnchorElement>("a");
      if (anchor && onOpenMarkdownPath) {
        const wsPath = anchor.getAttribute("data-workspace-path");
        if (wsPath) {
          e.preventDefault();
          onOpenMarkdownPath(wsPath);
          return;
        }
        const href = anchor.getAttribute("href") ?? "";
        if (href && !/^https?:\/\//i.test(href) && !href.startsWith("#") && /\.md(?:$|[?#])/i.test(href)) {
          e.preventDefault();
          onOpenMarkdownPath(href.split(/[?#]/)[0] ?? href);
        }
      }
    },
    [onOpenMarkdownPath],
  );

  if (singleHtml !== null) {
    return (
      <div
        onClick={handleClick}
        className={cn("pipi-md", className)}
        // biome-ignore lint/security/noDangerouslySetInnerHtml: Content is strictly sanitized by DOMPurify inside renderSafeMarkdown.
        dangerouslySetInnerHTML={{ __html: singleHtml }}
      />
    );
  }

  return (
    <div onClick={handleClick} className={cn("pipi-md", className)}>
      {segments.map((seg, idx) =>
        seg.kind === "mermaid" ? (
          <MermaidBlock key={`mermaid-${idx}`} source={seg.source} />
        ) : (
          <MarkdownSegmentView key={`md-${idx}`} content={seg.content} />
        ),
      )}
    </div>
  );
});
