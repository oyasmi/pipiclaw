import {
  ArrowDownToLine,
  Check,
  Copy,
  ExternalLink,
  Loader2,
  MessageSquarePlus,
  RefreshCw,
  Search,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api-client";
import type { OutputSliceResponse } from "@/lib/review-types";
import { cn, formatBytes } from "@/lib/utils";

interface LiveOutputViewerProps {
  desk: string;
  targetKind: "run" | "job";
  targetId: string;
  initialStream?: "output" | "stderr";
  onContinueInChat?: (prompt: string) => void;
}

export function LiveOutputViewer({
  desk,
  targetKind,
  targetId,
  initialStream = "output",
  onContinueInChat,
}: LiveOutputViewerProps) {
  const [stream, setStream] = useState<"output" | "stderr">(initialStream);
  const [slice, setSlice] = useState<OutputSliceResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [followTail, setFollowTail] = useState(true);
  const [copied, setCopied] = useState(false);
  const preRef = useRef<HTMLPreElement>(null);

  const loadTail = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res =
        targetKind === "run"
          ? await api.readRunOutput(desk, targetId, { stream, maxBytes: 65_536 })
          : await api.readJobOutput(desk, targetId, { maxBytes: 65_536 });
      setSlice(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : "读取运行日志失败");
    } finally {
      setLoading(false);
    }
  }, [desk, targetKind, targetId, stream]);

  useEffect(() => {
    void loadTail();
  }, [loadTail]);

  useEffect(() => {
    if (followTail && preRef.current) {
      preRef.current.scrollTop = preRef.current.scrollHeight;
    }
  }, [slice?.text, followTail]);

  const highlightedLines = useMemo(() => {
    const text = slice?.text ?? "";
    if (!text) return [];
    const lines = text.split("\n");
    const needle = search.trim().toLowerCase();
    return lines.map((line, idx) => ({
      idx,
      line,
      match: Boolean(needle && line.toLowerCase().includes(needle)),
    }));
  }, [slice?.text, search]);

  const matchCount = useMemo(
    () => (search.trim() ? highlightedLines.filter((l) => l.match).length : 0),
    [highlightedLines, search],
  );

  return (
    <div className="flex h-full flex-col gap-2.5">
      {/* Header controls */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <Badge variant="outline" className="font-mono text-[11px]">
            {targetKind === "run" ? "委派" : "后台作业"} · {targetId}
          </Badge>
          {targetKind === "run" && (
            <div className="inline-flex rounded-md border border-border bg-secondary/50 p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => setStream("output")}
                className={cn(
                  "rounded-sm px-2 py-0.5 cursor-pointer",
                  stream === "output" ? "bg-card text-foreground font-medium" : "text-muted-foreground",
                )}
              >
                output.md
              </button>
              <button
                type="button"
                onClick={() => setStream("stderr")}
                className={cn(
                  "rounded-sm px-2 py-0.5 cursor-pointer",
                  stream === "stderr" ? "bg-card text-foreground font-medium" : "text-muted-foreground",
                )}
              >
                stderr.log
              </button>
            </div>
          )}
        </div>

        <div className="flex items-center gap-1">
          <Button
            size="sm"
            variant={followTail ? "secondary" : "ghost"}
            onClick={() => setFollowTail((v) => !v)}
            title="自动滚底"
          >
            <ArrowDownToLine className="h-3.5 w-3.5" />
          </Button>
          <Button size="sm" variant="ghost" onClick={() => void loadTail()} disabled={loading} title="刷新日志">
            <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={!slice?.text}
            onClick={() => {
              if (!slice?.text) return;
              void navigator.clipboard.writeText(slice.text).then(() => {
                setCopied(true);
                toast.success("已复制当前日志内容");
                setTimeout(() => setCopied(false), 1500);
              });
            }}
          >
            {copied ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
          </Button>
          {slice?.rawUrl && (
            <Button size="sm" variant="outline" asChild>
              <a href={slice.rawUrl} target="_blank" rel="noopener noreferrer">
                <ExternalLink className="h-3.5 w-3.5" /> 原文件
              </a>
            </Button>
          )}
        </div>
      </div>

      {/* Search + byte range info */}
      <div className="flex items-center gap-2">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="在当前日志窗口中搜索关键词…"
            className="h-7.5 pl-8 text-xs"
          />
        </div>
        {search.trim() && (
          <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">{matchCount} 行命中</span>
        )}
        {slice && (
          <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground tabular-nums">
            {formatBytes(slice.totalBytes)}
            {slice.truncated ? "（显示尾部 64 KB）" : ""}
          </span>
        )}
      </div>

      {/* Output pane */}
      {loading && !slice ? (
        <div className="flex flex-1 items-center justify-center py-10 text-xs text-muted-foreground">
          <Loader2 className="mr-2 h-4 w-4 animate-spin" /> 正在读取只读日志…
        </div>
      ) : error ? (
        <div className="rounded-lg border border-destructive/30 bg-destructive/8 p-3 text-xs text-destructive">
          {error}
        </div>
      ) : !slice || slice.text.length === 0 ? (
        <div className="flex flex-1 items-center justify-center rounded-lg border border-dashed border-border py-10 text-xs text-muted-foreground">
          暂无日志输出。
        </div>
      ) : (
        <pre
          ref={preRef}
          className="min-h-[220px] flex-1 overflow-auto rounded-lg border border-border bg-background p-3 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap break-words"
        >
          {highlightedLines.map((entry) => (
            <div
              key={entry.idx}
              className={cn(entry.match && "rounded bg-amber-400/25 px-0.5 text-foreground")}
            >
              {entry.line || " "}
            </div>
          ))}
        </pre>
      )}

      {/* Action footer */}
      {onContinueInChat && (
        <div className="flex items-center justify-between gap-2 border-t border-border pt-2">
          <span className="text-[11px] text-muted-foreground">
            {targetKind === "job" ? "只读查看不会影响后台作业状态与唤醒游标" : "已终结委派可在主对话中安全跟进"}
          </span>
          <Button
            size="sm"
            variant="secondary"
            onClick={() =>
              onContinueInChat(
                targetKind === "run"
                  ? `请继续跟进委派 \`${targetId}\` 的执行结果，检查是否还有遗留问题并给出下一步处理方案。`
                  : `请查看后台作业 \`${targetId}\` 的输出并继续处理后续步骤。`,
              )
            }
          >
            <MessageSquarePlus className="h-3.5 w-3.5" /> 带入对话继续跟进
          </Button>
        </div>
      )}
    </div>
  );
}
