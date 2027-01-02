import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  Cpu,
  FileText,
  Loader2,
  MessageSquarePlus,
  RefreshCw,
  Search,
  Square,
  Terminal,
  XCircle,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { InlineText } from "@/components/chat/InlineText";
import { ViewHeader } from "@/components/layout/ViewHeader";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SelectMenu } from "@/components/ui/select-menu";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { api } from "@/lib/api-client";
import {
  failureKindLabelZh,
  formatApiErrorZh,
  formatDurationZh,
  jobStatusLabelZh,
  runStatusLabelZh,
} from "@/lib/labels";
import type { JobSummary, RunSummary } from "@/lib/review-types";
import { cn, formatRelativeTimeZh, formatTokensCompact, formatUsd } from "@/lib/utils";
import type { WsConnectionState } from "@/lib/ws-client";
import { RunDetailPanel } from "./RunDetailPanel";

type RunStatusFilter = "all" | "running" | "completed" | "failed";

interface RunsJobsViewProps {
  desk: string;
  selectedRunId?: string | null;
  onSelectRunId?: (runId: string | null, mode?: "push" | "replace") => void;
  onNavigateTask?: (taskId: string) => void;
  onOpenMarkdownPreview?: (scope: "cwd" | "desk", path: string) => void;
  refreshToken: number;
  wsState?: WsConnectionState;
  leftOpen?: boolean;
  onToggleLeft?: () => void;
  rightOpen?: boolean;
  onToggleRight?: () => void;
  onInspectRunLog: (runId: string) => void;
  onInspectJobLog: (jobId: string) => void;
  onContinueInChat: (prompt: string) => void;
  onChanged?: () => void;
}

export function RunsJobsView({
  desk,
  selectedRunId: controlledRunId,
  onSelectRunId,
  onNavigateTask,
  onOpenMarkdownPreview,
  refreshToken,
  wsState,
  leftOpen,
  onToggleLeft,
  rightOpen,
  onToggleRight,
  onInspectRunLog,
  onInspectJobLog,
  onContinueInChat,
  onChanged,
}: RunsJobsViewProps) {
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [jobs, setJobs] = useState<JobSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<RunStatusFilter>("all");
  const [selectedRunId, setSelectedRunId] = useState<string | null>(controlledRunId ?? null);
  const [detailOpen, setDetailOpen] = useState(Boolean(controlledRunId));
  const [detailTick, setDetailTick] = useState(0);

  const onSelectRunIdRef = useRef(onSelectRunId);
  onSelectRunIdRef.current = onSelectRunId;

  const paneRef = useRef<HTMLDivElement>(null);
  const [split, setSplit] = useState(false);

  useLayoutEffect(() => {
    const target = paneRef.current;
    if (!target) return;
    const resize = () => setSplit(target.clientWidth >= 820);
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(target);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (controlledRunId === undefined) return;
    setSelectedRunId(controlledRunId);
    if (controlledRunId) setDetailOpen(true);
  }, [controlledRunId]);

  const prevDeskRef = useRef(desk);
  useEffect(() => {
    if (prevDeskRef.current === desk) return;
    prevDeskRef.current = desk;
    setSelectedRunId(null);
    setDetailOpen(false);
    setRuns([]);
    setJobs([]);
  }, [desk]);

  const loadAbortRef = useRef<AbortController | null>(null);

  const loadAll = useCallback(async () => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    setLoading(true);
    try {
      const [runRes, jobRes] = await Promise.all([
        api.listRuns(desk, { limit: 100 }, controller.signal),
        api.listJobs(desk, {}, controller.signal),
      ]);
      if (controller.signal.aborted) return;
      setRuns(runRes.runs);
      setJobs(jobRes.jobs);
      setSelectedRunId((prev) => {
        if (prev && runRes.runs.some((r) => r.runId === prev)) {
          return prev;
        }
        const fallback = runRes.runs[0]?.runId ?? null;
        if (fallback !== prev) {
          onSelectRunIdRef.current?.(fallback, "replace");
        }
        return fallback;
      });
    } catch (err) {
      if (controller.signal.aborted) return;
      toast.error(formatApiErrorZh(err, "加载委派与作业失败"));
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [desk]);

  useEffect(() => () => loadAbortRef.current?.abort(), []);

  useEffect(() => {
    void loadAll();
  }, [loadAll, refreshToken]);

  const selectRun = (runId: string) => {
    setSelectedRunId(runId);
    setDetailOpen(true);
    onSelectRunIdRef.current?.(runId, "push");
  };

  const runningRuns = useMemo(() => runs.filter((r) => r.status === "running"), [runs]);
  const runningJobs = useMemo(() => jobs.filter((j) => j.status === "running"), [jobs]);
  const historyJobs = useMemo(() => jobs.filter((j) => j.status !== "running"), [jobs]);

  const filteredRuns = useMemo(() => {
    const q = search.trim().toLowerCase();
    return runs.filter((r) => {
      if (statusFilter === "running" && r.status !== "running") return false;
      if (statusFilter === "completed" && r.status !== "completed") return false;
      if (statusFilter === "failed" && r.status !== "failed" && r.status !== "lost" && r.status !== "cancelled") {
        return false;
      }
      if (!q) return true;
      return (
        r.runId.toLowerCase().includes(q) ||
        r.agent.toLowerCase().includes(q) ||
        r.label.toLowerCase().includes(q) ||
        (r.taskId?.toLowerCase().includes(q) ?? false) ||
        (r.harness?.toLowerCase().includes(q) ?? false) ||
        (r.model?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [runs, search, statusFilter]);

  const filteredRunning = useMemo(() => filteredRuns.filter((r) => r.status === "running"), [filteredRuns]);
  const filteredHistory = useMemo(() => filteredRuns.filter((r) => r.status !== "running"), [filteredRuns]);
  const selectedRunSummary = useMemo(() => runs.find((r) => r.runId === selectedRunId), [runs, selectedRunId]);

  const listVisible = split || !detailOpen || !selectedRunId;

  const handleCancelJob = async (jobId: string) => {
    setBusyId(jobId);
    try {
      await api.cancelJob(desk, jobId);
      toast.success(`已取消后台作业 ${jobId}`);
      await loadAll();
      onChanged?.();
    } catch (err) {
      toast.error(formatApiErrorZh(err, "取消后台作业失败"));
    } finally {
      setBusyId(null);
    }
  };

  const renderRunListItem = (run: RunSummary) => {
    const isRunning = run.status === "running";
    const isSelected = run.runId === selectedRunId;
    return (
      <button
        key={run.runId}
        type="button"
        data-testid={`run-card-${run.runId}`}
        onClick={() => selectRun(run.runId)}
        className={cn(
          "w-full rounded-lg border px-3 py-2.5 text-left transition-colors cursor-pointer space-y-1.5",
          isSelected
            ? "border-foreground/35 bg-secondary/75"
            : run.stalled
              ? "border-destructive/45 bg-destructive/5 hover:bg-destructive/10"
              : "border-transparent hover:border-border hover:bg-secondary/40",
        )}
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1 flex flex-wrap items-center gap-1.5">
            <Bot className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <span className="text-sm font-medium text-foreground truncate">{run.agent}</span>
            <Badge variant="outline" className="font-mono text-[11px] px-1.5 py-0">
              {run.runId}
            </Badge>
            <Badge variant="secondary" className="text-[11px] px-1.5 py-0">
              {run.runtime === "internal" ? "内部" : (run.harness ?? "外部 CLI")}
            </Badge>
            {run.purpose === "verify" && (
              <Badge variant="outline" className="text-[11px] px-1.5 py-0">
                验证器
              </Badge>
            )}
          </div>
          <div className="flex items-center gap-1 shrink-0">
            {run.verificationVerdict === "pass" && (
              <span title="验证通过" aria-label="验证通过" className="inline-flex items-center">
                <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" />
              </span>
            )}
            {run.verificationVerdict === "fail" && (
              <span
                title="验证未通过"
                className="inline-flex items-center gap-0.5 rounded bg-destructive/10 px-1 py-0.5 text-[10px] font-medium text-destructive"
              >
                <XCircle className="h-3 w-3" /> 未通过
              </span>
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
              {runStatusLabelZh(run.status)}
            </Badge>
          </div>
        </div>

        <div className="text-xs text-secondary-foreground line-clamp-2 break-words leading-relaxed">
          <InlineText text={run.label} />
        </div>

        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground tabular-nums">
          <span>
            {run.durationEstimated ? "≈" : ""}
            {formatDurationZh(run.durationMs)}
          </span>
          {run.totalTokens !== undefined && run.totalTokens > 0 && (
            <>
              <span aria-hidden="true">·</span>
              <span>{formatTokensCompact(run.totalTokens)} tok</span>
            </>
          )}
          {run.costKnown && run.usd !== undefined && run.usd > 0 && (
            <>
              <span aria-hidden="true">·</span>
              <span>{formatUsd(run.usd)}</span>
            </>
          )}
          {run.model && (
            <>
              <span aria-hidden="true">·</span>
              <span className="font-mono truncate max-w-[140px]">{run.model}</span>
            </>
          )}
          {run.taskId && (
            <>
              <span aria-hidden="true">·</span>
              <span>任务 {run.taskId}</span>
            </>
          )}
          <span className="ml-auto">{formatRelativeTimeZh(Math.floor(run.startedAt / 1000))}</span>
        </div>

        {(run.stalled || (isRunning && run.cpuActive) || run.failureKind) && (
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            {run.stalled && (
              <Badge variant="destructive" className="gap-1 text-[11px] px-1.5 py-0">
                <AlertTriangle className="h-3 w-3" /> 疑似卡顿
              </Badge>
            )}
            {isRunning && run.cpuActive && (
              <Badge variant="info" className="gap-1 text-[11px] px-1.5 py-0">
                <Cpu className="h-3 w-3" /> CPU 活跃
              </Badge>
            )}
            {run.failureKind && (
              <span className="text-[11px] text-destructive">{failureKindLabelZh(run.failureKind)}</span>
            )}
          </div>
        )}
      </button>
    );
  };

  const renderJobCard = (job: JobSummary) => {
    const isRunning = job.status === "running";
    const isBusy = busyId === job.id;
    return (
      <div key={job.id} data-testid={`job-card-${job.id}`} className="border-b py-4 text-sm space-y-2">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <Terminal className="h-3.5 w-3.5 text-muted-foreground" />
              <span className="font-medium text-foreground">{job.label}</span>
              <Badge variant="outline" className="font-mono text-xs">
                {job.id}
              </Badge>
              {job.taskId && <Badge variant="outline">任务 {job.taskId}</Badge>}
            </div>
            {job.command.trim() !== job.label.trim() && (
              <div className="truncate font-mono text-xs text-muted-foreground">{job.command}</div>
            )}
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
            {jobStatusLabelZh(job.status)}
            {job.exitCode !== undefined && job.exitCode !== 0 ? `（退出码 ${job.exitCode}）` : ""}
          </Badge>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground tabular-nums">
          <span>
            耗时 {formatDurationZh(job.durationMs)} · 超时上限 {job.timeoutSeconds} 秒
          </span>
          <div className="flex items-center gap-1.5">
            <Button
              size="sm"
              variant="secondary"
              className="h-8 text-xs sm:h-7"
              onClick={() => onInspectJobLog(job.id)}
            >
              <FileText className="h-3 w-3" /> 查看日志
            </Button>
            {isRunning ? (
              <Button
                size="sm"
                variant="ghost"
                className="h-8 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive sm:h-7"
                disabled={isBusy}
                onClick={() => void handleCancelJob(job.id)}
              >
                <Square className="h-3 w-3" /> 取消
              </Button>
            ) : (
              <Button
                size="sm"
                variant="ghost"
                className="h-8 text-xs sm:h-7"
                onClick={() => onContinueInChat(`请检查后台作业 \`${job.id}\`（${job.label}）的输出结果并处理下一步。`)}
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
    <div ref={paneRef} className="flex h-full min-h-0 flex-col">
      <ViewHeader
        title="委派与作业"
        desk={desk}
        wsState={wsState}
        leftOpen={leftOpen}
        onToggleLeft={onToggleLeft}
        rightOpen={rightOpen}
        onToggleRight={onToggleRight}
        status={
          runningRuns.length + runningJobs.length > 0 && (
            <Badge variant="info">{runningRuns.length + runningJobs.length} 运行中</Badge>
          )
        }
      >
        <Button
          size="icon"
          variant="ghost"
          aria-label="刷新"
          title="刷新"
          onClick={() => {
            void loadAll();
            setDetailTick((n) => n + 1);
          }}
          disabled={loading}
        >
          <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
        </Button>
      </ViewHeader>

      <Tabs defaultValue="runs" className="flex min-h-0 flex-1 flex-col">
        <div className="shrink-0 border-b px-4 @[650px]:px-6">
          <TabsList>
            <TabsTrigger value="runs" className="gap-1.5">
              <span>委派记录</span>
              <span className="rounded-sm bg-secondary px-1.5 py-0.5 text-xs tabular-nums text-muted-foreground">
                {runningRuns.length}/{runs.length}
              </span>
            </TabsTrigger>
            <TabsTrigger value="jobs" className="gap-1.5">
              <span>后台作业</span>
              <span className="rounded-sm bg-secondary px-1.5 py-0.5 text-xs tabular-nums text-muted-foreground">
                {runningJobs.length}/{jobs.length}
              </span>
            </TabsTrigger>
          </TabsList>
        </div>

        <TabsContent value="runs" className="mt-0 flex min-h-0 flex-1 overflow-hidden">
          {loading && runs.length === 0 ? (
            <div className="flex flex-1 items-center justify-center py-12 text-xs text-muted-foreground">
              <Loader2 className="mr-2 h-4 w-4 animate-spin" /> 加载委派记录…
            </div>
          ) : (
            <div className="flex min-h-0 flex-1 overflow-hidden">
              {/* Left list pane */}
              {listVisible && (
                <div
                  className={cn(
                    "flex min-h-0 flex-col bg-card",
                    split ? "w-[360px] shrink-0 border-r border-border" : "w-full flex-1",
                  )}
                >
                  <div className="shrink-0 border-b border-border p-3 flex items-center gap-2">
                    <div className="relative flex-1">
                      <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
                      <Input
                        value={search}
                        onChange={(e) => setSearch(e.target.value)}
                        placeholder="搜索角色、ID 或任务…"
                        className="h-8 pl-8 text-xs"
                      />
                    </div>
                    <SelectMenu
                      value={statusFilter}
                      onValueChange={(value) => setStatusFilter(value as RunStatusFilter)}
                      ariaLabel="按状态筛选委派"
                      className="w-24 h-8 text-xs"
                      options={[
                        { value: "all", label: "全部状态" },
                        { value: "running", label: "运行中" },
                        { value: "completed", label: "已完成" },
                        { value: "failed", label: "异常/取消" },
                      ]}
                    />
                  </div>

                  <div className="flex-1 overflow-y-auto p-2.5 space-y-4">
                    {filteredRuns.length === 0 ? (
                      <div className="rounded-xl border border-dashed border-border py-8 px-4 text-center text-xs text-muted-foreground">
                        {runs.length === 0 ? "当前工位暂无委派记录。" : "没有匹配当前筛选条件的委派记录。"}
                      </div>
                    ) : (
                      <>
                        {filteredRunning.length > 0 && (
                          <section className="space-y-1.5">
                            <div className="px-1 text-xs font-medium text-foreground">
                              正在运行（{filteredRunning.length}）
                            </div>
                            <div className="space-y-1">{filteredRunning.map(renderRunListItem)}</div>
                          </section>
                        )}
                        {filteredHistory.length > 0 && (
                          <section className="space-y-1.5">
                            <div className="px-1 text-xs font-medium text-muted-foreground">
                              近期历史（{filteredHistory.length}）
                            </div>
                            <div className="space-y-1">{filteredHistory.map(renderRunListItem)}</div>
                          </section>
                        )}
                      </>
                    )}
                  </div>
                </div>
              )}

              {/* Right detail pane */}
              {(split || (detailOpen && selectedRunId)) && (
                <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                  {selectedRunId ? (
                    <RunDetailPanel
                      desk={desk}
                      runId={selectedRunId}
                      summaryHint={selectedRunSummary}
                      refreshToken={refreshToken + detailTick}
                      onBack={split ? undefined : () => setDetailOpen(false)}
                      onSelectRun={selectRun}
                      onNavigateTask={onNavigateTask}
                      onInspectRunLog={onInspectRunLog}
                      onOpenMarkdownPreview={onOpenMarkdownPreview}
                      onContinueInChat={onContinueInChat}
                      onMutated={() => {
                        void loadAll();
                        onChanged?.();
                      }}
                    />
                  ) : (
                    <div className="flex flex-1 items-center justify-center p-6 text-xs text-muted-foreground">
                      在左侧选择一条委派记录，查看完整输入、产出与运行详情。
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </TabsContent>

        <TabsContent value="jobs" className="mt-0 flex-1 overflow-y-auto p-4">
          {loading && jobs.length === 0 ? (
            <div className="flex items-center justify-center py-12 text-xs text-muted-foreground">
              <Loader2 className="mr-2 h-4 w-4 animate-spin" /> 加载后台作业…
            </div>
          ) : (
            <div className="space-y-5 max-w-4xl">
              <section className="space-y-2.5">
                <div className="text-xs font-medium text-foreground">正在运行（{runningJobs.length}）</div>
                {runningJobs.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-border py-6 text-center text-xs text-muted-foreground">
                    当前工位暂无运行中的后台作业。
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
            </div>
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}
