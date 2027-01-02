import {
  AlertTriangle,
  ArrowLeft,
  CalendarClock,
  Check,
  Copy,
  History,
  Loader2,
  Play,
  RefreshCw,
  Trash2,
  Webhook,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { ViewHeader } from "@/components/layout/ViewHeader";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { api } from "@/lib/api-client";
import {
  eventActionLabelZh,
  eventPayloadKindLabelZh,
  eventTypeLabelZh,
  formatApiErrorZh,
  formatCronScheduleZh,
  formatDurationZh,
  formatEventReasonZh,
  isEventLifecycleAction,
  stripWrappingBackticks,
} from "@/lib/labels";
import type { EventHistoryRecord, EventItem } from "@/lib/review-types";
import { useSplitPane } from "@/lib/use-split-pane";
import { cn, formatLocalDateTime, formatLocalTimestampShort } from "@/lib/utils";
import type { WsConnectionState } from "@/lib/ws-client";

interface EventsTriggersViewProps {
  desk: string;
  refreshToken: number;
  wsState?: WsConnectionState;
  leftOpen?: boolean;
  onToggleLeft?: () => void;
  rightOpen?: boolean;
  onToggleRight?: () => void;
}

export function EventsTriggersView({
  desk,
  refreshToken,
  wsState,
  leftOpen,
  onToggleLeft,
  rightOpen,
  onToggleRight,
}: EventsTriggersViewProps) {
  const [events, setEvents] = useState<EventItem[]>([]);
  const [history, setHistory] = useState<EventHistoryRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [copiedCurl, setCopiedCurl] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [triggering, setTriggering] = useState(false);
  const [showLifecycle, setShowLifecycle] = useState(false);
  const pane = useSplitPane(760);

  const loadAbortRef = useRef<AbortController | null>(null);

  const loadAll = useCallback(async () => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    setLoading(true);
    try {
      const [evRes, histRes] = await Promise.all([
        api.listEvents(desk, controller.signal),
        api.getEventHistory(desk, { limit: 100 }, controller.signal),
      ]);
      if (controller.signal.aborted) return;
      setEvents(evRes.events);
      setHistory(histRes.records);
      setSelectedName((prev) => {
        if (prev && evRes.events.some((e) => e.name === prev)) return prev;
        return evRes.events[0]?.name ?? null;
      });
    } catch (err) {
      if (controller.signal.aborted) return;
      toast.error(formatApiErrorZh(err, "加载事件与触发器失败"));
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [desk]);

  useEffect(() => () => loadAbortRef.current?.abort(), []);

  useEffect(() => {
    setSelectedName(null);
    setEvents([]);
    setHistory([]);
  }, [desk]);

  useEffect(() => {
    void loadAll();
  }, [loadAll, refreshToken]);

  const selected = events.find((e) => e.name === selectedName) ?? null;
  const scopedHistory = selected ? history.filter((h) => h.eventName === selected.name) : history;
  const visibleHistory = showLifecycle ? scopedHistory : scopedHistory.filter((h) => !isEventLifecycleAction(h.action));
  const hiddenLifecycleCount =
    scopedHistory.length - scopedHistory.filter((h) => !isEventLifecycleAction(h.action)).length;

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await api.deleteEvent(desk, deleteTarget);
      toast.success(`已删除事件「${deleteTarget}」`);
      setDeleteTarget(null);
      await loadAll();
    } catch (err) {
      toast.error(formatApiErrorZh(err, "删除事件失败"));
    } finally {
      setDeleting(false);
    }
  };

  const handleTriggerNow = async (name: string) => {
    if (triggering) return;
    setTriggering(true);
    try {
      const res = await api.triggerEvent(desk, name);
      toast.success(
        res.kind === "task" && res.taskId
          ? `已立即触发事件「${name}」，并创建任务 ${res.taskId}`
          : `已立即触发事件「${name}」`,
      );
      await loadAll();
    } catch (err) {
      toast.error(formatApiErrorZh(err, "手动触发事件失败"));
    } finally {
      setTriggering(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <ViewHeader
        title="事件与触发器"
        desk={desk}
        wsState={wsState}
        leftOpen={leftOpen}
        onToggleLeft={onToggleLeft}
        rightOpen={rightOpen}
        onToggleRight={onToggleRight}
        status={<Badge variant="secondary">{events.length} 项</Badge>}
      >
        <Button
          size="icon"
          variant="ghost"
          aria-label="刷新"
          title="刷新"
          onClick={() => void loadAll()}
          disabled={loading}
        >
          <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
        </Button>
      </ViewHeader>

      <div ref={pane.paneRef} className="flex min-h-0 flex-1">
        {/* Left list */}
        <div
          className={cn(
            "min-w-0 w-full overflow-y-auto bg-background p-3 space-y-1.5",
            pane.split || !pane.detailOpen || !selectedName ? "block" : "hidden",
            pane.split ? "w-[296px] shrink-0 border-r border-border" : "flex-1",
          )}
        >
          {loading && events.length === 0 ? (
            <div className="flex items-center justify-center py-8 text-xs text-muted-foreground">
              <Loader2 className="mr-2 h-4 w-4 animate-spin" /> 加载事件中…
            </div>
          ) : events.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border px-3 py-8 text-center text-xs text-muted-foreground">
              当前工位暂无定时事件或 Webhook 触发器。在对话中说明定时计划或告警接入需求即可创建。
            </div>
          ) : (
            events.map((ev) => (
              <button
                key={ev.name}
                type="button"
                onClick={() => {
                  setSelectedName(ev.name);
                  pane.openDetail();
                }}
                className={cn(
                  "w-full rounded-md px-3 py-3 text-left text-sm transition-colors cursor-pointer space-y-1",
                  pane.split && selectedName === ev.name ? "bg-accent/70" : "hover:bg-secondary",
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-1.5 font-mono font-medium text-foreground">
                    {ev.type === "trigger" ? (
                      <Webhook className="h-3.5 w-3.5 shrink-0 text-info" />
                    ) : (
                      <CalendarClock className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    )}
                    <span className="truncate" title={ev.name}>
                      {ev.name}
                    </span>
                  </span>
                  <Badge variant={ev.valid ? (ev.type === "trigger" ? "info" : "secondary") : "destructive"}>
                    {eventTypeLabelZh(ev.type, true)}
                  </Badge>
                </div>
                <div
                  className="truncate text-xs text-muted-foreground"
                  title={ev.valid ? (ev.schedule ?? ev.at ?? ev.trigger?.endpointPath ?? undefined) : ev.error}
                >
                  {ev.valid
                    ? ((ev.schedule ? formatCronScheduleZh(ev.schedule) : undefined) ??
                      ev.at ??
                      ev.trigger?.endpointPath ??
                      "")
                    : ev.error}
                </div>
                <div className="flex items-center gap-1.5">
                  {ev.payloadKind === "task" && (
                    <Badge variant="outline" className="text-xs">
                      任务模板
                    </Badge>
                  )}
                  {!ev.channelBound && ev.valid && (
                    <Badge variant="warning" className="text-xs">
                      频道未绑定
                    </Badge>
                  )}
                  {ev.hasRecentError && (
                    <Badge variant="destructive" className="text-xs">
                      近期失败
                    </Badge>
                  )}
                </div>
              </button>
            ))
          )}
        </div>

        {/* Right detail & history */}
        <div
          className={cn(
            "min-h-0 min-w-0 flex-1 overflow-y-auto p-5 space-y-5",
            pane.split || (pane.detailOpen && selectedName) ? "block" : "hidden",
          )}
        >
          {!pane.split && (
            <Button variant="ghost" size="sm" className="-ml-2 -mt-1" onClick={() => pane.setDetailOpen(false)}>
              <ArrowLeft className="size-4" /> 返回事件列表
            </Button>
          )}
          {selected ? (
            <div className="max-w-3xl space-y-4">
              <div className="flex items-start justify-between gap-2 border-b border-border pb-3">
                <div className="min-w-0 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="break-all font-mono text-base font-medium text-foreground">{selected.name}</h3>
                    <Badge variant={selected.type === "trigger" ? "info" : "secondary"}>
                      {eventTypeLabelZh(selected.type)}
                    </Badge>
                    {selected.payloadKind && (
                      <Badge variant="outline">{eventPayloadKindLabelZh(selected.payloadKind)}</Badge>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                    <span className="inline-flex min-w-0 items-center gap-1.5">
                      <span className="shrink-0 whitespace-nowrap">投递频道</span>
                      <code className="truncate rounded bg-secondary px-1.5 py-0.5 font-mono text-xs text-foreground">
                        {stripWrappingBackticks(selected.channelLabel ?? selected.channelId ?? "—")}
                      </code>
                    </span>
                    {selected.schedule && (
                      <span className="tabular-nums" title={selected.schedule}>
                        周期 {formatCronScheduleZh(selected.schedule)}{" "}
                        <code className="font-mono text-xs text-foreground">({selected.schedule})</code>
                      </span>
                    )}
                    {selected.nextRunAt && (
                      <span title={selected.nextRunAt} className="tabular-nums">
                        下次预计 {formatLocalDateTime(selected.nextRunAt)}
                      </span>
                    )}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!selected.valid || triggering}
                    onClick={() => void handleTriggerNow(selected.name)}
                  >
                    {triggering ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                    立即触发测试
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="shrink-0 text-destructive hover:bg-destructive/10 hover:text-destructive"
                    onClick={() => setDeleteTarget(selected.name)}
                  >
                    <Trash2 className="h-3.5 w-3.5" /> 删除事件
                  </Button>
                </div>
              </div>

              {!selected.valid && (
                <div className="flex items-center gap-2 rounded-lg border border-destructive/35 bg-destructive/8 p-3 text-xs text-destructive">
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                  <span>{selected.error}</span>
                </div>
              )}

              {/* Trigger webhook card (strictly redacted — never exposes secret env value) */}
              {selected.trigger && (
                <div className="space-y-3 text-ui">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-foreground">入站 Webhook 接入信息（脱敏）</span>
                    <Badge variant="info">{selected.trigger.auth}</Badge>
                  </div>

                  <div className="grid grid-cols-1 gap-2 @[520px]:grid-cols-2">
                    <div className="rounded-md bg-secondary/40 px-3 py-2 min-w-0">
                      <div className="text-xs text-muted-foreground">端点路径</div>
                      <div className="mt-0.5 overflow-x-auto whitespace-nowrap font-mono text-foreground">
                        {selected.trigger.endpointPath}
                      </div>
                    </div>
                    <div className="rounded-md bg-secondary/40 px-3 py-2 min-w-0">
                      <div className="text-xs text-muted-foreground">防重放 / 冷却</div>
                      <div className="mt-0.5 font-mono text-foreground">
                        去重 {selected.trigger.dedupeWindowSec}s · 冷却 {selected.trigger.cooldownSec}s
                      </div>
                    </div>
                    {selected.trigger.secretEnv && (
                      <div className="rounded-md bg-secondary/40 px-3 py-2 @[520px]:col-span-2 flex flex-wrap items-center justify-between gap-2 min-w-0">
                        <div className="min-w-0">
                          <div className="text-xs text-muted-foreground">HMAC 签名密钥环境变量（仅展示变量名）</div>
                          <div className="mt-0.5 font-mono text-foreground break-all">
                            {selected.trigger.secretEnv} · Header: {selected.trigger.signatureHeader}
                          </div>
                        </div>
                        <Badge variant={selected.trigger.secretConfigured ? "success" : "warning"}>
                          {selected.trigger.secretConfigured ? "环境变量已设置" : "未检测到环境变量"}
                        </Badge>
                      </div>
                    )}
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="text-xs text-muted-foreground">脱敏 curl 调试命令</span>
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-6 text-xs"
                        onClick={() => {
                          void navigator.clipboard.writeText(selected.trigger!.curlSnippet).then(() => {
                            setCopiedCurl(true);
                            toast.success("已复制脱敏 curl 命令");
                            setTimeout(() => setCopiedCurl(false), 1500);
                          });
                        }}
                      >
                        {copiedCurl ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
                        复制 curl
                      </Button>
                    </div>
                    <pre className="overflow-x-auto rounded-lg bg-secondary p-3 font-mono text-ui leading-relaxed">
                      {selected.trigger.curlSnippet}
                    </pre>
                  </div>
                </div>
              )}

              {selected.payloadPreview && (
                <div className="border-b py-4 text-sm space-y-1">
                  <div className="text-xs text-muted-foreground">触发内容</div>
                  <div className="text-foreground whitespace-pre-wrap [overflow-wrap:anywhere]">
                    {selected.payloadPreview}
                  </div>
                  {selected.preActionCommand && (
                    <div className="pt-2 text-xs text-muted-foreground">
                      preAction：<code className="font-mono text-foreground">{selected.preActionCommand}</code>
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="text-xs text-muted-foreground">
              {events.length === 0
                ? "当前工位暂无定时事件或入站触发器。可在对话中让助手创建定时提醒或 Webhook 触发器。"
                : "选择左侧事件查看详情与触发历史。"}
            </div>
          )}

          {/* Execution history */}
          <div className="max-w-3xl space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-1.5 font-medium text-foreground">
                <History className="h-3.5 w-3.5 text-muted-foreground" />
                <span>
                  执行历史{selected ? ` · ${selected.name}` : ""}（{visibleHistory.length}）
                </span>
              </div>
              {hiddenLifecycleCount > 0 && (
                <button
                  type="button"
                  onClick={() => setShowLifecycle((v) => !v)}
                  className="inline-flex min-h-8 items-center rounded-md bg-secondary px-2.5 text-xs text-muted-foreground hover:text-foreground cursor-pointer sm:min-h-0 sm:px-2 sm:py-1"
                >
                  {showLifecycle ? "仅看触发记录" : `显示系统排程记录（+${hiddenLifecycleCount}）`}
                </button>
              )}
            </div>
            {visibleHistory.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-xs text-muted-foreground space-y-2">
                <p>
                  {hiddenLifecycleCount > 0
                    ? `暂无实际触发记录（已隐藏 ${hiddenLifecycleCount} 条服务加载/排程日志）。`
                    : "暂无执行记录。"}
                </p>
                {hiddenLifecycleCount > 0 && !showLifecycle && (
                  <Button size="sm" variant="outline" onClick={() => setShowLifecycle(true)}>
                    显示系统排程记录
                  </Button>
                )}
              </div>
            ) : (
              <div className="space-y-1.5">
                {visibleHistory.map((rec, idx) => (
                  <div
                    key={`${rec.ts}-${rec.eventName}-${idx}`}
                    className="flex items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2 text-xs"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <Badge
                        variant={
                          rec.result === "ok"
                            ? isEventLifecycleAction(rec.action)
                              ? "secondary"
                              : "success"
                            : rec.result === "error"
                              ? "destructive"
                              : "warning"
                        }
                      >
                        {eventActionLabelZh(rec.action)}
                      </Badge>
                      {!selected && <span className="truncate font-mono text-xs text-foreground">{rec.eventName}</span>}
                      <span className="truncate text-xs text-muted-foreground">
                        {rec.reason
                          ? formatEventReasonZh(rec.reason)
                          : rec.result === "ok"
                            ? "已按计划投递"
                            : "执行异常"}
                      </span>
                      {rec.preAction &&
                        (rec.preAction.exitCode !== undefined || rec.preAction.durationMs !== undefined) && (
                          <Badge variant="outline" className="shrink-0 font-mono text-[11px] tabular-nums">
                            preAction
                            {rec.preAction.exitCode !== undefined && rec.preAction.exitCode !== null
                              ? ` 退出码 ${rec.preAction.exitCode}`
                              : ""}
                            {rec.preAction.durationMs !== undefined
                              ? ` · ${
                                  rec.preAction.durationMs < 1000
                                    ? `${Math.round(rec.preAction.durationMs)}ms`
                                    : formatDurationZh(rec.preAction.durationMs)
                                }`
                              : ""}
                          </Badge>
                        )}
                    </div>
                    <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground" title={rec.ts}>
                      {formatLocalTimestampShort(rec.ts)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      <Dialog open={Boolean(deleteTarget)} onOpenChange={(open) => !open && setDeleteTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>确认删除事件「{deleteTarget}」？</DialogTitle>
            <DialogDescription>删除后该定时任务或 Webhook 触发器将立即停止调度。</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setDeleteTarget(null)}>
              取消
            </Button>
            <Button variant="destructive" disabled={deleting} onClick={() => void handleConfirmDelete()}>
              确认删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
