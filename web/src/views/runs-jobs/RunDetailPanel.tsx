import {
  AlertTriangle,
  ArrowLeft,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Cpu,
  FileText,
  History,
  Link2,
  Loader2,
  MessageSquarePlus,
  RefreshCw,
  Send,
  Square,
  XCircle,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { InlineText } from "@/components/chat/InlineText";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { api } from "@/lib/api-client";
import {
  failureKindLabelZh,
  formatApiErrorZh,
  formatDurationZh,
  formatRunNoteZh,
  runStatusLabelZh,
} from "@/lib/labels";
import type { RunDetailResponse, RunSummary } from "@/lib/review-types";
import { cn, formatAbsoluteTimeLocal, formatBytes, formatTokensCompact, formatUsd } from "@/lib/utils";
import {
  RunArtifactsSection,
  RunEnvironmentSection,
  RunLiveProgressSection,
  TextPreviewSection,
} from "./RunDetailSections";

interface RunDetailPanelProps {
  desk: string;
  runId: string;
  summaryHint?: RunSummary;
  refreshToken: number;
  onBack?: () => void;
  onSelectRun: (runId: string) => void;
  onNavigateTask?: (taskId: string) => void;
  onInspectRunLog: (runId: string) => void;
  onOpenMarkdownPreview?: (scope: "cwd" | "desk", path: string) => void;
  onContinueInChat: (prompt: string) => void;
  onMutated: () => void;
}

function statusBadgeVariant(status: RunSummary["status"]): "info" | "success" | "destructive" | "outline" {
  if (status === "running") return "info";
  if (status === "completed") return "success";
  if (status === "failed" || status === "lost") return "destructive";
  return "outline";
}

export function RunDetailPanel({
  desk,
  runId,
  summaryHint,
  refreshToken,
  onBack,
  onSelectRun,
  onNavigateTask,
  onInspectRunLog,
  onOpenMarkdownPreview,
  onContinueInChat,
  onMutated,
}: RunDetailPanelProps) {
  const [detail, setDetail] = useState<RunDetailResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState("io");
  const [systemPromptOpen, setSystemPromptOpen] = useState(false);
  const [stderrOpen, setStderrOpen] = useState(false);
  const [summaryExpanded, setSummaryExpanded] = useState(false);
  const [steerOpen, setSteerOpen] = useState(false);
  const [steerText, setSteerText] = useState("");
  const [busyAction, setBusyAction] = useState(false);
  const [copiedId, setCopiedId] = useState(false);

  const abortRef = useRef<AbortController | null>(null);
  const prevRunIdRef = useRef(runId);

  const loadDetail = useCallback(
    async (silent = false) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      if (!silent) setLoading(true);
      setError(null);
      try {
        const res = await api.getRunDetail(desk, runId, controller.signal);
        if (controller.signal.aborted) return;
        setDetail(res);
      } catch (err) {
        if (controller.signal.aborted) return;
        setError(formatApiErrorZh(err, "加载委派详情失败"));
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    },
    [desk, runId],
  );

  useEffect(() => () => abortRef.current?.abort(), []);

  useEffect(() => {
    if (prevRunIdRef.current !== runId) {
      prevRunIdRef.current = runId;
      setDetail(null);
      setError(null);
      setActiveTab("io");
      setSystemPromptOpen(false);
      setSummaryExpanded(false);
      setSteerOpen(false);
      setSteerText("");
    }
  }, [runId]);

  useEffect(() => {
    void loadDetail();
  }, [loadDetail, refreshToken]);

  useEffect(() => {
    if (!detail) return;
    const isErr = detail.run.status === "failed" || detail.run.status === "lost";
    setStderrOpen(isErr && Boolean(detail.stderr?.text));
  }, [detail?.run.runId, detail?.run.status, Boolean(detail?.stderr?.text)]);

  const effectiveRun = detail?.run ?? summaryHint;
  const isRunning = effectiveRun?.status === "running";

  useEffect(() => {
    if (!isRunning) return;
    const timer = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void loadDetail(true);
    }, 10_000);
    return () => clearInterval(timer);
  }, [isRunning, loadDetail]);

  const handleSteer = async () => {
    const trimmed = steerText.trim();
    if (!trimmed) return;
    setBusyAction(true);
    try {
      await api.steerRun(desk, runId, trimmed);
      setSteerText("");
      setSteerOpen(false);
      toast.success(`已向运行中委派 ${runId} 发送插话引导`);
      onMutated();
      void loadDetail(true);
    } catch (err) {
      toast.error(formatApiErrorZh(err, "插话引导失败"));
    } finally {
      setBusyAction(false);
    }
  };

  const handleCancel = async () => {
    setBusyAction(true);
    try {
      await api.cancelRun(desk, runId);
      toast.success(`已取消委派 ${runId}`);
      onMutated();
      void loadDetail(true);
    } catch (err) {
      toast.error(formatApiErrorZh(err, "取消委派失败"));
    } finally {
      setBusyAction(false);
    }
  };

  const handlePreviewArtifact = (name: string) => {
    if (name === "output.md" || name === "stderr.log") {
      onInspectRunLog(runId);
      return;
    }
    if (onOpenMarkdownPreview) {
      onOpenMarkdownPreview("desk", `subagent-artifacts/${runId}/${name}`);
    }
  };

  const executionNote = effectiveRun?.executionSummary ? formatRunNoteZh(effectiveRun.executionSummary) : undefined;
  const artifactCount = detail?.artifacts.length ?? 0;

  return (
    <div data-testid={`run-detail-${runId}`} className="flex h-full min-h-0 flex-col bg-card">
      {/* Header */}
      <div className="shrink-0 border-b border-border px-4 py-3 space-y-2.5">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              {onBack && (
                <Button
                  size="icon"
                  variant="ghost"
                  className="h-7 w-7 -ml-1"
                  onClick={onBack}
                  aria-label="返回委派列表"
                >
                  <ArrowLeft className="h-4 w-4" />
                </Button>
              )}
              <Bot className="h-4 w-4 shrink-0 text-muted-foreground" />
              <span className="font-medium text-foreground">{effectiveRun?.agent ?? runId}</span>
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard.writeText(runId).then(() => {
                    setCopiedId(true);
                    toast.success(`已复制 ${runId}`);
                    setTimeout(() => setCopiedId(false), 1200);
                  });
                }}
                title="点击复制委派 ID"
                className="inline-flex items-center gap-1 rounded-md border border-border px-1.5 py-0.5 font-mono text-xs text-muted-foreground hover:bg-secondary hover:text-foreground cursor-pointer"
              >
                <span>{runId}</span>
                {copiedId ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3 opacity-60" />}
              </button>
              {effectiveRun && (
                <Badge variant="secondary">
                  {effectiveRun.runtime === "internal" ? "内部" : (effectiveRun.harness ?? "外部 CLI")}
                </Badge>
              )}
              {effectiveRun?.purpose === "verify" && <Badge variant="outline">验证器</Badge>}
              {effectiveRun?.stalled && (
                <Badge variant="destructive" className="gap-1">
                  <AlertTriangle className="h-3 w-3" /> 疑似卡顿
                </Badge>
              )}
              {isRunning && effectiveRun?.cpuActive && (
                <Badge variant="info" className="gap-1">
                  <Cpu className="h-3 w-3" /> CPU 活跃
                </Badge>
              )}
            </div>

            {effectiveRun?.label && (
              <p className="text-sm text-secondary-foreground break-words leading-snug">
                <InlineText text={effectiveRun.label} />
              </p>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {effectiveRun?.verificationVerdict === "pass" && (
              <Badge variant="success" className="gap-1">
                <CheckCircle2 className="h-3 w-3" /> 验证通过
              </Badge>
            )}
            {effectiveRun?.verificationVerdict === "fail" && (
              <Badge variant="destructive" className="gap-1">
                <XCircle className="h-3 w-3" /> 验证未通过
              </Badge>
            )}
            {effectiveRun && (
              <Badge variant={statusBadgeVariant(effectiveRun.status)}>{runStatusLabelZh(effectiveRun.status)}</Badge>
            )}
            <Button
              size="icon"
              variant="ghost"
              className="h-7 w-7"
              onClick={() => void loadDetail()}
              disabled={loading}
              aria-label="刷新委派详情"
              title="刷新委派详情"
            >
              <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
            </Button>
          </div>
        </div>

        {/* Metrics strip */}
        {effectiveRun && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums">
            <span className="inline-flex items-center gap-1">
              <Clock className="h-3 w-3" />
              耗时：{effectiveRun.durationEstimated ? "≈" : ""}
              {formatDurationZh(effectiveRun.durationMs)}
            </span>
            <span>开始：{formatAbsoluteTimeLocal(Math.floor(effectiveRun.startedAt / 1000))}</span>
            {effectiveRun.finishedAt && (
              <span>结束：{formatAbsoluteTimeLocal(Math.floor(effectiveRun.finishedAt / 1000))}</span>
            )}
            {effectiveRun.model && <span className="font-mono text-foreground/85">{effectiveRun.model}</span>}
            {detail?.usage ? (
              <span
                title={`输入 ${detail.usage.input} / 输出 ${detail.usage.output} / 缓存读 ${detail.usage.cacheRead}`}
              >
                Token：{formatTokensCompact(detail.usage.total)}（入 {formatTokensCompact(detail.usage.input)} · 出{" "}
                {formatTokensCompact(detail.usage.output)}
                {detail.usage.cacheRead > 0 ? ` · 缓存 ${formatTokensCompact(detail.usage.cacheRead)}` : ""}）
              </span>
            ) : effectiveRun.totalTokens ? (
              <span>Token：{formatTokensCompact(effectiveRun.totalTokens)}</span>
            ) : null}
            {effectiveRun.costKnown && effectiveRun.usd !== undefined && (
              <span>费用：{formatUsd(effectiveRun.usd)}</span>
            )}
            {effectiveRun.turns !== undefined && effectiveRun.turns > 0 && <span>{effectiveRun.turns} 回合</span>}
            {effectiveRun.toolCalls !== undefined && effectiveRun.toolCalls > 0 && (
              <span>{effectiveRun.toolCalls} 次工具调用</span>
            )}
          </div>
        )}

        {/* Action bar */}
        {effectiveRun && (
          <div className="flex flex-wrap items-center gap-1.5">
            {effectiveRun.taskId && (
              <Button
                size="sm"
                variant="outline"
                className="h-7 text-xs"
                onClick={() => onNavigateTask?.(effectiveRun.taskId!)}
                disabled={!onNavigateTask}
              >
                <Link2 className="h-3 w-3" /> 任务 {effectiveRun.taskId}
              </Button>
            )}
            {effectiveRun.resumedFrom && (
              <Button
                size="sm"
                variant="outline"
                className="h-7 text-xs"
                onClick={() => onSelectRun(effectiveRun.resumedFrom!)}
              >
                <History className="h-3 w-3" /> 续接自 {effectiveRun.resumedFrom}
              </Button>
            )}
            <Button size="sm" variant="secondary" className="h-7 text-xs" onClick={() => onInspectRunLog(runId)}>
              <FileText className="h-3 w-3" /> 右侧日志
            </Button>
            {effectiveRun.canSteer && (
              <Popover
                open={steerOpen}
                onOpenChange={(open) => {
                  setSteerOpen(open);
                  if (!open) setSteerText("");
                }}
              >
                <PopoverTrigger asChild>
                  <Button size="sm" variant="outline" className="h-7 text-xs" disabled={busyAction}>
                    <Send className="h-3 w-3" /> 插话引导
                  </Button>
                </PopoverTrigger>
                <PopoverContent align="start" className="w-80 space-y-2 p-3">
                  <div className="text-xs font-medium">向运行中内部委派插话（{runId}）</div>
                  <Input
                    value={steerText}
                    onChange={(e) => setSteerText(e.target.value)}
                    placeholder="输入补充约束或方向调整…"
                    className="h-8 text-xs"
                  />
                  <div className="flex justify-end">
                    <Button size="sm" disabled={busyAction || !steerText.trim()} onClick={() => void handleSteer()}>
                      发送引导
                    </Button>
                  </div>
                </PopoverContent>
              </Popover>
            )}
            {isRunning && (
              <Button
                size="sm"
                variant="ghost"
                className="h-7 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
                disabled={busyAction}
                onClick={() => void handleCancel()}
              >
                <Square className="h-3 w-3" /> 取消
              </Button>
            )}
            {!isRunning && (
              <Button
                size="sm"
                variant="ghost"
                className="h-7 text-xs"
                onClick={() =>
                  onContinueInChat(
                    `请基于委派 \`${runId}\`（${effectiveRun.agent}，状态 ${effectiveRun.status}）的结果继续跟进处理。`,
                  )
                }
              >
                <MessageSquarePlus className="h-3 w-3" /> 带入对话继续跟进
              </Button>
            )}
          </div>
        )}
      </div>

      {/* Body */}
      {loading && !detail ? (
        <div className="flex flex-1 items-center justify-center py-12 text-xs text-muted-foreground">
          <Loader2 className="mr-2 h-4 w-4 animate-spin" /> 正在加载委派详情…
        </div>
      ) : error && !detail ? (
        <div className="p-4">
          <div className="rounded-lg border border-destructive/30 bg-destructive/8 p-3 text-xs text-destructive space-y-2">
            <div>{error}</div>
            <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => void loadDetail()}>
              重试
            </Button>
          </div>
        </div>
      ) : detail ? (
        <Tabs value={activeTab} onValueChange={setActiveTab} className="flex min-h-0 flex-1 flex-col">
          <div className="shrink-0 border-b border-border px-4">
            <TabsList>
              <TabsTrigger value="io">输入与输出</TabsTrigger>
              <TabsTrigger value="artifacts" className="gap-1.5">
                <span>产物与变更</span>
                <span className="rounded-sm bg-secondary px-1.5 py-0.5 text-[11px] tabular-nums text-muted-foreground">
                  {artifactCount}
                </span>
              </TabsTrigger>
              <TabsTrigger value="env">运行环境</TabsTrigger>
            </TabsList>
          </div>

          <div className="flex-1 overflow-y-auto p-4 space-y-5">
            {(detail.run.failureReason || detail.run.failureKind) && (
              <div
                className={cn(
                  "rounded-lg border p-3 text-xs space-y-1",
                  detail.run.status === "cancelled"
                    ? "border-border bg-secondary/60"
                    : "border-destructive/35 bg-destructive/8",
                )}
              >
                <div
                  className={cn(
                    "flex flex-wrap items-center gap-1.5 font-medium",
                    detail.run.status === "cancelled" ? "text-foreground" : "text-destructive",
                  )}
                >
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                  <span>
                    {detail.run.status === "cancelled"
                      ? "委派已取消"
                      : detail.run.failureKind
                        ? failureKindLabelZh(detail.run.failureKind)
                        : "委派执行失败"}
                    {detail.run.failurePreExecution ? "（未进入执行）" : ""}
                  </span>
                </div>
                {detail.failureGuidance && <p className="text-foreground">{detail.failureGuidance}</p>}
                {detail.run.failureReason && (
                  <p className="whitespace-pre-wrap break-words text-muted-foreground">
                    {detail.run.failureReason === "Cancelled by request."
                      ? "已按请求取消。"
                      : formatRunNoteZh(detail.run.failureReason)}
                  </p>
                )}
              </div>
            )}

            {detail.invocationWarnings && detail.invocationWarnings.length > 0 && (
              <div className="rounded-lg border border-amber-500/35 bg-amber-500/8 p-3 text-xs space-y-1">
                <div className="font-medium text-amber-700 dark:text-amber-300">启动提醒</div>
                <ul className="list-disc pl-4 space-y-0.5 text-foreground/90">
                  {detail.invocationWarnings.map((warning, idx) => (
                    <li key={idx} className="break-words">
                      {warning}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <TabsContent value="io" className="mt-0 space-y-5">
              <TextPreviewSection
                testId="run-prompt-section"
                title="任务输入"
                fileLabel={
                  detail.prompt
                    ? detail.artifacts.some((a) => a.name === "prompt.txt")
                      ? "prompt.txt"
                      : "session.jsonl"
                    : undefined
                }
                preview={detail.prompt}
                defaultRenderMode="rendered"
                emptyText={
                  detail.run.label
                    ? `未找到完整输入文件（可能已被清理），摘要：${detail.run.label}`
                    : "暂无保存的任务输入内容。"
                }
              />

              {detail.systemPrompt && (
                <div className="rounded-lg border border-border/80 bg-secondary/25">
                  <button
                    type="button"
                    onClick={() => setSystemPromptOpen((v) => !v)}
                    className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium text-muted-foreground hover:text-foreground cursor-pointer"
                  >
                    <span className="inline-flex items-center gap-1.5">
                      {systemPromptOpen ? (
                        <ChevronDown className="h-3.5 w-3.5" />
                      ) : (
                        <ChevronRight className="h-3.5 w-3.5" />
                      )}
                      角色指令（system-prompt.txt）
                    </span>
                    <span className="font-mono text-[11px] tabular-nums">
                      {formatBytes(detail.systemPrompt.totalBytes)}
                    </span>
                  </button>
                  {systemPromptOpen && (
                    <div className="border-t border-border/70 p-3">
                      <TextPreviewSection
                        title="角色指令"
                        preview={detail.systemPrompt}
                        defaultRenderMode="raw"
                        emptyText="无内容"
                      />
                    </div>
                  )}
                </div>
              )}

              {executionNote && (
                <div className="rounded-lg bg-secondary/45 px-3 py-2 text-xs space-y-1">
                  <div className="font-medium text-muted-foreground">执行摘要</div>
                  <p
                    className={cn(
                      "whitespace-pre-wrap break-words text-foreground",
                      !summaryExpanded && executionNote.length > 220 && "line-clamp-3",
                    )}
                  >
                    {executionNote}
                  </p>
                  {executionNote.length > 220 && (
                    <button
                      type="button"
                      onClick={() => setSummaryExpanded((v) => !v)}
                      className="text-xs font-medium text-muted-foreground hover:text-foreground cursor-pointer"
                    >
                      {summaryExpanded ? "收起摘要" : "展开完整摘要"}
                    </button>
                  )}
                </div>
              )}

              {isRunning && !detail.output && <RunLiveProgressSection detail={detail} />}

              {(!isRunning || Boolean(detail.output)) && (
                <TextPreviewSection
                  testId="run-output-section"
                  title="输出结果"
                  fileLabel={detail.output ? "output.md" : undefined}
                  preview={detail.output}
                  defaultRenderMode="rendered"
                  emptyText={
                    isRunning
                      ? "委派仍在运行，尚未生成最终产出。"
                      : "该委派未生成文本产出（output.md）。如执行失败，可查看下方错误日志或产物文件。"
                  }
                />
              )}

              {!isRunning && detail.recentActivity && detail.recentActivity.length > 0 && (
                <div className="rounded-lg border border-border/70 bg-secondary/20 px-3 py-2.5 space-y-1.5">
                  <div className="text-xs font-medium text-muted-foreground">末尾活动步骤（来自 events.jsonl）</div>
                  <ol className="space-y-0.5 text-xs font-mono text-muted-foreground">
                    {detail.recentActivity.map((step, idx) => (
                      <li key={`${idx}-${step}`} className="flex items-start gap-2">
                        <span className="shrink-0 tabular-nums opacity-60">{idx + 1}.</span>
                        <span className="break-all">{step}</span>
                      </li>
                    ))}
                  </ol>
                </div>
              )}

              {detail.stderr && (
                <div className="rounded-lg border border-border/80 bg-secondary/25">
                  <button
                    type="button"
                    onClick={() => setStderrOpen((v) => !v)}
                    className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium text-muted-foreground hover:text-foreground cursor-pointer"
                  >
                    <span className="inline-flex items-center gap-1.5">
                      {stderrOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                      错误日志（stderr.log）
                    </span>
                    <span className="font-mono text-[11px] tabular-nums">{formatBytes(detail.stderr.totalBytes)}</span>
                  </button>
                  {stderrOpen && (
                    <div className="border-t border-border/70 p-3">
                      <TextPreviewSection
                        title="标准错误输出"
                        preview={detail.stderr}
                        allowRendered={false}
                        emptyText="无错误输出"
                      />
                    </div>
                  )}
                </div>
              )}
            </TabsContent>

            <TabsContent value="artifacts" className="mt-0">
              <RunArtifactsSection
                detail={detail}
                onPreviewArtifact={handlePreviewArtifact}
                canOpenDockPreview={Boolean(onOpenMarkdownPreview)}
              />
            </TabsContent>

            <TabsContent value="env" className="mt-0">
              <RunEnvironmentSection detail={detail} />
            </TabsContent>
          </div>
        </Tabs>
      ) : null}
    </div>
  );
}
