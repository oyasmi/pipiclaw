import { ChevronDown, ChevronRight, FileText, Folder, FolderOpen, Loader2, Paperclip, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api-client";
import { formatApiErrorZh } from "@/lib/labels";
import type { DeskDirEntry } from "@/lib/review-types";
import { cn, formatBytes } from "@/lib/utils";

interface WorkspaceFilesTabProps {
  desk: string;
  onSelectPreviewDoc: (scope: "cwd" | "desk", path: string) => void;
  onAttachFile?: (path: string) => void;
}

interface DirNodeState {
  entries: DeskDirEntry[];
  truncated: boolean;
  loading: boolean;
  error?: string;
}

export function WorkspaceFilesTab({ desk, onSelectPreviewDoc, onAttachFile }: WorkspaceFilesTabProps) {
  const [scope, setScope] = useState<"cwd" | "desk">("cwd");
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [nodes, setNodes] = useState<Record<string, DirNodeState>>({});

  const loadDir = useCallback(
    async (targetPath: string, targetScope: "cwd" | "desk") => {
      const key = `${targetScope}:${targetPath}`;
      setNodes((prev) => ({
        ...prev,
        [key]: { entries: prev[key]?.entries ?? [], truncated: prev[key]?.truncated ?? false, loading: true },
      }));
      try {
        const res = await api.getDeskTree(desk, { scope: targetScope, dir: targetPath || undefined });
        setNodes((prev) => ({
          ...prev,
          [key]: { entries: res.entries, truncated: res.truncated, loading: false },
        }));
      } catch (err) {
        setNodes((prev) => ({
          ...prev,
          [key]: {
            entries: [],
            truncated: false,
            loading: false,
            error: formatApiErrorZh(err, "无法读取目录"),
          },
        }));
      }
    },
    [desk],
  );

  useEffect(() => {
    setExpanded(new Set());
    setNodes({});
    void loadDir("", scope);
  }, [desk, scope, loadDir]);

  const toggleDir = (path: string) => {
    const key = `${scope}:${path}`;
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(path)) {
        next.delete(path);
      } else {
        next.add(path);
        if (!nodes[key]) {
          void loadDir(path, scope);
        }
      }
      return next;
    });
  };

  const renderDir = (dirPath: string, depth: number) => {
    const key = `${scope}:${dirPath}`;
    const node = nodes[key];
    if (!node) return null;
    if (node.loading && node.entries.length === 0) {
      return (
        <div
          className="flex items-center gap-1.5 py-2 text-xs text-muted-foreground"
          style={{ paddingLeft: `${depth * 14 + 8}px` }}
        >
          <Loader2 className="h-3.5 w-3.5 animate-spin" /> 正在读取…
        </div>
      );
    }
    if (node.error) {
      return (
        <div className="py-1.5 text-xs text-destructive" style={{ paddingLeft: `${depth * 14 + 8}px` }}>
          {node.error}
        </div>
      );
    }
    if (node.entries.length === 0) {
      return (
        <div className="py-1.5 text-xs text-muted-foreground" style={{ paddingLeft: `${depth * 14 + 8}px` }}>
          {depth === 0 ? "暂无可浏览的文件。" : "空目录"}
        </div>
      );
    }
    return (
      <div>
        {node.entries.map((entry) => {
          const isOpen = entry.type === "dir" && expanded.has(entry.path);
          return (
            <div key={entry.path}>
              <div
                className="group flex min-h-7 items-center gap-1 rounded px-1.5 py-0.5 text-xs hover:bg-secondary/70"
                style={{ paddingLeft: `${depth * 14 + 6}px` }}
              >
                <button
                  type="button"
                  onClick={() => {
                    if (entry.type === "dir") toggleDir(entry.path);
                    else onSelectPreviewDoc(scope, entry.path);
                  }}
                  className="flex min-w-0 flex-1 items-center gap-1.5 text-left cursor-pointer"
                >
                  {entry.type === "dir" ? (
                    <>
                      {isOpen ? (
                        <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />
                      ) : (
                        <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground" />
                      )}
                      {isOpen ? (
                        <FolderOpen className="h-3.5 w-3.5 shrink-0 text-amber-600/85 dark:text-amber-400/85" />
                      ) : (
                        <Folder className="h-3.5 w-3.5 shrink-0 text-amber-600/85 dark:text-amber-400/85" />
                      )}
                    </>
                  ) : (
                    <>
                      <span className="w-3 shrink-0" />
                      <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    </>
                  )}
                  <span className="truncate font-mono text-foreground/90">{entry.name}</span>
                </button>
                {entry.type === "file" && entry.sizeBytes !== undefined && (
                  <span className="hidden shrink-0 text-[10px] tabular-nums text-muted-foreground group-hover:hidden group-focus-within:hidden @[320px]:inline">
                    {formatBytes(entry.sizeBytes)}
                  </span>
                )}
                {entry.type === "file" && scope === "cwd" && onAttachFile && (
                  <button
                    type="button"
                    title="引用此文件到输入框"
                    aria-label={`引用 ${entry.path}`}
                    onClick={() => onAttachFile(entry.path)}
                    className="hidden h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-background hover:text-foreground group-hover:inline-flex group-focus-within:inline-flex cursor-pointer"
                  >
                    <Paperclip className="h-3 w-3" />
                  </button>
                )}
              </div>
              {isOpen && renderDir(entry.path, depth + 1)}
            </div>
          );
        })}
        {node.truncated && (
          <div className="py-1 text-[11px] text-muted-foreground" style={{ paddingLeft: `${depth * 14 + 24}px` }}>
            目录项过多，仅显示前 500 项。
          </div>
        )}
      </div>
    );
  };

  const rootLoading = Boolean(nodes[`${scope}:`]?.loading);

  return (
    <div className="space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="inline-flex rounded-md border border-border bg-secondary/50 p-0.5 text-xs">
          <button
            type="button"
            onClick={() => setScope("cwd")}
            className={cn(
              "rounded px-2 py-0.5 transition-colors cursor-pointer",
              scope === "cwd" ? "bg-card text-foreground font-medium shadow-xs" : "text-muted-foreground",
            )}
          >
            工作目录
          </button>
          <button
            type="button"
            onClick={() => setScope("desk")}
            className={cn(
              "rounded px-2 py-0.5 transition-colors cursor-pointer",
              scope === "desk" ? "bg-card text-foreground font-medium shadow-xs" : "text-muted-foreground",
            )}
          >
            工位文件
          </button>
        </div>
        <Button
          size="icon"
          variant="ghost"
          aria-label="刷新文件列表"
          disabled={rootLoading}
          onClick={() => {
            setNodes({});
            void loadDir("", scope);
          }}
        >
          <RefreshCw className={cn("h-3.5 w-3.5", rootLoading && "animate-spin")} />
        </Button>
      </div>
      <div className="rounded-lg border border-border bg-card p-1.5">{renderDir("", 0)}</div>
    </div>
  );
}
