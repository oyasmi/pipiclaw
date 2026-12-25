import {
  Activity,
  AlertTriangle,
  Bot,
  CheckCircle2,
  Cpu,
  FileText,
  Loader2,
  MessageSquarePlus,
  PanelLeft,
  RefreshCw,
  Send,
  Square,
  Terminal,
  XCircle,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { api } from "@/lib/api-client";
import type { JobSummary, RunSummary } from "@/lib/review-types";
import { cn, formatUsd } from "@/lib/utils";

interface RunsJobsViewProps {
  desk: string;
  refreshToken: number;
  leftOpen?: boolean;
  onToggleLeft?: () => void;
  onInspectRunLog: (runId: string) => void;
  onInspectJobLog: (jobId: string) => void;
  onContinueInChat: (prompt: string) => void;
  onChanged?: () => void;
}

function formatDurationCompact(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m ${rem}s`;
}

export function RunsJobsView({
  desk,
  refreshToken,
  leftOpen,
  onToggleLeft,
  onInspectRunLog,
  onInspectJobLog,
  onContinueInChat,
  onChanged,
}: RunsJobsViewProps) {
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [jobs, setJobs] = useState<JobSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [steerOpenId, setSteerOpenId] = useState<string | null>(null);
  const [steerText, setSteerText] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [runRes, jobRes] = await Promise.all([api.listRuns(desk, { limit: 100 }), api.listJobs(desk)]);
      setRuns(runRes.runs);
      setJobs(jobRes.jobs);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "加载委派与作业失败");
    } finally {
      setLoading(false);
    }
  }, [desk]);

  useEffect(() => {
    void loadAll();
  }, [loadAll, refreshToken]);

  const runningRuns = runs.filter((r) => r.status === "running");
  const historyRuns = runs.filter((r) => r.status !== "running");
  const runningJobs = jobs.filter((j) => j.status === "running");
  const historyJobs = jobs.filter((j) => j.status !== "running");

  const handleSteerRun = async (runId: string) => {
    const trimmed = steerText.trim();
    if (!trimmed) return;
    setBusyId(runId);
    try {
      await api.steerRun(desk, runId, trimmed);
      setSteerText("");
      setSteerOpenId(null);
      toast.success(`已向运行中子代理 ${runId} 发送插话引导`);
      onChanged?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "插话引导失败");
    } finally {
      setBusyId(null);
    }
  };

  const handleCancelRun = async (runId: string) => {
    setBusyId(runId);
    try {
      await api.cancelRun(desk, runId);
      toast.success(`已取消委派 ${runId}`);
      await loadAll();
      onChanged?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "取消委派失败");
    } finally {
      setBusyId(null);
    }
  };

  const handleCancelJob = async (jobId: string) => {
    setBusyId(jobId);
    try {
      await api.cancelJob(desk, jobId);
      toast.success(`已取消后台作业 ${jobId}`);
      await loadAll();
      onChanged?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "取消后台作业失败");
    } finally {
      setBusyId(null);
    }
  };

  const renderRunCard = (run: RunSummary) => {
    const isRunning = run.status === "running";
    const isBusy = busyId === run.runId;
    return (
      <div
        key={run.runId}
        data-testid={`run-card-${run.runId}`}
        className={cn(
          "rounded-xl border p-3.5 text-xs space-y-2.5 transition-colors",
          run.stalled ? "border-destructive/50 bg-destructive/5" : "border-border bg-card",
        )}
      >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 space-y-0.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <Bot className="h-3.5 w-3.5 text-muted-foreground" />
              <span className="font-medium text-foreground">{run.agent}</span>
              <Badge variant="outline" className="font-mono text-[10.5px]">
                {run.runId}
              </Badge>
              <Badge variant="secondary">{run.runtime === "internal" ? "内部" : run.harness ?? "外部 CLI"}</Badge>
              {run.purpose === "verify" && <Badge variant="outline">验证器</Badge>}
              {run.taskId && <Badge variant="outline">任务 {run.taskId}</Badge>}
              {run.stalled && (
                <Badge variant="destructive" className="gap-1">
                  <AlertTriangle className="h-3 w-3" /> 疑似卡顿
                </Badge>
              )}
              {isRunning && run.cpuActive && (
                <Badge variant="info" className="gap-1">
                  <Cpu className="h-3 w-3" /> CPU 活跃
                </Badge>
              )}
            </div>
            <div className="text-[11px] text-muted-foreground truncate">{run.label}</div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {run.verificationVerdict === "pass" && (
              <Badge variant="success" className="gap-1">
                <CheckCircle2 className="h-3 w-3" /> PASS
              </Badge>
            )}
            {run.verificationVerdict === "fail" && (
              <Badge variant="destructive" className="gap-1">
                <XCircle className="h-3 w-3" /> FAIL
              </Badge>
            )}
            <Badge
              variant={
                isRunning
                  ? "info"
                  : run.status === "completed"
                    ? "success"
                    : run.status === "failed" || run.status === "lost"
                      ? "destructive"
                      : "outline"
              }
            >
              {run.status}
            </Badge>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-[11px] text-muted-foreground tabular-nums">
          <span>耗时：{run.durationEstimated ? "≈" : ""}{formatDurationCompact(run.durationMs)}</span>
          {run.costKnown && run.usd !== undefined && <span>费用：{formatUsd(run.usd)}</span>}
          {run.model && <span className="font-mono">{run.model}</span>}
          {run.failureKind && <span className="text-destructive">分类：{run.failureKind}</span>}
        </div>

        {(run.latestProgressNote?.summary || run.executionSummary || run.failureReason) && (
          <div className="rounded-md bg-secondary/45 px-2.5 py-1.5 text-[11.5px] text-foreground">
            {run.failureReason ?? run.latestProgressNote?.summary ?? run.executionSummary}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          <Button size="sm" variant="secondary" className="h-7 text-[11px]" onClick={() => onInspectRunLog(run.runId)}>
            <FileText className="h-3 w-3" /> 查看日志
          </Button>
          {run.canSteer && (
            <Popover
              open={steerOpenId === run.runId}
              onOpenChange={(open) => {
                setSteerOpenId(open ? run.runId : null);
                if (!open) setSteerText("");
              }}
            >
              <PopoverTrigger asChild>
                <Button size="sm" variant="outline" className="h-7 text-[11px]" disabled={isBusy}>
                  <Send className="h-3 w-3" /> 插话引导
                </Button>
              </PopoverTrigger>
              <PopoverContent align="start" className="w-80 space-y-2 p-3">
                <div className="text-xs font-medium">向运行中内部子代理插话（{run.runId}）</div>
                <Input
                  value={steerText}
                  onChange={(e) => setSteerText(e.target.value)}
                  placeholder="输入补充约束或方向调整…"
                  className="h-8 text-xs"
                />
                <div className="flex justify-end">
                  <Button
                    size="sm"
                    disabled={isBusy || !steerText.trim()}
                    onClick={() => void handleSteerRun(run.runId)}
                  >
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
              className="h-7 text-[11px] text-destructive hover:bg-destructive/10 hover:text-destructive"
              disabled={isBusy}
              onClick={() => void handleCancelRun(run.runId)}
            >
              <Square className="h-3 w-3" /> 取消
            </Button>
          )}
          {!isRunning && (
            <Button
              size="sm"
              variant="ghost"
              className="h-7 text-[11px]"
              onClick={() =>
                onContinueInChat(
                  `请基于委派 \`${run.runId}\`（${run.agent}，状态 ${run.status}）的结果继续跟进处理。`,
                )
              }
            >
              <MessageSquarePlus className="h-3 w-3" /> 带入对话继续跟进
            </Button>
          )}
        </div>
      </div>
    );
  };

  const renderJobCard = (job: JobSummary) => {
    const isRunning = job.status === "running";
    const isBusy = busyId === job.id;
    return (
      <div
        key={job.id}
        data-testid={`job-card-${job.id}`}
        className="rounded-xl border border-border bg-card p-3.5 text-xs space-y-2"
      >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 space-y-0.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <Terminal className="h-3.5 w-3.5 text-muted-foreground" />
              <span className="font-medium text-foreground">{job.label}</span>
              <Badge variant="outline" className="font-mono text-[10.5px]">
                {job.id}
              </Badge>
              {job.taskId && <Badge variant="outline">任务 {job.taskId}</Badge>}
            </div>
            <div className="truncate font-mono text-[11px] text-muted-foreground">{job.command}</div>
          </div>
          <Badge
            variant={
              isRunning
                ? "info"
                : job.status === "completed"
                  ? "success"
                  : job.status === "failed"
                    ? "destructive"
                    : "outline"
            }
          >
            {job.status}
            {job.exitCode !== undefined && job.exitCode !== 0 ? ` (exit ${job.exitCode})` : ""}
          </Badge>
        </div>

        <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground tabular-nums">
          <span>
            耗时 {formatDurationCompact(job.durationMs)} · 超时上限 {job.timeoutSeconds}s
          </span>
          <div className="flex items-center gap-1.5">
            <Button size="sm" variant="secondary" className="h-7 text-[11px]" onClick={() => onInspectJobLog(job.id)}>
              <FileText className="h-3 w-3" /> 只读日志
            </Button>
            {isRunning ? (
              <Button
                size="sm"
                variant="ghost"
                className="h-7 text-[11px] text-destructive hover:bg-destructive/10 hover:text-destructive"
                disabled={isBusy}
                onClick={() => void handleCancelJob(job.id)}
              >
                <Square className="h-3 w-3" /> 取消
              </Button>
            ) : (
              <Button
                size="sm"
                variant="ghost"
                className="h-7 text-[11px]"
                onClick={() =>
                  onContinueInChat(`请检查后台作业 \`${job.id}\`（${job.label}）的输出结果并处理下一步。`)
                }
              >
                <MessageSquarePlus className="h-3 w-3" /> 带入对话继续跟进
              </Button>
            )}
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border bg-card/85 px-3">
        <div className="flex min-w-0 items-center gap-2">
          {onToggleLeft && (
            <Button
              variant="ghost"
              size="icon"
              className="shrink-0"
              onClick={onToggleLeft}
              title={leftOpen ? "折叠侧边栏（Ctrl/⌘+B）" : "展开侧边栏（Ctrl/⌘+B）"}
            >
              <PanelLeft className="h-4 w-4 text-muted-foreground" />
            </Button>
          )}
          <Activity className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="truncate text-[13.5px] font-medium text-foreground">委派与后台作业监控</span>
          <Badge variant="outline" className="hidden sm:inline-flex">工位 {desk}</Badge>
          {runningRuns.length + runningJobs.length > 0 && (
            <Badge variant="info">{runningRuns.length + runningJobs.length} 运行中</Badge>
          )}
        </div>
        <Button size="sm" variant="ghost" onClick={() => void loadAll()} disabled={loading}>
          <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} /> 刷新
        </Button>
      </div>

      <Tabs defaultValue="runs" className="flex min-h-0 flex-1 flex-col">
        <div className="shrink-0 border-b border-border bg-card/40 px-4 pt-2">
          <TabsList>
            <TabsTrigger value="runs">
              子代理委派（运行 {runningRuns.length} / 总计 {runs.length}）
            </TabsTrigger>
            <TabsTrigger value="jobs">
              后台作业（运行 {runningJobs.length} / 总计 {jobs.length}）
            </TabsTrigger>
          </TabsList>
        </div>

        <div className="flex-1 overflow-y-auto p-4">
          {loading && runs.length === 0 && jobs.length === 0 ? (
            <div className="flex items-center justify-center py-12 text-xs text-muted-foreground">
              <Loader2 className="mr-2 h-4 w-4 animate-spin" /> 加载运行状态…
            </div>
          ) : (
            <>
              <TabsContent value="runs" className="space-y-5 max-w-4xl">
                <section className="space-y-2.5">
                  <div className="text-xs font-medium text-foreground">正在运行（{runningRuns.length}）</div>
                  {runningRuns.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-border py-6 text-center text-xs text-muted-foreground">
                      当前工位暂无运行中的子代理委派。
                    </div>
                  ) : (
                    <div className="space-y-2.5">{runningRuns.map(renderRunCard)}</div>
                  )}
                </section>

                <section className="space-y-2.5">
                  <div className="text-xs font-medium text-muted-foreground">近期历史（{historyRuns.length}）</div>
                  {historyRuns.length === 0 ? (
                    <div className="text-xs text-muted-foreground">暂无历史委派记录。</div>
                  ) : (
                    <div className="space-y-2.5">{historyRuns.map(renderRunCard)}</div>
                  )}
                </section>
              </TabsContent>

              <TabsContent value="jobs" className="space-y-5 max-w-4xl">
                <section className="space-y-2.5">
                  <div className="text-xs font-medium text-foreground">正在运行（{runningJobs.length}）</div>
                  {runningJobs.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-border py-6 text-center text-xs text-muted-foreground">
                      当前工位暂无运行中的后台 Shell 作业。
                    </div>
                  ) : (
                    <div className="space-y-2.5">{runningJobs.map(renderJobCard)}</div>
                  )}
                </section>

                <section className="space-y-2.5">
                  <div className="text-xs font-medium text-muted-foreground">近期历史（{historyJobs.length}）</div>
                  {historyJobs.length === 0 ? (
                    <div className="text-xs text-muted-foreground">暂无历史后台作业记录。</div>
                  ) : (
                    <div className="space-y-2.5">{historyJobs.map(renderJobCard)}</div>
                  )}
                </section>
              </TabsContent>
            </>
          )}
        </div>
      </Tabs>
    </div>
  );
}
