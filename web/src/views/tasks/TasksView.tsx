import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Link2,
  ListChecks,
  Loader2,
  PanelLeft,
  Play,
  RefreshCw,
  Search,
  Send,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api-client";
import type { TaskMode, TaskSummary } from "@/lib/review-types";
import { cn, formatUsd } from "@/lib/utils";
import { TaskDetailPanel, taskModeLabelZh, taskStateLabelZh } from "./TaskDetailPanel";

interface TasksViewProps {
  desk: string;
  activeConversationId: string | null;
  refreshToken: number;
  leftOpen?: boolean;
  onToggleLeft?: () => void;
  onInspectRunLog: (runId: string) => void;
  onInspectJobLog: (jobId: string) => void;
  onOpenMarkdownPreview: (scope: "cwd" | "desk", path: string) => void;
  onTasksChanged?: () => void;
}

export function TasksView({
  desk,
  activeConversationId,
  refreshToken,
  leftOpen,
  onToggleLeft,
  onInspectRunLog,
  onInspectJobLog,
  onOpenMarkdownPreview,
  onTasksChanged,
}: TasksViewProps) {
  const [activeTasks, setActiveTasks] = useState<TaskSummary[]>([]);
  const [archivedTasks, setArchivedTasks] = useState<TaskSummary[]>([]);
  const [archivedTotal, setArchivedTotal] = useState(0);
  const [archivedHasMore, setArchivedHasMore] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [loading, setLoading] = useState(false);
  const [modeFilter, setModeFilter] = useState<TaskMode | "all">("all");
  const [search, setSearch] = useState("");
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [inlineReplies, setInlineReplies] = useState<Record<string, string>>({});
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);
  const [detailTick, setDetailTick] = useState(0);

  const loadTasks = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.listTasks(desk, {
        status: "all",
        ...(modeFilter !== "all" ? { mode: modeFilter } : {}),
        limit: 30,
        offset: 0,
      });
      setActiveTasks(res.active);
      setArchivedTasks(res.archived);
      setArchivedTotal(res.archivedTotal);
      setArchivedHasMore(res.archivedHasMore);
      setSelectedTaskId((prev) => {
        if (prev && (res.active.some((t) => t.id === prev) || res.archived.some((t) => t.id === prev))) {
          return prev;
        }
        return res.active[0]?.id ?? res.archived[0]?.id ?? null;
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "加载任务列表失败");
    } finally {
      setLoading(false);
    }
  }, [desk, modeFilter]);

  useEffect(() => {
    setSelectedTaskId(null);
    setActiveTasks([]);
    setArchivedTasks([]);
  }, [desk]);

  useEffect(() => {
    void loadTasks();
  }, [loadTasks, refreshToken]);

  const loadMoreArchived = async () => {
    try {
      const res = await api.listTasks(desk, {
        status: "archived",
        ...(modeFilter !== "all" ? { mode: modeFilter } : {}),
        limit: 30,
        offset: archivedTasks.length,
      });
      setArchivedTasks((prev) => [...prev, ...res.archived]);
      setArchivedHasMore(res.archivedHasMore);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "加载更多归档任务失败");
    }
  };

  const matchSearch = useCallback(
    (task: TaskSummary) => {
      if (!search.trim()) return true;
      const q = search.trim().toLowerCase();
      return task.id.toLowerCase().includes(q) || task.title.toLowerCase().includes(q);
    },
    [search],
  );

  const attentionTasks = useMemo(
    () => activeTasks.filter((t) => t.attention !== null && matchSearch(t)),
    [activeTasks, matchSearch],
  );
  const steadyTasks = useMemo(
    () => activeTasks.filter((t) => t.attention === null && matchSearch(t)),
    [activeTasks, matchSearch],
  );
  const visibleArchived = useMemo(
    () => archivedTasks.filter(matchSearch),
    [archivedTasks, matchSearch],
  );

  const handleQuickAnswer = async (task: TaskSummary) => {
    const answer = (inlineReplies[task.id] ?? "").trim();
    if (!answer) return;
    setBusyTaskId(task.id);
    try {
      await api.messageTask(desk, task.id, {
        text: answer,
        ...(activeConversationId ? { conversationId: activeConversationId } : {}),
      });
      setInlineReplies((prev) => ({ ...prev, [task.id]: "" }));
      toast.success(`已回复任务「${task.title}」并触发唤醒`);
      await loadTasks();
      setDetailTick((n) => n + 1);
      onTasksChanged?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "回复失败");
    } finally {
      setBusyTaskId(null);
    }
  };

  const handleQuickResume = async (task: TaskSummary, grants: { addSteps?: number; addUsd?: number }) => {
    setBusyTaskId(task.id);
    try {
      await api.resumeTask(desk, task.id, grants);
      toast.success(`已追加预算并恢复「${task.title}」`);
      await loadTasks();
      setDetailTick((n) => n + 1);
      onTasksChanged?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "恢复失败");
    } finally {
      setBusyTaskId(null);
    }
  };

  const handleQuickAdopt = async (task: TaskSummary) => {
    if (!activeConversationId) {
      toast.error("请先在左侧选择或新建一个当前工位的 Web 对话");
      return;
    }
    setBusyTaskId(task.id);
    try {
      await api.adoptTask(desk, task.id, activeConversationId);
      toast.success(`已接管「${task.title}」到当前 Web 会话`);
      await loadTasks();
      setDetailTick((n) => n + 1);
      onTasksChanged?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "接管失败");
    } finally {
      setBusyTaskId(null);
    }
  };

  const renderAttentionCard = (task: TaskSummary) => {
    const selected = task.id === selectedTaskId;
    const isBusy = busyTaskId === task.id;
    return (
      <div
        key={task.id}
        data-testid={`task-decision-card-${task.id}`}
        onClick={() => setSelectedTaskId(task.id)}
        className={cn(
          "rounded-xl border p-3 text-xs transition-colors cursor-pointer space-y-2.5",
          selected
            ? "border-amber-500/70 bg-amber-500/10"
            : "border-amber-500/35 bg-amber-500/6 hover:border-amber-500/60",
        )}
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
              <span className="truncate font-medium text-foreground">{task.title}</span>
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10.5px] text-muted-foreground tabular-nums">
              <span className="font-mono">{task.id}</span>
              <span className="whitespace-nowrap">{taskModeLabelZh(task.mode)}</span>
              <span className="whitespace-nowrap">
                {task.usage.steps}/{task.budget.steps} 步
              </span>
              <span className="whitespace-nowrap">{formatUsd(task.usage.usd)}</span>
            </div>
          </div>
          <Badge variant={task.attention === "stalled" ? "destructive" : "warning"}>
            {task.attention === "ask"
              ? "等待你回复"
              : task.attention === "paused"
                ? "已暂停"
                : task.attention === "frozen"
                  ? "频道解绑"
                  : "委派卡顿"}
          </Badge>
        </div>

        {/* Inline 30-second decision actions */}
        {task.waiting?.kind === "user" && (
          <div className="space-y-2">
            <p className="rounded-md bg-card/85 px-2.5 py-2 text-[11.5px] leading-relaxed text-foreground border border-border/70">
              {task.waiting.question}
            </p>
            <div className="flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
              <Input
                value={inlineReplies[task.id] ?? ""}
                onChange={(e) => setInlineReplies((prev) => ({ ...prev, [task.id]: e.target.value }))}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void handleQuickAnswer(task);
                  }
                }}
                placeholder="输入答复并立即唤醒任务…"
                className="h-7.5 bg-card text-xs"
              />
              <Button
                size="sm"
                className="h-7.5 shrink-0"
                disabled={isBusy || !(inlineReplies[task.id] ?? "").trim()}
                onClick={() => void handleQuickAnswer(task)}
              >
                <Send className="h-3 w-3" /> 回复
              </Button>
            </div>
          </div>
        )}

        {task.state === "paused" && (
          <div className="space-y-2">
            {task.paused?.reason && (
              <p className="text-[11.5px] text-muted-foreground">{task.paused.reason}</p>
            )}
            <div className="inline-flex flex-wrap items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
              <Button
                size="sm"
                variant="secondary"
                className="h-7 text-[11px]"
                disabled={isBusy}
                onClick={() => void handleQuickResume(task, { addSteps: 10 })}
              >
                <Play className="h-3 w-3" /> +10 步恢复
              </Button>
              <Button
                size="sm"
                variant="secondary"
                className="h-7 text-[11px]"
                disabled={isBusy}
                onClick={() => void handleQuickResume(task, { addUsd: 2 })}
              >
                +$2 恢复
              </Button>
              <Button
                size="sm"
                variant="outline"
                className="h-7 text-[11px]"
                disabled={isBusy}
                onClick={() => void handleQuickResume(task, {})}
              >
                直接恢复
              </Button>
            </div>
          </div>
        )}

        {task.frozen && task.state !== "paused" && task.waiting?.kind !== "user" && (
          <div className="flex items-center justify-between gap-2" onClick={(e) => e.stopPropagation()}>
            <span className="text-[11px] text-muted-foreground">原汇报频道已解绑或不可达</span>
            <Button size="sm" className="h-7 text-[11px]" disabled={isBusy} onClick={() => void handleQuickAdopt(task)}>
              <Link2 className="h-3 w-3" /> 接管到当前 Web 会话
            </Button>
          </div>
        )}

        {task.attention === "stalled" && (
          <div className="flex items-center justify-between gap-2" onClick={(e) => e.stopPropagation()}>
            <span className="text-[11px] text-destructive">
              {task.latestStall
                ? `${task.latestStall.ref} 已静默 ${task.latestStall.silentMinutes} 分钟`
                : "关联委派长时间无输出"}
            </span>
            {task.pending.find((p) => p.stalled) && (
              <Button
                size="sm"
                variant="outline"
                className="h-7 text-[11px]"
                onClick={() => onInspectRunLog(task.pending.find((p) => p.stalled)!.ref)}
              >
                查看日志
              </Button>
            )}
          </div>
        )}
      </div>
    );
  };

  const renderStandardCard = (task: TaskSummary) => {
    const selected = task.id === selectedTaskId;
    return (
      <button
        key={task.id}
        type="button"
        onClick={() => setSelectedTaskId(task.id)}
        className={cn(
          "w-full rounded-xl border p-3 text-left text-xs transition-colors cursor-pointer space-y-1.5",
          selected ? "border-ring bg-accent/70" : "border-border bg-card hover:bg-accent/40",
        )}
      >
        <div className="flex items-start justify-between gap-2">
          <span className="truncate font-medium text-foreground">{task.title}</span>
          <Badge variant={task.state === "running" ? "info" : task.state === "completed" ? "success" : "outline"}>
            {taskStateLabelZh(task.state, task.waiting?.kind)}
          </Badge>
        </div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10.5px] text-muted-foreground tabular-nums">
          <span className="font-mono">{task.id}</span>
          <span className="whitespace-nowrap">{taskModeLabelZh(task.mode)}</span>
          <span className="whitespace-nowrap">
            {task.usage.steps}/{task.budget.steps} 步
          </span>
          {task.items && (
            <span className="whitespace-nowrap">
              工作项 {task.items.done}/{task.items.total}
            </span>
          )}
        </div>
        {task.step?.tool && (
          <div className="truncate rounded bg-secondary/60 px-2 py-1 font-mono text-[10.5px] text-foreground">
            Step #{task.step.seq}: {task.step.tool.summary}
          </div>
        )}
        {task.optimize && task.optimize.incumbentScore !== undefined && (
          <div className="font-mono text-[10.5px] text-emerald-700 dark:text-emerald-400">
            最优 {task.optimize.incumbentScore} (R{task.optimize.incumbentRound ?? 0} · kept {task.optimize.trials.kept})
          </div>
        )}
      </button>
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Top header */}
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
          <ListChecks className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="truncate text-[13.5px] font-medium text-foreground">长程任务控制台</span>
          <Badge variant="outline" className="hidden sm:inline-flex">工位 {desk}</Badge>
          {attentionTasks.length > 0 && (
            <Badge variant="warning">{attentionTasks.length} 项待拍板</Badge>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <select
            aria-label="按任务模式筛选"
            value={modeFilter}
            onChange={(e) => setModeFilter(e.target.value as TaskMode | "all")}
            className="h-7 rounded-md border border-input bg-card px-2 text-xs text-foreground"
          >
            <option value="all">全部模式</option>
            <option value="standard">标准任务</option>
            <option value="optimize">指标优化</option>
            <option value="compete">多路择优</option>
            <option value="evolve">持续演进</option>
          </select>
          <Button size="sm" variant="ghost" onClick={() => void loadTasks()} disabled={loading}>
            <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
          </Button>
        </div>
      </div>

      {/* Split Panorama + Detail */}
      <div className="@container flex min-h-0 flex-1 flex-col">
        <div className="grid min-h-0 flex-1 grid-cols-1 @[820px]:grid-cols-[330px_1fr]">
        {/* Left: Priority-grouped task list */}
        <div className="flex min-h-0 flex-col border-b border-border @[820px]:border-b-0 @[820px]:border-r bg-sidebar/30">
          <div className="border-b border-border p-3">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-muted-foreground" />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索任务 ID 或标题…"
                className="h-7.5 pl-8 text-xs"
              />
            </div>
          </div>

          <div className="flex-1 overflow-y-auto p-3 space-y-4">
            {loading && activeTasks.length === 0 && archivedTasks.length === 0 ? (
              <div className="flex items-center justify-center py-10 text-xs text-muted-foreground">
                <Loader2 className="mr-2 h-4 w-4 animate-spin" /> 加载任务中…
              </div>
            ) : (
              <>
                {/* Group 1: 30-second Decision Area */}
                {attentionTasks.length > 0 && (
                  <section className="space-y-2">
                    <div className="flex items-center justify-between px-1 text-[11px] font-medium text-amber-700 dark:text-amber-400">
                      <span>⚠️ 30 秒决策区（{attentionTasks.length}）</span>
                    </div>
                    <div className="space-y-2">{attentionTasks.map(renderAttentionCard)}</div>
                  </section>
                )}

                {/* Group 2: In-progress / Waiting */}
                <section className="space-y-2">
                  <div className="flex items-center gap-1.5 px-1 text-[11px] font-medium text-muted-foreground">
                    <Clock className="h-3 w-3" />
                    <span>进行中 / 等待中（{steadyTasks.length}）</span>
                  </div>
                  {steadyTasks.length === 0 && attentionTasks.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-border px-3 py-6 text-center text-xs text-muted-foreground">
                      当前工位暂无活跃长程任务。可在对话中直接发起复杂多步任务。
                    </div>
                  ) : (
                    <div className="space-y-2">{steadyTasks.map(renderStandardCard)}</div>
                  )}
                </section>

                {/* Group 3: Archived (collapsible) */}
                <section className="space-y-2">
                  <button
                    type="button"
                    onClick={() => setShowArchived((v) => !v)}
                    className="flex w-full items-center justify-between rounded-md px-1 py-1 text-[11px] font-medium text-muted-foreground hover:text-foreground cursor-pointer"
                  >
                    <span className="flex items-center gap-1.5">
                      {showArchived ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                      <Archive className="h-3 w-3" />
                      已归档（{archivedTotal}）
                    </span>
                  </button>
                  {showArchived && (
                    <div className="space-y-2">
                      {visibleArchived.length === 0 ? (
                        <div className="px-2 py-3 text-[11px] text-muted-foreground">暂无归档任务。</div>
                      ) : (
                        <>
                          {visibleArchived.map(renderStandardCard)}
                          {archivedHasMore && (
                            <Button size="sm" variant="outline" className="w-full" onClick={() => void loadMoreArchived()}>
                              加载更多归档
                            </Button>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </section>
              </>
            )}
          </div>
        </div>

        {/* Right: Task Detail Workbench */}
        <div className="min-h-0 flex-1 bg-background">
          {selectedTaskId ? (
            <TaskDetailPanel
              key={`${desk}:${selectedTaskId}`}
              desk={desk}
              taskId={selectedTaskId}
              activeConversationId={activeConversationId}
              refreshToken={refreshToken + detailTick}
              onMutated={() => {
                void loadTasks();
                onTasksChanged?.();
              }}
              onInspectRunLog={onInspectRunLog}
              onInspectJobLog={onInspectJobLog}
              onOpenMarkdownPreview={onOpenMarkdownPreview}
            />
          ) : (
            <div className="flex h-full flex-col items-center justify-center gap-2 p-8 text-center text-xs text-muted-foreground">
              <CheckCircle2 className="h-7 w-7 opacity-40" />
              <p>选择左侧任务即可查看契约、Work Items、实验曲线与只读 Git Diff。</p>
            </div>
          )}
        </div>
        </div>
      </div>
    </div>
  );
}
