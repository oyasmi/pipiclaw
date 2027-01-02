import { Copy, FileText, GitBranch, Loader2, Paperclip, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { DiffPatchBody } from "@/components/diff/DiffPatchBody";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api-client";
import { formatApiErrorZh } from "@/lib/labels";
import type { DeskGitDiffResponse, DeskGitDiffScope } from "@/lib/review-types";
import { cn } from "@/lib/utils";

interface WorkspaceChangesTabProps {
  desk: string;
  refreshTrigger?: number;
  onSelectPreviewDoc: (scope: "cwd" | "desk", path: string) => void;
  onAttachFile?: (path: string) => void;
  onDirtyCountChange?: (count: number) => void;
}

const SCOPE_OPTIONS: Array<{ value: DeskGitDiffScope; label: string }> = [
  { value: "all", label: "全部" },
  { value: "staged", label: "已暂存" },
  { value: "unstaged", label: "未暂存" },
];

export function WorkspaceChangesTab({
  desk,
  refreshTrigger = 0,
  onSelectPreviewDoc,
  onAttachFile,
  onDirtyCountChange,
}: WorkspaceChangesTabProps) {
  const [scope, setScope] = useState<DeskGitDiffScope>("all");
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<"unified" | "split">("unified");
  const [wrapLines, setWrapLines] = useState(false);
  const [loading, setLoading] = useState(false);
  const [patchLoading, setPatchLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [diff, setDiff] = useState<DeskGitDiffResponse | null>(null);

  const loadList = useCallback(
    async (targetScope: DeskGitDiffScope, preferFile?: string | null) => {
      setLoading(true);
      setError(null);
      try {
        const res = await api.getDeskGitDiff(desk, {
          scope: targetScope,
          file: preferFile ?? undefined,
        });
        setDiff(res);
        if (targetScope === "all") {
          onDirtyCountChange?.(res.totalFiles);
        }
        if (preferFile && !res.files.some((f) => f.path === preferFile)) {
          setSelectedFile(null);
        }
      } catch (err) {
        setError(formatApiErrorZh(err, "获取 Git 变更失败"));
      } finally {
        setLoading(false);
      }
    },
    [desk, onDirtyCountChange],
  );

  useEffect(() => {
    setSelectedFile(null);
    void loadList(scope, null);
  }, [desk, scope, loadList]);

  useEffect(() => {
    if (refreshTrigger > 0) {
      void loadList(scope, selectedFile);
    }
  }, [refreshTrigger]);

  const handleSelectFile = async (filePath: string) => {
    setSelectedFile(filePath);
    setPatchLoading(true);
    try {
      const res = await api.getDeskGitDiff(desk, { scope, file: filePath });
      setDiff(res);
    } catch (err) {
      toast.error(formatApiErrorZh(err, "加载文件差异失败"));
    } finally {
      setPatchLoading(false);
    }
  };

  if (loading && !diff) {
    return (
      <div className="flex items-center justify-center gap-2 py-10 text-xs text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" /> 正在检查工作区变更…
      </div>
    );
  }

  if (error) {
    return (
      <div className="space-y-2 rounded-lg border border-destructive/30 bg-destructive/8 p-3 text-xs text-destructive">
        <p>{error}</p>
        <Button size="sm" variant="outline" onClick={() => void loadList(scope, selectedFile)}>
          重试
        </Button>
      </div>
    );
  }

  if (diff && !diff.isGitRepo) {
    return (
      <div className="rounded-lg border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
        <p>当前工位工作目录不是 Git 仓库，暂无变更对比。</p>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <div className="inline-flex rounded-md border border-border bg-secondary/50 p-0.5 text-xs">
            {SCOPE_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                onClick={() => setScope(opt.value)}
                className={cn(
                  "rounded px-2 py-0.5 transition-colors cursor-pointer",
                  scope === opt.value ? "bg-card text-foreground font-medium shadow-xs" : "text-muted-foreground",
                )}
              >
                {opt.label}
              </button>
            ))}
          </div>
          {diff?.branch && (
            <Badge variant="outline" className="gap-1 font-mono text-[11px]">
              <GitBranch className="h-3 w-3" /> {diff.branch}
            </Badge>
          )}
        </div>
        <Button
          size="icon"
          variant="ghost"
          aria-label="刷新变更列表"
          disabled={loading}
          onClick={() => void loadList(scope, selectedFile)}
        >
          <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
        </Button>
      </div>

      {diff && diff.files.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
          暂无未提交变更。
        </div>
      ) : (
        <div className="space-y-2.5">
          <div className="max-h-56 divide-y divide-border/60 overflow-y-auto rounded-lg border border-border bg-card">
            {diff?.files.map((file) => {
              const active = selectedFile === file.path;
              return (
                <div
                  key={file.path}
                  className={cn(
                    "group flex items-center gap-1.5 px-2 py-1.5 text-xs",
                    active ? "bg-secondary/90" : "hover:bg-secondary/50",
                  )}
                >
                  <button
                    type="button"
                    onClick={() => void handleSelectFile(file.path)}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left cursor-pointer"
                  >
                    <span
                      className={cn(
                        "w-4 shrink-0 font-mono text-[11px] font-medium",
                        file.status === "D"
                          ? "text-destructive"
                          : file.status === "A" || file.status === "?"
                            ? "text-emerald-600 dark:text-emerald-400"
                            : "text-amber-600 dark:text-amber-400",
                      )}
                    >
                      {file.status}
                    </span>
                    <span className="truncate font-mono text-foreground">{file.path}</span>
                    {file.status !== "?" && (
                      <span className="ml-auto shrink-0 font-mono text-[11px] tabular-nums">
                        <span className="text-emerald-600 dark:text-emerald-400">+{file.additions}</span>
                        <span className="mx-0.5 text-muted-foreground">/</span>
                        <span className="text-rose-600 dark:text-rose-400">-{file.deletions}</span>
                      </span>
                    )}
                  </button>
                  {file.status !== "D" && onAttachFile && (
                    <button
                      type="button"
                      title="引用此文件到输入框"
                      aria-label={`引用 ${file.path}`}
                      onClick={() => onAttachFile(file.path)}
                      className="hidden rounded p-1 text-muted-foreground hover:bg-background hover:text-foreground group-hover:inline-flex group-focus-within:inline-flex cursor-pointer"
                    >
                      <Paperclip className="h-3.5 w-3.5" />
                    </button>
                  )}
                  {file.status !== "D" && (
                    <button
                      type="button"
                      title="打开文件预览"
                      aria-label={`预览 ${file.path}`}
                      onClick={() => onSelectPreviewDoc("cwd", file.path)}
                      className="rounded p-1 text-muted-foreground hover:bg-background hover:text-foreground cursor-pointer"
                    >
                      <FileText className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
          {diff?.filesTruncated && (
            <p className="text-[11px] text-muted-foreground">变更文件超过 500 个，仅显示前 500 个。</p>
          )}

          {selectedFile && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="truncate font-mono font-medium text-foreground">{selectedFile}</span>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setViewMode((v) => (v === "unified" ? "split" : "unified"))}
                    className="rounded border border-border px-2 py-0.5 text-[11px] text-muted-foreground hover:text-foreground cursor-pointer"
                  >
                    {viewMode === "unified" ? "分栏" : "单栏"}
                  </button>
                  <button
                    type="button"
                    onClick={() => setWrapLines((v) => !v)}
                    className={cn(
                      "rounded border border-border px-2 py-0.5 text-[11px] hover:text-foreground cursor-pointer",
                      wrapLines ? "bg-secondary text-foreground font-medium" : "text-muted-foreground",
                    )}
                  >
                    换行
                  </button>
                  {diff?.commands.status && (
                    <button
                      type="button"
                      title="复制只读 git status 命令"
                      onClick={() => {
                        void navigator.clipboard
                          .writeText(diff.commands.status!)
                          .then(() => toast.success("已复制只读 status 命令"))
                          .catch(() => toast.error("复制失败"));
                      }}
                      className="inline-flex items-center gap-1 rounded border border-border px-2 py-0.5 text-[11px] text-muted-foreground hover:text-foreground cursor-pointer"
                    >
                      <Copy className="h-3 w-3" /> 复制状态
                    </button>
                  )}
                  {diff?.commands.diff && (
                    <button
                      type="button"
                      title="复制只读 git diff 命令"
                      onClick={() => {
                        void navigator.clipboard
                          .writeText(diff.commands.diff)
                          .then(() => toast.success("已复制只读 diff 命令"))
                          .catch(() => toast.error("复制失败"));
                      }}
                      className="inline-flex items-center gap-1 rounded border border-border px-2 py-0.5 text-[11px] text-muted-foreground hover:text-foreground cursor-pointer"
                    >
                      <Copy className="h-3 w-3" /> 复制补丁
                    </button>
                  )}
                </div>
              </div>
              {patchLoading ? (
                <div className="flex items-center gap-1.5 py-4 text-xs text-muted-foreground">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" /> 正在加载差异…
                </div>
              ) : diff?.patch ? (
                <div className="overflow-x-auto">
                  <DiffPatchBody
                    patch={diff.patch}
                    viewMode={viewMode}
                    wrapLines={wrapLines}
                    hostDiffCmd={diff.commands.diff}
                  />
                </div>
              ) : null}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
