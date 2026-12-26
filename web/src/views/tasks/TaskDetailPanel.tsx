import {
  CheckCircle2,
  Clock,
  ExternalLink,
  FileDiff,
  GitBranch,
  Link2,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  Send,
  ShieldAlert,
  Sparkles,
  Square,
  Circle,
  CircleAlert,
  CircleMinus,
  MoreHorizontal,
  TrendingUp,
  Users,
  XCircle,
} from "lucide-react";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { InlineText } from "@/components/chat/InlineText";
import { MarkdownView } from "@/components/chat/MarkdownView";
import { CompeteComparisonPanel } from "@/components/compete/CompeteComparisonPanel";
import { WorktreeDiffViewer } from "@/components/diff/WorktreeDiffViewer";
import { OptimizeExperimentPanel } from "@/components/optimize/OptimizeExperimentPanel";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { api } from "@/lib/api-client";
import {
  collapseToolNames,
  formatApiErrorZh,
  runStatusLabelZh,
  stripWrappingBackticks,
  taskStepReasonLabelZh,
  taskTimelineKindLabelZh,
} from "@/lib/labels";
import type { TaskDetailResponse, TaskLogPageResponse, TaskMode, TaskSummary } from "@/lib/review-types";
import { cn, formatLocalTimestampShort, formatUsd } from "@/lib/utils";

export function taskModeLabelZh(mode: TaskMode): string {
  switch (mode) {
    case "optimize":
      return "指标优化";
    case "compete":
      return "多路择优";
    case "evolve":
      return "持续演进";
    default:
      return "标准任务";
  }
}

export function taskStateLabelZh(state: string, waitingKind?: string): string {
  switch (state) {
    case "running":
      return "执行中";
    case "queued":
      return "排队中";
    case "paused":
      return "已暂停";
    case "completed":
      return "已完成";
    case "cancelled":
      return "已取消";
    case "waiting":
      if (waitingKind === "user") return "等待你回复";
      if (waitingKind === "work") return "等待委派";
      if (waitingKind === "time") return "等待定时";
      return "等待中";
    default:
      return state;
  }
}

function Budget({ label, percent }: { label: string; percent: number }) {
  return (
    <span className="flex items-center gap-2">
      {label}
      <span
        title={`${percent}%`}
        className="h-1.5 w-20 overflow-hidden rounded-full bg-secondary ring-1 ring-inset ring-border/70"
      >
        {percent > 0 && (
          <span
            className={cn("block h-full rounded-full", percent >= 90 ? "bg-warning" : "bg-muted-foreground/75")}
            style={{ width: `${Math.max(percent, 8)}%` }}
          />
        )}
      </span>
    </span>
  );
}

interface TaskDetailPanelProps {
  renderQuestion: (task: TaskSummary) => React.ReactNode;
  desk: string;
  taskId: string;
  activeConversationId: string | null;
  refreshToken: number;
  onMutated: () => void;
  onInspectRunLog: (runId: string) => void;
  onInspectJobLog: (jobId: string) => void;
  onOpenMarkdownPreview: (scope: "cwd" | "desk", path: string) => void;
}

export function TaskDetailPanel({
  renderQuestion,
  desk,
  taskId,
  activeConversationId,
  refreshToken,
  onMutated,
  onInspectRunLog,
  onInspectJobLog,
  onOpenMarkdownPreview,
}: TaskDetailPanelProps) {
  const [detail, setDetail] = useState<TaskDetailResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState("overview");

  // Loop log state
  const [logPage, setLogPage] = useState<TaskLogPageResponse | null>(null);
  const [logLoading, setLogLoading] = useState(false);

  // Diff deep-link state (from Optimize curve click or Compete card)
  const [diffSource, setDiffSource] = useState<string | undefined>(undefined);
  const [diffRev, setDiffRev] = useState<string | undefined>(undefined);

  // Message & dialogs
  const [msgText, setMsgText] = useState("");
  const [submittingMsg, setSubmittingMsg] = useState(false);
  const [resumeOpen, setResumeOpen] = useState(false);
  const [addSteps, setAddSteps] = useState("10");
  const [addUsd, setAddUsd] = useState("");
  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelNote, setCancelNote] = useState("");
  const [busyAction, setBusyAction] = useState(false);

  const detailReqRef = useRef(0);
  const logReqRef = useRef(0);

  const loadDetail = useCallback(async () => {
    const reqId = ++detailReqRef.current;
    setLoading(true);
    setError(null);
    try {
      const next = await api.getTaskDetail(desk, taskId);
      if (detailReqRef.current !== reqId) return;
      setDetail(next);
    } catch (err) {
      if (detailReqRef.current !== reqId) return;
      setError(formatApiErrorZh(err, "加载任务详情失败"));
    } finally {
      if (detailReqRef.current === reqId) setLoading(false);
    }
  }, [desk, taskId]);

  const loadLog = useCallback(
    async (beforeSeq?: number) => {
      const reqId = ++logReqRef.current;
      setLogLoading(true);
      try {
        const page = await api.getTaskLog(desk, taskId, { beforeSeq, limit: 100 });
        if (logReqRef.current !== reqId) return;
        setLogPage((prev) =>
          beforeSeq !== undefined && prev ? { ...page, entries: [...page.entries, ...prev.entries] } : page,
        );
      } catch (err) {
        if (logReqRef.current !== reqId) return;
        toast.error(err instanceof Error ? err.message : "读取任务时间线失败");
      } finally {
        if (logReqRef.current === reqId) setLogLoading(false);
      }
    },
    [desk, taskId],
  );

  useEffect(() => {
    setActiveTab("overview");
    setDiffSource(undefined);
    setDiffRev(undefined);
    setDetail(null);
    setError(null);
    setLogPage(null);
  }, [desk, taskId]);

  useEffect(() => {
    void loadDetail();
  }, [loadDetail, refreshToken]);

  useEffect(() => {
    if (activeTab === "timeline") {
      void loadLog();
    }
  }, [activeTab, loadLog, refreshToken]);

  const handleSendMessage = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = msgText.trim();
    if (!trimmed || submittingMsg) return;
    setSubmittingMsg(true);
    try {
      const res = await api.messageTask(desk, taskId, {
        text: trimmed,
        ...(activeConversationId ? { conversationId: activeConversationId } : {}),
      });
      setMsgText("");
      toast.success(
        res.outcome === "woke"
          ? "已回复并唤醒任务"
          : res.outcome === "injected"
            ? "已注入正在执行的步骤"
            : "已留言，将在下一步生效",
      );
      await loadDetail();
      onMutated();
    } catch (err) {
      toast.error(formatApiErrorZh(err, "发送任务留言失败"));
    } finally {
      setSubmittingMsg(false);
    }
  };

  const handlePause = async () => {
    setBusyAction(true);
    try {
      await api.pauseTask(desk, taskId, "在 Web 工作台暂停");
      toast.success("已暂停任务");
      await loadDetail();
      onMutated();
    } catch (err) {
      toast.error(formatApiErrorZh(err, "暂停失败"));
    } finally {
      setBusyAction(false);
    }
  };

  const handleResume = async (grants: { addSteps?: number; addUsd?: number }) => {
    setBusyAction(true);
    try {
      await api.resumeTask(desk, taskId, grants);
      setResumeOpen(false);
      toast.success("任务已恢复运行");
      await loadDetail();
      onMutated();
    } catch (err) {
      toast.error(formatApiErrorZh(err, "恢复失败"));
    } finally {
      setBusyAction(false);
    }
  };

  const handleAdopt = async () => {
    if (!activeConversationId) {
      toast.error("请先在左侧选择或新建一个当前工位的 Web 对话");
      return;
    }
    setBusyAction(true);
    try {
      await api.adoptTask(desk, taskId, activeConversationId);
      toast.success("已将任务汇报接管到当前 Web 会话");
      await loadDetail();
      onMutated();
    } catch (err) {
      toast.error(formatApiErrorZh(err, "接管失败"));
    } finally {
      setBusyAction(false);
    }
  };

  const handleCancel = async () => {
    setBusyAction(true);
    try {
      const res = await api.cancelTask(desk, taskId, {
        note: cancelNote.trim() || "在 Web 工作台取消任务",
        ...(activeConversationId ? { conversationId: activeConversationId } : {}),
      });
      setCancelOpen(false);
      setCancelNote("");
      if (res.retainedWorktrees && res.retainedWorktrees.length > 0) {
        toast.warning(`任务已取消；保留了 ${res.retainedWorktrees.length} 个未合并 Worktree 供人工处置`);
      } else {
        toast.success("任务已取消并归档");
      }
      await loadDetail();
      onMutated();
    } catch (err) {
      toast.error(formatApiErrorZh(err, "取消任务失败"));
    } finally {
      setBusyAction(false);
    }
  };

  if (loading && !detail) {
    return (
      <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" /> 正在加载任务详情…
      </div>
    );
  }

  if (error || !detail) {
    return (
      <div className="p-6 text-xs text-destructive space-y-2">
        <div>{error ?? "未找到任务详情"}</div>
        <Button size="sm" variant="outline" onClick={() => void loadDetail()}>
          重试
        </Button>
      </div>
    );
  }

  const { summary } = detail;
  const hasWorktrees = detail.worktrees.length > 0;
  const isOptimize = summary.mode === "optimize" && Boolean(summary.optimize);
  const showCompete = summary.mode === "compete" || detail.boundRuns.length > 1;
  const stepPct = Math.min(100, Math.round((summary.usage.steps / Math.max(1, summary.budget.steps)) * 100));
  const usdPct = Math.min(100, Math.round((summary.usage.usd / Math.max(0.01, summary.budget.usd)) * 100));

  const visibleLogEntries = (logPage?.entries ?? []).filter(
    (e) =>
      e.record.kind !== "checkpoint" &&
      e.record.kind !== "input_ack" &&
      e.record.kind !== "report_delivered" &&
      e.record.kind !== "ask_delivered",
  );

  return (
    <div className="@container min-h-0 flex-1 overflow-y-auto">
      <div className="space-y-5 px-4 pt-5 @[630px]:px-8 @[630px]:pt-7">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1.5">
            <h2 className="break-words text-xl font-medium [overflow-wrap:anywhere]">{summary.title}</h2>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="break-all font-mono text-xs text-muted-foreground">{summary.id}</span>
              <Badge variant="outline" className="text-xs font-normal text-muted-foreground">
                {taskModeLabelZh(summary.mode)}
              </Badge>
              {summary.waiting?.kind !== "user" && (
                <Badge variant={summary.state === "running" ? "info" : "secondary"}>
                  {taskStateLabelZh(summary.state, summary.waiting?.kind)}
                </Badge>
              )}
              {summary.frozen && <Badge variant="warning">原频道已解绑</Badge>}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1 text-muted-foreground">
            {!summary.archived && summary.frozen && (
              <Button size="sm" variant="default" disabled={busyAction} onClick={() => void handleAdopt()}>
                <Link2 className="h-3.5 w-3.5" /> 接管到当前 Web 会话
              </Button>
            )}
            {!summary.archived && summary.state === "paused" && (
              <Button size="sm" variant="default" disabled={busyAction} onClick={() => setResumeOpen(true)}>
                <Play className="h-3.5 w-3.5" /> 恢复 / 追加预算
              </Button>
            )}
            {!summary.archived && summary.state !== "paused" && (
              <Button size="sm" variant="ghost" disabled={busyAction} onClick={() => void handlePause()}>
                <Pause className="h-3.5 w-3.5" /> 暂停
              </Button>
            )}
            <Button size="icon" variant="ghost" asChild>
              <a
                href={detail.contractRawUrl}
                target="_blank"
                rel="noopener noreferrer"
                aria-label="打开任务原文件"
                title="打开任务原文件"
              >
                <ExternalLink className="size-4" />
              </a>
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button size="icon" variant="ghost" aria-label="任务操作" title="任务操作">
                  <MoreHorizontal className="size-5" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem disabled={loading} onSelect={() => void loadDetail()}>
                  <RefreshCw className="size-4" />
                  刷新详情
                </DropdownMenuItem>
                {!summary.archived && (
                  <DropdownMenuItem destructive disabled={busyAction} onSelect={() => setCancelOpen(true)}>
                    <Square className="size-4" />
                    取消任务
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-ui text-muted-foreground tabular-nums">
          <Budget label={`步数 ${summary.usage.steps} / ${summary.budget.steps}`} percent={stepPct} />
          <Budget label={`费用 ${formatUsd(summary.usage.usd)} / $${summary.budget.usd}`} percent={usdPct} />
          {summary.channelLabel && (
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <span className="shrink-0 whitespace-nowrap">汇报频道</span>
              <code className="truncate rounded bg-secondary px-1.5 py-0.5 font-mono text-xs text-foreground">
                {stripWrappingBackticks(summary.channelLabel)}
              </code>
            </span>
          )}
          {summary.origin && <span>来源事件　{summary.origin}</span>}
        </div>
        {!summary.archived && renderQuestion(summary)}
        {summary.paused && (
          <div className="rounded-lg bg-attention p-4 text-sm flex flex-wrap items-center justify-between gap-2">
            <div>
              <span className="font-medium text-warning">暂停原因：</span>
              <span className="text-foreground">{summary.paused.reason}</span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button size="sm" variant="secondary" disabled={busyAction} onClick={() => void handleResume({})}>
                直接恢复
              </Button>
              <Button
                size="sm"
                variant="secondary"
                disabled={busyAction}
                onClick={() => void handleResume({ addSteps: 10 })}
              >
                +10 步并恢复
              </Button>
              <Button size="sm" variant="secondary" disabled={busyAction} onClick={() => void handleResume({ addUsd: 2 })}>
                +$2 并恢复
              </Button>
            </div>
          </div>
        )}
      </div>

      {/* Tabs Body */}
      <Tabs value={activeTab} onValueChange={setActiveTab} className="px-4 @[630px]:px-8">
        <div className="sticky top-0 z-10 border-b bg-background pt-3">
          <TabsList>
            <TabsTrigger value="overview">总览</TabsTrigger>
            <TabsTrigger value="timeline">执行时间线</TabsTrigger>
            {hasWorktrees && (
              <TabsTrigger value="diff" className="gap-1.5">
                <FileDiff className="h-3.5 w-3.5" /> 代码变更
                <Badge variant="secondary" className="px-1.5 text-xs">
                  {detail.worktrees.length}
                </Badge>
              </TabsTrigger>
            )}
            {isOptimize && (
              <TabsTrigger value="optimize" className="gap-1.5">
                <TrendingUp className="h-3.5 w-3.5" /> 实验曲线
              </TabsTrigger>
            )}
            {showCompete && (
              <TabsTrigger value="compete" className="gap-1.5">
                <Users className="h-3.5 w-3.5" /> {summary.mode === "compete" ? "候选对比" : "委派对比"} (
                {detail.boundRuns.length})
              </TabsTrigger>
            )}
          </TabsList>
        </div>

        <div className="py-5">
          {/* 1. Overview & Contract */}
          <TabsContent value="overview" className="space-y-4">
            {/* Work Items */}
            {detail.items.length > 0 && (
              <div className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <h3 className="text-base font-medium text-foreground">
                    工作项（{summary.items?.done ?? 0} / {summary.items?.total ?? detail.items.length}）
                  </h3>
                </div>
                <div className="space-y-1">
                  {detail.items.map((item) => {
                    const linkedRuns = detail.boundRuns.filter((r) => r.item === item.id);
                    const escapedId = item.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                    const cleanedText = item.text.replace(new RegExp(`^${escapedId}\\s*[:：]\\s*`), "");
                    return (
                      <div key={item.id} className="flex items-start justify-between gap-3 py-1.5 text-sm">
                        <div className="flex min-w-0 flex-1 items-start gap-2.5">
                          {item.status === "done" ? (
                            <CheckCircle2 aria-label="已完成" className="mt-0.5 size-4 shrink-0 text-success" />
                          ) : item.status === "blocked" ? (
                            <CircleAlert aria-label="受阻" className="mt-0.5 size-4 shrink-0 text-warning" />
                          ) : item.status === "dropped" ? (
                            <CircleMinus aria-label="已放弃" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                          ) : (
                            <Circle aria-label="待办" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                          )}
                          <div className="min-w-0 flex-1 leading-relaxed">
                            <span className="mr-1.5 font-mono text-xs text-muted-foreground">{item.id}</span>
                            <InlineText
                              text={cleanedText}
                              className={cn(
                                "[overflow-wrap:anywhere]",
                                item.status === "done" && "text-muted-foreground",
                                item.status === "dropped" && "line-through text-muted-foreground",
                              )}
                            />
                            {item.status === "blocked" && (
                              <span className="ml-1.5 shrink-0 text-xs text-warning">受阻</span>
                            )}
                          </div>
                        </div>
                        {(item.dodRefs.length > 0 || linkedRuns.length > 0) && (
                          <div className="flex shrink-0 flex-wrap items-center justify-end gap-1 pt-0.5">
                            {item.dodRefs.length > 0 && (
                              <span className="text-xs text-muted-foreground">验收项 {item.dodRefs.join(", ")}</span>
                            )}
                            {linkedRuns.map((run) => (
                              <button
                                key={run.runId}
                                type="button"
                                onClick={() => onInspectRunLog(run.runId)}
                                className="rounded bg-card border border-border px-1.5 py-0.5 font-mono text-xs text-foreground hover:bg-accent cursor-pointer"
                              >
                                {run.runId}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Bound work & verdicts quick strip */}
            {(detail.boundRuns.length > 0 || detail.boundJobs.length > 0 || detail.verdicts.length > 0) && (
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {detail.boundRuns.length > 0 && (
                  <div className="rounded-xl border border-border bg-card p-3.5 space-y-2">
                    <div className="text-xs font-medium text-foreground">绑定委派（{detail.boundRuns.length}）</div>
                    <div className="space-y-1.5">
                      {detail.boundRuns.map((run) => (
                        <div
                          key={run.runId}
                          className="flex items-center justify-between gap-2 rounded-md bg-secondary/35 px-2.5 py-1.5 text-xs"
                        >
                          <div className="flex items-center gap-1.5 min-w-0">
                            <button
                              type="button"
                              onClick={() => onInspectRunLog(run.runId)}
                              className="font-mono text-xs text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                            >
                              {run.runId}
                            </button>
                            <span className="truncate text-muted-foreground">{run.agent}</span>
                            {run.stalled && <Badge variant="destructive">卡顿</Badge>}
                          </div>
                          <div className="flex items-center gap-1 shrink-0">
                            {run.verificationVerdict === "pass" && <Badge variant="success">验证通过</Badge>}
                            {run.verificationVerdict === "fail" && <Badge variant="destructive">验证未通过</Badge>}
                            {run.verdictMissing && <Badge variant="warning">缺少验证结论</Badge>}
                            <Badge variant="outline">{runStatusLabelZh(run.status)}</Badge>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {detail.boundJobs.length > 0 && (
                  <div className="rounded-xl border border-border bg-card p-3.5 space-y-2">
                    <div className="text-xs font-medium text-foreground">绑定后台作业（{detail.boundJobs.length}）</div>
                    <div className="space-y-1.5">
                      {detail.boundJobs.map((job) => (
                        <div
                          key={job.id}
                          className="flex items-center justify-between gap-2 rounded-md bg-secondary/35 px-2.5 py-1.5 text-xs"
                        >
                          <button
                            type="button"
                            onClick={() => onInspectJobLog(job.id)}
                            className="truncate font-mono text-xs text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                          >
                            {job.id} · {job.label}
                          </button>
                          <Badge variant={job.status === "running" ? "info" : "outline"}>
                            {runStatusLabelZh(job.status)}
                          </Badge>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Contract body */}
            <div className="border-t pt-5 first:border-0 first:pt-0">
              <MarkdownView
                content={detail.body.replace(
                  new RegExp(
                    `^\\s*#\\s+${summary.title.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*(?:\\n+|$)`,
                    "i",
                  ),
                  "",
                )}
                onOpenMarkdownPath={(p) => onOpenMarkdownPreview("cwd", p)}
              />
            </div>

            {!summary.archived && summary.waiting?.kind !== "user" && (
              <form onSubmit={handleSendMessage} className="flex items-center gap-2 border-t pt-4">
                <Input value={msgText} onChange={(e) => setMsgText(e.target.value)} placeholder="给任务留言或补充引导…" />
                <Button type="submit" size="sm" disabled={!msgText.trim() || submittingMsg}>
                  <Send className="size-4" /> 留言
                </Button>
              </form>
            )}
          </TabsContent>

          {/* 2. Loop Log Timeline */}
          <TabsContent value="timeline" className="space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs text-muted-foreground">
                共 {visibleLogEntries.length} 条关键记录
                {logPage && logPage.total > visibleLogEntries.length ? `（含系统检查点共 ${logPage.total} 条）` : ""}
                （最新在底部）
              </span>
              <div className="flex items-center gap-1.5">
                {logPage?.hasMore && logPage.nextBeforeSeq !== undefined && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={logLoading}
                    onClick={() => void loadLog(logPage.nextBeforeSeq)}
                  >
                    加载更早记录
                  </Button>
                )}
                <Button size="sm" variant="ghost" onClick={() => void loadLog()} disabled={logLoading}>
                  <RefreshCw className={cn("h-3.5 w-3.5", logLoading && "animate-spin")} /> 刷新
                </Button>
              </div>
            </div>

            {logLoading && !logPage ? (
              <div className="flex items-center justify-center py-10 text-xs text-muted-foreground">
                <Loader2 className="mr-2 h-4 w-4 animate-spin" /> 正在读取任务记录…
              </div>
            ) : visibleLogEntries.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border py-10 text-center text-xs text-muted-foreground">
                暂无执行日志记录。
              </div>
            ) : (
              <div className="space-y-2">
                {visibleLogEntries.map(({ index, record }) => {
                  const rawBody = record.question ?? record.text ?? record.note ?? record.reason ?? "";
                  const trimmedBody = rawBody.trim();
                  const cleanedBody =
                    trimmedBody === "(无)" || trimmedBody === "（无）" || trimmedBody === "无"
                      ? ""
                      : record.kind === "step"
                        ? taskStepReasonLabelZh(trimmedBody)
                        : trimmedBody;
                  const fullBody = [cleanedBody, record.error ? `错误：${record.error}` : ""].filter(Boolean).join("\n");
                  const groupedTools = record.tools ? collapseToolNames(record.tools) : [];

                  const isJobRecord =
                    (record.kind === "dispatch" || record.kind === "settle") &&
                    (record.agent === "job" || Boolean(record.ref && !/^run_/i.test(record.ref)));
                  const kindLabel =
                    isJobRecord && record.kind === "dispatch"
                      ? "启动作业"
                      : isJobRecord && record.kind === "settle"
                        ? "作业结束"
                        : taskTimelineKindLabelZh(record.kind);

                  return (
                    <div
                      key={`${index}-${record.id ?? record.ts}`}
                      className="rounded-lg border border-border bg-card p-3 text-xs space-y-1.5"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant="outline" className="text-xs">
                            {kindLabel}
                            {record.seq !== undefined ? ` #${record.seq}` : ""}
                          </Badge>
                          {record.ref && (
                            <button
                              type="button"
                              onClick={() =>
                                /^run_/i.test(record.ref!) ? onInspectRunLog(record.ref!) : onInspectJobLog(record.ref!)
                              }
                              className="font-mono text-xs text-info hover:underline cursor-pointer"
                            >
                              {record.ref}
                            </button>
                          )}
                          {record.agent && record.agent !== "job" && (
                            <span className="text-muted-foreground">{record.agent}</span>
                          )}
                          {record.item && <Badge variant="secondary">{record.item}</Badge>}
                          {record.verdict === "pass" && (
                            <Badge variant="success" className="gap-1">
                              <CheckCircle2 className="h-3 w-3" /> 验证通过
                            </Badge>
                          )}
                          {record.verdict === "fail" && (
                            <Badge variant="destructive" className="gap-1">
                              <XCircle className="h-3 w-3" /> 验证未通过
                            </Badge>
                          )}
                          {record.verdictMissing && (
                            <Badge variant="warning" className="gap-1">
                              <ShieldAlert className="h-3 w-3" /> 缺少验证结论
                            </Badge>
                          )}
                          {record.kind === "stall" && (
                            <Badge variant="destructive">静默 {record.silentMinutes} 分钟</Badge>
                          )}
                        </div>
                        <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground" title={record.ts}>
                          {formatLocalTimestampShort(record.ts)}
                        </span>
                      </div>

                      {fullBody && (
                        <MarkdownView
                          content={fullBody}
                          className="pipi-md-compact"
                          onOpenMarkdownPath={(p) => onOpenMarkdownPreview("cwd", p)}
                        />
                      )}
                      {groupedTools.length > 0 && (
                        <div className="flex flex-wrap gap-1 pt-0.5">
                          {groupedTools.map(({ name, count }) => (
                            <span
                              key={name}
                              className="rounded bg-secondary px-1.5 py-0.5 font-mono text-xs text-muted-foreground"
                            >
                              {count > 1 ? `${name} ×${count}` : name}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </TabsContent>

          {/* 3. Worktree Git Diff */}
          {hasWorktrees && (
            <TabsContent value="diff">
              <WorktreeDiffViewer
                desk={desk}
                taskId={taskId}
                worktrees={detail.worktrees}
                source={diffSource}
                rev={diffRev}
                onSourceChange={(s) => {
                  setDiffSource(s);
                  setDiffRev(undefined);
                }}
                onClearRev={() => setDiffRev(undefined)}
              />
            </TabsContent>
          )}

          {/* 4. Optimize Experiment Curve */}
          {isOptimize && summary.optimize && (
            <TabsContent value="optimize">
              <OptimizeExperimentPanel
                summary={summary.optimize}
                ledger={detail.optimizeLedger ?? []}
                onInspectRoundDiff={(sha) => {
                  setDiffSource("optimize");
                  setDiffRev(sha);
                  setActiveTab("diff");
                }}
              />
            </TabsContent>
          )}

          {/* 5. Compete Multi-Candidate Comparison */}
          {showCompete && (
            <TabsContent value="compete">
              <CompeteComparisonPanel
                runs={detail.boundRuns}
                onInspectRunLog={onInspectRunLog}
                onInspectRunDiff={(runId) => {
                  setDiffSource(`run:${runId}`);
                  setDiffRev(undefined);
                  setActiveTab("diff");
                }}
                onSendDecision={
                  summary.archived
                    ? undefined
                    : async (text) => {
                        await api.messageTask(desk, taskId, {
                          text,
                          ...(activeConversationId ? { conversationId: activeConversationId } : {}),
                        });
                        toast.success("已发送拍板意见给任务负责人");
                        await loadDetail();
                        onMutated();
                      }
                }
              />
            </TabsContent>
          )}
        </div>
      </Tabs>

      {/* Resume + Budget Dialog */}
      <Dialog open={resumeOpen} onOpenChange={setResumeOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>恢复任务并可选追加预算</DialogTitle>
            <DialogDescription>留空则保持当前预算上限直接恢复；填正数将在当前上限基础上追加。</DialogDescription>
          </DialogHeader>
          <div className="space-y-3 py-1">
            <div className="flex flex-wrap gap-1.5">
              <Button size="sm" variant="secondary" onClick={() => setAddSteps("10")}>
                +10 步
              </Button>
              <Button size="sm" variant="secondary" onClick={() => setAddSteps("25")}>
                +25 步
              </Button>
              <Button size="sm" variant="secondary" onClick={() => setAddUsd("2")}>
                +$2
              </Button>
              <Button size="sm" variant="secondary" onClick={() => setAddUsd("5")}>
                +$5
              </Button>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1 text-xs">
                <span className="text-muted-foreground">追加步数（addSteps）</span>
                <Input
                  type="number"
                  min={1}
                  max={500}
                  value={addSteps}
                  onChange={(e) => setAddSteps(e.target.value)}
                  placeholder="可选，如 10"
                />
              </label>
              <label className="space-y-1 text-xs">
                <span className="text-muted-foreground">追加美元（addUsd）</span>
                <Input
                  type="number"
                  min={0.1}
                  max={500}
                  step="0.5"
                  value={addUsd}
                  onChange={(e) => setAddUsd(e.target.value)}
                  placeholder="可选，如 2"
                />
              </label>
            </div>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setResumeOpen(false)}>
              取消
            </Button>
            <Button
              disabled={busyAction}
              onClick={() => {
                const grants: { addSteps?: number; addUsd?: number } = {};
                if (addSteps.trim()) {
                  const s = Number(addSteps);
                  if (!Number.isInteger(s) || s <= 0) {
                    toast.error("追加步数必须为正整数");
                    return;
                  }
                  grants.addSteps = s;
                }
                if (addUsd.trim()) {
                  const u = Number(addUsd);
                  if (!Number.isFinite(u) || u <= 0) {
                    toast.error("追加金额必须为正数");
                    return;
                  }
                  grants.addUsd = u;
                }
                void handleResume(grants);
              }}
            >
              <Play className="h-3.5 w-3.5" /> 确认恢复
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Cancel Confirmation Dialog */}
      <Dialog open={cancelOpen} onOpenChange={setCancelOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>确认取消任务「{summary.title}」？</DialogTitle>
            <DialogDescription>
              取消将停止当前步骤并中止绑定的飞行委派与作业，任务会移入归档；未合并的托管 Git Worktree
              将保留在磁盘供人工处置。
            </DialogDescription>
          </DialogHeader>
          <Input
            value={cancelNote}
            onChange={(e) => setCancelNote(e.target.value)}
            placeholder="可选：填写取消备注…"
            className="text-xs"
          />
          <DialogFooter>
            <Button variant="ghost" onClick={() => setCancelOpen(false)}>
              返回
            </Button>
            <Button variant="destructive" disabled={busyAction} onClick={() => void handleCancel()}>
              确认取消并归档
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

// Keep unused imports clean
void Clock;
void GitBranch;
void Sparkles;
