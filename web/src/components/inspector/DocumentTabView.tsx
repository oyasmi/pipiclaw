import { AlertCircle, Check, Copy, ExternalLink, Loader2, Pencil, X } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { toast } from "sonner";
import { MarkdownView } from "@/components/chat/MarkdownView";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SelectMenu } from "@/components/ui/select-menu";
import { api } from "@/lib/api-client";
import type { DocumentPreviewTarget } from "@/lib/types";

const SCOPE_OPTIONS = [
  { value: "cwd" as const, label: "工作目录" },
  { value: "desk" as const, label: "工位目录" },
];

function formatDocErrorZh(rawError: string, scope: "cwd" | "desk", path: string): string {
  const scopeLabel = scope === "cwd" ? "工作目录" : "工位目录";
  if (/file not found|not found|404/i.test(rawError)) {
    return `未在${scopeLabel}中找到「${path}」，请确认文件路径或切换目录重试。`;
  }
  return rawError;
}

export function DocumentTabView({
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
          <SelectMenu
            value={docScope}
            options={SCOPE_OPTIONS}
            onValueChange={setDocScope}
            ariaLabel="文件根目录"
            className="shrink-0"
          />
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
        <div className="space-y-3 rounded-lg border border-destructive/30 bg-destructive/8 p-4 text-xs text-destructive">
          <div className="flex items-start gap-2">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <p className="leading-relaxed">{formatDocErrorZh(docError, doc.scope, doc.path)}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2 pl-6">
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setDocPathInput(doc.path);
                setDocScope(doc.scope);
                setEditing(true);
              }}
            >
              <Pencil className="h-3 w-3" /> 修改路径重试
            </Button>
            {doc.scope === "cwd" && (
              <Button size="sm" variant="ghost" onClick={() => onSelectPreviewDoc("desk", doc.path)}>
                尝试在工位目录打开
              </Button>
            )}
          </div>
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
    </div>
  );
}
