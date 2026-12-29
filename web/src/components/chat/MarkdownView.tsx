import { useMemo } from "react";
import { toast } from "sonner";
import { renderSafeMarkdown } from "@/lib/markdown";
import { cn } from "@/lib/utils";

interface MarkdownViewProps {
  content: string;
  className?: string;
  onOpenMarkdownPath?: (path: string) => void;
}

export function MarkdownView({ content, className, onOpenMarkdownPath }: MarkdownViewProps) {
  const html = useMemo(() => renderSafeMarkdown(content), [content]);

  const handleClick = (e: React.MouseEvent<HTMLDivElement>) => {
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
  };

  return (
    <div
      onClick={handleClick}
      className={cn("pipi-md", className)}
      // biome-ignore lint/security/noDangerouslySetInnerHtml: Content is strictly sanitized by DOMPurify inside renderSafeMarkdown.
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
