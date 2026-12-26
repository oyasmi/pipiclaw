import { Check, Copy, ExternalLink, Loader2, X } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { toast } from "sonner";
import { MarkdownView } from "@/components/chat/MarkdownView";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api, buildRawFileUrl } from "@/lib/api-client";
import type { DocumentPreviewTarget } from "@/lib/types";

export function DocumentTabView({
  desk,
  doc,
  onSelectPreviewDoc,
}: {
  desk: string;
  doc: DocumentPreviewTarget;
  onSelectPreviewDoc: (scope: "cwd" | "desk", path: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [docPathInput, setDocPathInput] = useState(doc.path);
  const [docScope, setDocScope] = useState<"cwd" | "desk">(doc.scope);
  const [docContent, setDocContent] = useState<string | null>(null);
  const [docContentType, setDocContentType] = useState<string>("text/plain");
  const [docLoading, setDocLoading] = useState(false);
  const [docError, setDocError] = useState<string | null>(null);
  const [copiedPath, setCopiedPath] = useState(false);

  useEffect(() => {
    setEditing(false);
    setDocPathInput(doc.path);
    setDocScope(doc.scope);
    let cancelled = false;
    setDocLoading(true);
    setDocError(null);
    api
      .fetchRawText(doc.rawUrl)
      .then((res) => {
        if (cancelled) return;
        setDocContent(res.text);
        setDocContentType(res.contentType);
      })
      .catch((err) => {
        if (cancelled) return;
        setDocError(err instanceof Error ? err.message : "加载文件失败");
      })
      .finally(() => {
        if (!cancelled) setDocLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [doc]);

  const handleOpenManualPath = (e: FormEvent) => {
    e.preventDefault();
    const cleaned = docPathInput.trim().replace(/^\/+/, "");
    if (!cleaned) return;
    setEditing(false);
    onSelectPreviewDoc(docScope, cleaned);
  };

  const isMarkdownDoc = /\.md$/i.test(doc.path) || docContentType.includes("text/markdown");

  return (
    <div className="mx-auto max-w-thread space-y-5">
      {editing ? (
        <form
          onKeyDown={(e) => {
            if (e.key === "Escape") setEditing(false);
          }}
          onSubmit={handleOpenManualPath}
          className="flex items-center gap-1.5"
        >
          <select
            value={docScope}
            onChange={(e) => setDocScope(e.target.value as "cwd" | "desk")}
            aria-label="文件根目录"
            className="h-8 rounded-md border border-input bg-card px-2 text-xs text-foreground"
          >
            <option value="cwd">工作目录</option>
            <option value="desk">工位目录</option>
          </select>
          <Input
            autoFocus
            value={docPathInput}
            onChange={(e) => setDocPathInput(e.target.value)}
            placeholder="输入相对路径，如 README.md 或 MEMORY.md"
            className="h-8 font-mono text-xs"
          />
          <Button type="submit" size="sm" variant="secondary">
            打开
          </Button>
          <Button type="button" size="icon" variant="ghost" onClick={() => setEditing(false)} aria-label="取消编辑路径">
            <X className="size-4" />
          </Button>
        </form>
      ) : (
        <div className="flex items-center justify-between gap-1 text-muted-foreground">
          <button
            className="min-w-0 truncate rounded-md py-1 text-left text-ui hover:text-foreground"
            title={`工位 ${doc.desk} · 点击编辑路径 ${doc.path}`}
            onClick={() => {
              setDocPathInput(doc.path);
              setDocScope(doc.scope);
              setEditing(true);
            }}
          >
            {doc.scope === "cwd" ? "工作目录" : "工位目录"}　/　{doc.path}
          </button>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              size="icon"
              aria-label="复制路径"
              title="复制路径"
              variant="ghost"
              onClick={() => {
                void navigator.clipboard.writeText(doc.path).then(() => {
                  setCopiedPath(true);
                  toast.success("已复制相对路径");
                  setTimeout(() => setCopiedPath(false), 1500);
                });
              }}
            >
              {copiedPath ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
            </Button>
            <Button size="icon" variant="ghost" asChild>
              <a
                href={doc.rawUrl}
                target="_blank"
                rel="noopener noreferrer"
                aria-label="在新标签打开原文件"
                title="在新标签打开原文件"
              >
                <ExternalLink className="size-4" />
              </a>
            </Button>
          </div>
        </div>
      )}

      {docLoading ? (
        <div className="flex items-center justify-center py-10 text-xs text-muted-foreground">
          <Loader2 className="mr-2 h-4 w-4 animate-spin" /> 正在读取文件…
        </div>
      ) : docError ? (
        <div className="rounded-lg border border-destructive/30 bg-destructive/8 p-3 text-xs text-destructive">
          {docError}
        </div>
      ) : docContent !== null ? (
        <div className="min-w-0">
          {isMarkdownDoc ? (
            <MarkdownView
              content={docContent}
              onOpenMarkdownPath={(nextPath) => onSelectPreviewDoc(doc.scope, nextPath)}
            />
          ) : (
            <pre className="overflow-x-auto font-mono text-xs leading-relaxed whitespace-pre-wrap">{docContent}</pre>
          )}
        </div>
      ) : null}

      {doc.path !== "MEMORY.md" && (
        <div className="flex justify-end">
          <Button size="sm" variant="ghost" asChild>
            <a href={buildRawFileUrl(desk, "desk", "MEMORY.md")} target="_blank" rel="noopener noreferrer">
              <ExternalLink className="h-3 w-3" /> 直开 MEMORY.md
            </a>
          </Button>
        </div>
      )}
    </div>
  );
}
