import {
  AlertTriangle,
  Archive,
  ArrowLeft,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Link2,
  Loader2,
  LoaderCircle,
  MessageCircleQuestion,
  Play,
  RefreshCw,
  Search,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { ViewHeader } from "@/components/layout/ViewHeader";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SelectMenu } from "@/components/ui/select-menu";
import { api } from "@/lib/api-client";
import { formatApiErrorZh, formatTaskMessageOutcomeZh } from "@/lib/labels";
import type { TaskMode, TaskSummary } from "@/lib/review-types";
import { cn, formatLocalDateTime, formatUsd } from "@/lib/utils";
import type { WsConnectionState } from "@/lib/ws-client";
import { TaskDetailPanel, taskModeLabelZh, taskStateLabelZh } from "./TaskDetailPanel";

interface TasksViewProps {
  desk: string;
  activeConversationId: string | null;
  selectedTaskId?: string | null;
  onSelectTaskId?: (taskId: string | null, mode?: "push" | "replace") => void;
  refreshToken: number;
  wsState?: WsConnectionState;
  leftOpen?: boolean;
  onToggleLeft?: () => void;
  rightOpen?: boolean;
  onToggleRight?: () => void;
  onInspectRunLog: (runId: string) => void;
  onInspectJobLog: (jobId: string) => void;
  onOpenMarkdownPreview: (scope: "cwd" | "desk", path: string) => void;
  onTasksChanged?: () => void;
}

export function TasksView({
  desk,
  activeConversationId,
  selectedTaskId: controlledTaskId,
  onSelectTaskId,
  refreshToken,
  wsState,
  leftOpen,
  onToggleLeft,
  rightOpen,
  onToggleRight,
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
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(controlledTaskId ?? null);
  const onSelectTaskIdRef = useRef(onSelectTaskId);
  onSelectTaskIdRef.current = onSelectTaskId;
  // Docking a preview can leave a narrow task pane even on a large desktop.
  // Render a single reply form and keep its draft when switching layouts.
  const pane = useRef<HTMLDivElement>(null);
  const [split, setSplit] = useState(false);
  const [detailOpen, setDetailOpen] = useState(Boolean(controlledTaskId));
  useLayoutEffect(() => {
    const target = pane.current;
    if (!target) return;
    const resize = () => setSplit(target.clientWidth >= 820);
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(target);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (controlledTaskId === undefined) return;
    setSelectedTaskId(controlledTaskId);
    if (controlledTaskId) setDetailOpen(true);
  }, [controlledTaskId]);

  const selectTask = (id: string) => {
    setSelectedTaskId(id);
    setDetailOpen(true);
    onSelectTaskIdRef.current?.(id, "push");
  };
  const listVisible = split || !detailOpen || !selectedTaskId;
  const [inlineReplies, setInlineReplies] = useState<Record<string, string>>({});
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);
  const [detailTick, setDetailTick] = useState(0);

  const loadAbortRef = useRef<AbortController | null>(null);

  const loadTasks = useCallback(async () => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    setLoading(true);
    try {
      const res = await api.listTasks(
        desk,
        {
          status: "all",
          ...(modeFilter !== "all" ? { mode: modeFilter } : {}),
          limit: 30,
          offset: 0,
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setActiveTasks(res.active);
      setArchivedTasks(res.archived);
      setArchivedTotal(res.archivedTotal);
      setArchivedHasMore(res.archivedHasMore);
      setSelectedTaskId((prev) => {
        if (prev && res.active.some((t) => t.id === prev)) {
          return prev;
        }
        if (prev && res.archived.some((t) => t.id === prev)) {
          setShowArchived(true);
          return prev;
        }
        const fallback = res.active[0]?.id ?? res.archived[0]?.id ?? null;
        if (fallback !== prev) {
          onSelectTaskIdRef.current?.(fallback, "replace");
        }
        return fallback;
      });
    } catch (err) {
      if (controller.signal.aborted) return;
      toast.error(formatApiErrorZh(err, "加载任务列表失败"));
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [desk, modeFilter]);

  useEffect(() => () => loadAbortRef.current?.abort(), []);

  const prevDeskRef = useRef(desk);
  useEffect(() => {
    if (prevDeskRef.current === desk) return;
    prevDeskRef.current = desk;
    setSelectedTaskId(null);
    setDetailOpen(false);
    setInlineReplies({});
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
      toast.error(formatApiErrorZh(err, "加载更多归档任务失败"));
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
  const visibleArchived = useMemo(() => archivedTasks.filter(matchSearch), [archivedTasks, matchSearch]);

  const handleQuickAnswer = async (task: TaskSummary, adopt = false) => {
    const answer = (inlineReplies[task.id] ?? "").trim();
    if (!answer) return;
    setBusyTaskId(task.id);
    try {
      const res = await api.messageTask(desk, task.id, {
        text: answer,
        ...(activeConversationId ? { conversationId: activeConversationId } : {}),
        ...(adopt && activeConversationId ? { adopt: true } : {}),
      });
      setInlineReplies((prev) => ({ ...prev, [task.id]: "" }));
      const feedback = formatTaskMessageOutcomeZh(res.outcome);
      if (feedback.level === "warning") toast.warning(feedback.message);
      else toast.success(feedback.message);
      await loadTasks();
      setDetailTick((n) => n + 1);
      onTasksChanged?.();
    } catch (err) {
      toast.error(formatApiErrorZh(err, "回复失败"));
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
      toast.error(formatApiErrorZh(err, "恢复失败"));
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
      toast.error(formatApiErrorZh(err, "接管失败"));
    } finally {
      setBusyTaskId(null);
    }
  };

  const renderQuestion = (task: TaskSummary) => {
    if (task.waiting?.kind !== "user") return null;
    const canAdoptOnReply = Boolean(task.frozen && activeConversationId);
    return (
      <form
        data-testid={`task-decision-card-${task.id}`}
        className="space-y-3 rounded-lg bg-attention p-4 text-sm"
        onSubmit={(e) => {
          e.preventDefault();
          void handleQuickAnswer(task, canAdoptOnReply);
        }}
      >
        <div className="flex items-center gap-2 font-medium text-warning">
          <MessageCircleQuestion className="size-4" />
          等你回复
        </div>
        <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{task.waiting.question}</p>
        {task.frozen && (
          <p className="text-xs text-warning">
            {canAdoptOnReply
              ? "原汇报频道已失效，发送回复将同时接管到当前 Web 会话并唤醒任务。"
              : "原汇报频道已失效，回复会先记下；请先在左侧选择或新建当前工位的对话并接管后才会继续推进。"}
          </p>
        )}
        <div className="flex items-center gap-1 rounded-md border bg-field p-1 focus-within:border-ring">
          <Input
            value={inlineReplies[task.id] ?? ""}
            onChange={(e) => setInlineReplies((prev) => ({ ...prev, [task.id]: e.target.value }))}
            placeholder="输入答复…"
            aria-label={`回复${task.title}`}
            className="h-8 flex-1 border-0 bg-transparent focus-visible:ring-0"
          />
          <Button
            type="submit"
            size="sm"
            className="disabled:bg-accent disabled:text-muted-foreground disabled:opacity-100"
            disabled={busyTaskId === task.id || !inlineReplies[task.id]?.trim()}
          >
            {canAdoptOnReply ? "回复并接管" : "回复"}
          </Button>
        </div>
      </form>
    );
  };

  const renderAttentionCard = (task: TaskSummary) => {
    const selected = task.id === selectedTaskId && split;
    const isBusy = busyTaskId === task.id;
    const ask = task.waiting?.kind === "user";
    return (
      <div key={task.id} data-testid={ask ? undefined : `task-decision-card-${task.id}`} className="space-y-2">
        <button
          type="button"
          aria-current={selected}
          onClick={() => selectTask(task.id)}
          className={cn("w-full rounded-md p-3 text-left text-sm hover:bg-secondary", selected && "bg-secondary")}
        >
          <span className="flex items-center gap-2 font-medium">
            {ask ? (
              <MessageCircleQuestion className="size-4 shrink-0 text-warning" />
            ) : (
              <AlertTriangle className="size-4 shrink-0 text-warning" />
            )}
            <span className="min-w-0 flex-1 truncate">{task.title}</span>
            {!ask && (
              <Badge variant={task.attention === "stalled" ? "destructive" : "warning"}>
                {task.attention === "paused" ? "已暂停" : task.attention === "frozen" ? "频道解绑" : "委派卡顿"}
              </Badge>
            )}
          </span>
          <span className="mt-1 block pl-6 text-xs tabular-nums text-muted-foreground">
            {task.items && (
              <>
                工作项 {task.items.done}/{task.items.total} ·{" "}
              </>
            )}
            {task.usage.steps}/{task.budget.steps} 步 · {formatUsd(task.usage.usd)}
          </span>
        </button>
        {listVisible && !selected && renderQuestion(task)}
        {!selected && task.state === "paused" && (
          <div className="space-y-2 px-3">
            {task.paused?.reason && <p className="text-ui text-muted-foreground">{task.paused.reason}</p>}
            <div className="inline-flex flex-wrap items-center gap-1.5">
              <Button
                size="sm"
                variant="secondary"
                className="h-7 text-xs"
                disabled={isBusy}
                onClick={() => void handleQuickResume(task, { addSteps: 10 })}
              >
                <Play className="h-3 w-3" /> +10 步恢复
              </Button>
              <Button
                size="sm"
                variant="secondary"
                className="h-7 text-xs"
                disabled={isBusy}
                onClick={() => void handleQuickResume(task, { addUsd: 2 })}
              >
                +$2 恢复
              </Button>
              <Button
                size="sm"
                variant="outline"
                className="h-7 text-xs"
                disabled={isBusy}
                onClick={() => void handleQuickResume(task, {})}
              >
                直接恢复
              </Button>
            </div>
          </div>
        )}

        {!selected && task.frozen && task.state !== "paused" && task.waiting?.kind !== "user" && (
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">原汇报频道已解绑或不可达</span>
            <Button size="sm" className="h-7 text-xs" disabled={isBusy} onClick={() => void handleQuickAdopt(task)}>
              <Link2 className="h-3 w-3" /> 接管到当前 Web 会话
            </Button>
          </div>
        )}

        {task.attention === "stalled" && (
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-destructive">
              {task.latestStall
                ? `${task.latestStall.ref} 已静默 ${task.latestStall.silentMinutes} 分钟`
                : "关联委派长时间无输出"}
            </span>
            {task.pending.find((p) => p.stalled) && (
              <Button
                size="sm"
                variant="outline"
                className="h-7 text-xs"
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

  const archivedExpanded =
    showArchived ||
    Boolean(search.trim()) ||
    (modeFilter !== "all" && activeTasks.length === 0 && archivedTasks.length > 0);
  const totalTasksCount = activeTasks.length + archivedTasks.length;

  const renderStandardCard = (task: TaskSummary) => {
    const selected = split && task.id === selectedTaskId;
    const rawTime = task.closedAt ?? task.usage.startedAt;
    const compactTime = rawTime ? formatLocalDateTime(rawTime).slice(5) : "";
    return (
      <button
        key={task.id}
        type="button"
        onClick={() => selectTask(task.id)}
        aria-current={selected}
        className={cn(
          "w-full rounded-md p-3 text-left text-sm transition-colors hover:bg-secondary",
          selected && "bg-secondary",
        )}
      >
        <span className="flex items-center gap-2">
          {task.state === "running" ? (
            <LoaderCircle aria-label="执行中" className="size-4 shrink-0 animate-spin text-info" />
          ) : (
            <Badge variant={task.state === "completed" ? "success" : "outline"} className="shrink-0">
              {taskStateLabelZh(task.state, task.waiting?.kind)}
            </Badge>
          )}
          <span className="min-w-0 flex-1 truncate font-medium">{task.title}</span>
        </span>
        <span className="mt-1 flex items-center gap-2 text-xs tabular-nums text-muted-foreground">
          <span className="truncate">{task.step?.tool?.summary ?? taskModeLabelZh(task.mode)}</span>
          <span className="shrink-0">
            · {task.usage.steps}/{task.budget.steps} 步
          </span>
          {compactTime && (
            <span className="ml-auto shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
              {compactTime}
            </span>
          )}
        </span>
        <div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground/80">{task.id}</div>
        {task.optimize && task.optimize.incumbentScore !== undefined && (
          <div className="mt-0.5 font-mono text-xs text-emerald-700 dark:text-emerald-400">
            最优 {task.optimize.incumbentScore}（R{task.optimize.incumbentRound ?? 0} · 保留 {task.optimize.trials.kept}
            ）
          </div>
        )}
      </button>
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Top header */}
      <ViewHeader
        title="任务"
        desk={desk}
        wsState={wsState}
        leftOpen={leftOpen}
        onToggleLeft={onToggleLeft}
        rightOpen={rightOpen}
        onToggleRight={onToggleRight}
      >
        <SelectMenu
          ariaLabel="按任务模式筛选"
          value={modeFilter}
          onValueChange={(next) => setModeFilter(next)}
          align="end"
          className="border-transparent bg-transparent px-2 text-ui hover:bg-accent"
          options={[
            { value: "all" as const, label: "全部模式" },
            { value: "standard" as const, label: "标准任务" },
            { value: "optimize" as const, label: "指标优化" },
            { value: "compete" as const, label: "多路择优" },
            { value: "evolve" as const, label: "持续演进" },
          ]}
        />
        <Button
          aria-label="刷新任务"
          title="刷新任务"
          size="icon"
          variant="ghost"
          onClick={() => void loadTasks()}
          disabled={loading}
        >
          <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
        </Button>
      </ViewHeader>

      {/* Split Panorama + Detail */}
      <div ref={pane} className="flex min-h-0 flex-1">
        {/* Left: Priority-grouped task list */}
        <div
          className={cn(
            "min-h-0 min-w-0 w-full flex-col",
            listVisible ? "flex" : "hidden",
            split ? "w-[318px] shrink-0 border-r" : "flex-1",
          )}
        >
          <div className="border-b border-border/60 px-4 py-3">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-muted-foreground" />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索任务 ID 或标题…"
                className="h-9 pl-8 text-ui"
              />
            </div>
          </div>

          <div className="flex-1 overflow-y-auto p-3 space-y-5">
            {loading && activeTasks.length === 0 && archivedTasks.length === 0 ? (
              <div className="flex items-center justify-center py-10 text-xs text-muted-foreground">
                <Loader2 className="mr-2 h-4 w-4 animate-spin" /> 加载任务中…
              </div>
            ) : (
              <>
                {/* Group 1: 30-second Decision Area */}
                {attentionTasks.length > 0 && (
                  <section className="space-y-2">
                    <div className="flex items-center justify-between px-1 text-xs font-medium text-warning">
                      <span>需要处理 · {attentionTasks.length}</span>
                    </div>
                    <div className="space-y-3">{attentionTasks.map(renderAttentionCard)}</div>
                  </section>
                )}

                {/* Group 2: In-progress / Waiting */}
                <section className="space-y-2">
                  <div className="flex items-center gap-1.5 px-1 text-xs font-medium text-muted-foreground">
                    <Clock className="h-3 w-3" />
                    <span>进行中与等待中 · {steadyTasks.length}</span>
                  </div>
                  {steadyTasks.length === 0 && attentionTasks.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-border px-3 py-6 text-center text-xs text-muted-foreground text-balance">
                      当前工位暂无活跃长程任务，可在对话中直接发起复杂多步任务。
                    </div>
                  ) : (
                    <div className="space-y-0.5">{steadyTasks.map(renderStandardCard)}</div>
                  )}
                </section>

                {/* Group 3: Archived (collapsible) */}
                <section className="space-y-2">
                  <button
                    type="button"
                    onClick={() => setShowArchived((v) => !v)}
                    className="flex min-h-8 w-full items-center justify-between rounded-md px-1.5 py-1.5 text-xs font-medium text-muted-foreground hover:text-foreground cursor-pointer sm:min-h-0 sm:px-1 sm:py-1"
                  >
                    <span className="flex items-center gap-1.5">
                      {archivedExpanded ? (
                        <ChevronDown className="h-3.5 w-3.5" />
                      ) : (
                        <ChevronRight className="h-3.5 w-3.5" />
                      )}
                      <Archive className="h-3 w-3" />
                      已归档（{archivedTotal}）
                    </span>
                  </button>
                  {archivedExpanded && (
                    <div className="space-y-2">
                      {visibleArchived.length === 0 ? (
                        <div className="px-2 py-3 text-xs text-muted-foreground">暂无归档任务。</div>
                      ) : (
                        <>
                          {visibleArchived.map(renderStandardCard)}
                          {archivedHasMore && (
                            <Button
                              size="sm"
                              variant="outline"
                              className="w-full"
                              onClick={() => void loadMoreArchived()}
                            >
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
        <div className={cn("min-h-0 min-w-0 flex-1 flex-col", split || !listVisible ? "flex" : "hidden")}>
          {!split && (
            <Button variant="ghost" size="sm" className="m-1 self-start" onClick={() => setDetailOpen(false)}>
              <ArrowLeft className="size-4" />
              任务列表
            </Button>
          )}
          {selectedTaskId && (split || !listVisible) ? (
            <TaskDetailPanel
              key={`${desk}:${selectedTaskId}`}
              desk={desk}
              taskId={selectedTaskId}
              renderQuestion={renderQuestion}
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
              <p>
                {totalTasksCount === 0
                  ? "当前工位暂无任务。在对话中发起复杂多步任务后，可在此跟踪进度与审阅改动。"
                  : "选择左侧任务即可查看任务说明、工作项、实验曲线与只读代码差异。"}
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
