import { ExternalLink, FileText, FolderOpen, Loader2, Sparkles } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { api } from "@/lib/api-client";
import { formatApiErrorZh } from "@/lib/labels";
import type { EvolutionTopicItem } from "@/lib/review-types";
import { formatBytes, formatLocalDateTime } from "@/lib/utils";

interface EvolutionsTabProps {
  desk: string;
  refreshToken: number;
  onOpenMarkdownPreview: (scope: "cwd" | "desk", path: string) => void;
}

export function EvolutionsTab({ desk, refreshToken, onOpenMarkdownPreview }: EvolutionsTabProps) {
  const [topics, setTopics] = useState<EvolutionTopicItem[]>([]);
  const [loading, setLoading] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const loadEvolutions = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    try {
      const res = await api.listEvolutions(desk, controller.signal);
      if (controller.signal.aborted) return;
      setTopics(res.topics);
    } catch (err) {
      if (controller.signal.aborted) return;
      toast.error(formatApiErrorZh(err, "加载持续演进资产失败"));
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [desk]);

  useEffect(() => () => abortRef.current?.abort(), []);

  useEffect(() => {
    void loadEvolutions();
  }, [loadEvolutions, refreshToken]);

  if (loading && topics.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center py-12 text-xs text-muted-foreground">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" /> 加载持续演进主题…
      </div>
    );
  }

  if (topics.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 py-12 text-center">
        <Sparkles className="h-8 w-8 text-muted-foreground/45" />
        <p className="text-sm font-medium text-foreground">当前工位暂无持续演进活资产</p>
        <p className="max-w-md text-xs text-muted-foreground">
          使用持续演进（evolve）模式跟踪的长期专题会在工位 <code className="font-mono">evolutions/</code> 下沉淀活文档。
        </p>
      </div>
    );
  }

  return (
    <div className="flex-1 overflow-y-auto p-5">
      <div className="mx-auto max-w-4xl space-y-3">
        {topics.map((item) => (
          <div key={item.topic} className="rounded-xl border border-border bg-card p-4 space-y-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-2">
                  <FolderOpen className="h-4 w-4 shrink-0 text-info" />
                  <h3 className="truncate font-mono text-sm font-medium text-foreground">{item.topic}</h3>
                  <Badge variant="secondary">{item.files.length} 个文件</Badge>
                </div>
                {item.summary && (
                  <p className="line-clamp-3 text-xs leading-relaxed text-muted-foreground">{item.summary}</p>
                )}
              </div>
              <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
                更新于 {formatLocalDateTime(new Date(item.updatedAtMs).toISOString())}
              </span>
            </div>

            {item.files.length > 0 && (
              <div className="divide-y divide-border/60 rounded-lg border border-border/70 bg-secondary/25">
                {item.files.map((file) => (
                  <div
                    key={file.path}
                    className="flex items-center justify-between gap-2 px-3 py-2 text-xs hover:bg-secondary/50"
                  >
                    <button
                      type="button"
                      onClick={() => onOpenMarkdownPreview("desk", file.path)}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left cursor-pointer"
                      title="在右侧检视面板预览"
                    >
                      <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                      <span className="truncate font-mono text-foreground">{file.name}</span>
                      <span className="ml-auto shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                        {formatBytes(file.sizeBytes)}
                      </span>
                    </button>
                    <a
                      href={file.rawUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      title="在新标签打开原文件"
                      className="rounded p-1 text-muted-foreground hover:bg-background hover:text-foreground"
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                    </a>
                  </div>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
