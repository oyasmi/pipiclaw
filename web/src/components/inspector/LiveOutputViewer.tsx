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
import { MarkdownView } from "@/components/chat/MarkdownView";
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
  runsTick?: number;
  onContinueInChat?: (prompt: string) => void;
}

export function LiveOutputViewer({
  desk,
  targetKind,
  targetId,
  initialStream = "output",
  runsTick = 0,
  onContinueInChat,
}: LiveOutputViewerProps) {
  const [stream, setStream] = useState<"output" | "stderr">(initialStream);
  const [renderMode, setRenderMode] = useState<"rendered" | "raw">(
    targetKind === "run" && initialStream === "output" ? "rendered" : "raw",
  );
  const [slice, setSlice] = useState<OutputSliceResponse | null>(null);
  const [isRunning, setIsRunning] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [followTail, setFollowTail] = useState(true);
  const [copied, setCopied] = useState(false);
  const preRef = useRef<HTMLPreElement>(null);
  const renderedRef = useRef<HTMLDivElement>(null);
  const sliceRef = useRef<OutputSliceResponse | null>(null);
  sliceRef.current = slice;

  const tailAbortRef = useRef<AbortController | null>(null);

  const loadTail = useCallback(
    async (silent = false) => {
      tailAbortRef.current?.abort();
      const controller = new AbortController();
      tailAbortRef.current = controller;
      if (!silent) {
        setLoading(true);
        setError(null);
      }
      try {
        const prev = sliceRef.current;
        const canIncremental =
          silent && prev && !prev.truncated && !prev.fromTail && prev.nextOffset > 0 && prev.totalBytes < 65_536;
        if (canIncremental) {
          const delta =
            targetKind === "run"
              ? await api.readRunOutput(
                  desk,
                  targetId,
                  { stream, offset: prev.nextOffset, maxBytes: 65_536 },
                  controller.signal,
                )
              : await api.readJobOutput(
                  desk,
                  targetId,
                  { offset: prev.nextOffset, maxBytes: 65_536 },
                  controller.signal,
                );
          if (controller.signal.aborted) return;
          if (delta.text.length > 0 || delta.totalBytes !== prev.totalBytes) {
            if (delta.totalBytes < prev.nextOffset || delta.truncated) {
              setSlice(delta);
            } else {
              setSlice({
                ...delta,
                text: prev.text + delta.text,
                offset: prev.offset,
              });
            }
          }
          return;
        }
        const res =
          targetKind === "run"
            ? await api.readRunOutput(desk, targetId, { stream, maxBytes: 65_536 }, controller.signal)
            : await api.readJobOutput(desk, targetId, { maxBytes: 65_536 }, controller.signal);
        if (controller.signal.aborted) return;
        setSlice(res);
      } catch (err) {
        if (controller.signal.aborted) return;
        if (!silent) setError(err instanceof Error ? err.message : "读取运行日志失败");
      } finally {
        if (!controller.signal.aborted && !silent) setLoading(false);
      }
    },
    [desk, targetKind, targetId, stream],
  );

  useEffect(() => () => tailAbortRef.current?.abort(), []);

  useEffect(() => {
    setSlice(null);
    void loadTail(false);
  }, [loadTail]);

  // Check whether the target run/job is still live whenever target or SSE runsTick changes.
  useEffect(() => {
    const controller = new AbortController();
    const probe = async () => {
      try {
        if (targetKind === "run") {
          const detail = await api.getRunDetail(desk, targetId, controller.signal);
          if (!controller.signal.aborted) setIsRunning(detail.run.status === "running");
        } else {
          const res = await api.listJobs(desk, {}, controller.signal);
          if (!controller.signal.aborted) {
            const job = res.jobs.find((j) => j.id === targetId);
            setIsRunning(job?.status === "running");
          }
        }
      } catch {
        if (!controller.signal.aborted) setIsRunning(false);
      }
    };
    void probe();
    if (runsTick > 0) void loadTail(true);
    return () => controller.abort();
  }, [desk, targetKind, targetId, runsTick, loadTail]);

  // Stream fresh output every 1.5s while the run/job is actively running.
  useEffect(() => {
    if (!isRunning) return;
    const timer = window.setInterval(() => {
      void loadTail(true);
    }, 1_500);
    return () => window.clearInterval(timer);
  }, [isRunning, loadTail]);

  useEffect(() => {
    if (!followTail) return;
    if (preRef.current) {
      preRef.current.scrollTop = preRef.current.scrollHeight;
    }
    if (renderedRef.current) {
      renderedRef.current.scrollTop = renderedRef.current.scrollHeight;
    }
  }, [slice?.text, followTail, renderMode]);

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
          <Badge variant="outline" className="font-mono text-xs">
            {targetKind === "run" ? "委派" : "后台作业"} · {targetId}
          </Badge>
          {isRunning && (
            <Badge variant="info" className="gap-1 text-xs">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-info" /> 实时追尾
            </Badge>
          )}
          {targetKind === "run" && (
            <div className="inline-flex rounded-md border border-border bg-secondary/50 p-0.5 text-xs">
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
            aria-label={followTail ? "关闭自动滚底" : "开启自动滚底"}
            title="自动滚底"
          >
            <ArrowDownToLine className="h-3.5 w-3.5" />
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void loadTail(false)}
            disabled={loading}
            aria-label="刷新日志"
            title="刷新日志"
          >
            <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
          </Button>
          <Button
            size="sm"
            variant="ghost"
            aria-label="复制日志"
            title="复制日志"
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

      {/* Search + render toggle + byte range info */}
      <div className="flex items-center gap-2">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="在当前日志窗口中搜索关键词…"
            className="h-8 pl-8 text-xs sm:h-7.5"
          />
        </div>
        {targetKind === "run" && stream === "output" && (
          <div className="inline-flex shrink-0 rounded-md border border-border bg-secondary/50 p-0.5 text-xs">
            <button
              type="button"
              onClick={() => setRenderMode("rendered")}
              className={cn(
                "rounded-sm px-2 py-0.5 cursor-pointer",
                renderMode === "rendered" ? "bg-card text-foreground font-medium" : "text-muted-foreground",
              )}
            >
              渲染
            </button>
            <button
              type="button"
              onClick={() => setRenderMode("raw")}
              className={cn(
                "rounded-sm px-2 py-0.5 cursor-pointer",
                renderMode === "raw" ? "bg-card text-foreground font-medium" : "text-muted-foreground",
              )}
            >
              原文
            </button>
          </div>
        )}
        {search.trim() && (
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{matchCount} 行命中</span>
        )}
        {slice && (
          <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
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
      ) : targetKind === "run" && stream === "output" && renderMode === "rendered" && !search.trim() ? (
        <div ref={renderedRef} className="min-h-[220px] flex-1 overflow-auto rounded-lg bg-secondary/40 p-4">
          <MarkdownView content={slice.text} className="pipi-md-compact" />
        </div>
      ) : (
        <pre
          ref={preRef}
          className="min-h-[220px] flex-1 overflow-auto rounded-lg bg-secondary/60 p-3 font-mono text-ui leading-relaxed whitespace-pre-wrap break-words"
        >
          {highlightedLines.map((entry) => (
            <div key={entry.idx} className={cn(entry.match && "rounded bg-amber-400/25 px-0.5 text-foreground")}>
              {entry.line || " "}
            </div>
          ))}
        </pre>
      )}

      {/* Action footer */}
      {onContinueInChat && (
        <div className="flex items-center justify-between gap-2 border-t border-border pt-2">
          <span className="text-xs text-muted-foreground">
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
