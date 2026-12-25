import {
  AlertTriangle,
  CalendarClock,
  Check,
  Copy,
  History,
  Loader2,
  PanelLeft,
  RefreshCw,
  Trash2,
  Webhook,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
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
import type { EventHistoryRecord, EventItem } from "@/lib/review-types";
import { cn, formatLocalTimestampShort } from "@/lib/utils";

interface EventsTriggersViewProps {
  desk: string;
  refreshToken: number;
  leftOpen?: boolean;
  onToggleLeft?: () => void;
}

export function EventsTriggersView({ desk, refreshToken, leftOpen, onToggleLeft }: EventsTriggersViewProps) {
  const [events, setEvents] = useState<EventItem[]>([]);
  const [history, setHistory] = useState<EventHistoryRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [copiedCurl, setCopiedCurl] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [evRes, histRes] = await Promise.all([
        api.listEvents(desk),
        api.getEventHistory(desk, { limit: 100 }),
      ]);
      setEvents(evRes.events);
      setHistory(histRes.records);
      setSelectedName((prev) => {
        if (prev && evRes.events.some((e) => e.name === prev)) return prev;
        return evRes.events[0]?.name ?? null;
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "加载事件与触发器失败");
    } finally {
      setLoading(false);
    }
  }, [desk]);

  useEffect(() => {
    setSelectedName(null);
    setEvents([]);
    setHistory([]);
  }, [desk]);

  useEffect(() => {
    void loadAll();
  }, [loadAll, refreshToken]);

  const selected = events.find((e) => e.name === selectedName) ?? null;
  const visibleHistory = selected ? history.filter((h) => h.eventName === selected.name) : history;

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await api.deleteEvent(desk, deleteTarget);
      toast.success(`已删除事件「${deleteTarget}」`);
      setDeleteTarget(null);
      await loadAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "删除事件失败");
    } finally {
      setDeleting(false);
    }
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
          <CalendarClock className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="truncate text-[13.5px] font-medium text-foreground">定时事件与入站触发器</span>
          <Badge variant="outline" className="hidden sm:inline-flex">工位 {desk}</Badge>
          <Badge variant="secondary">{events.length} 项</Badge>
        </div>
        <Button size="sm" variant="ghost" onClick={() => void loadAll()} disabled={loading}>
          <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} /> 刷新
        </Button>
      </div>

      <div className="@container flex min-h-0 flex-1 flex-col">
        <div className="grid min-h-0 flex-1 grid-cols-1 @[760px]:grid-cols-[270px_1fr]">
        {/* Left list */}
        <div className="overflow-y-auto border-b border-border @[760px]:border-b-0 @[760px]:border-r bg-sidebar/30 p-3 space-y-1.5">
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
                onClick={() => setSelectedName(ev.name)}
                className={cn(
                  "w-full rounded-xl border px-3 py-2.5 text-left text-xs transition-colors cursor-pointer space-y-1",
                  selectedName === ev.name ? "border-ring bg-accent/70" : "border-border/70 bg-card hover:bg-accent/45",
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 truncate font-mono font-medium text-foreground">
                    {ev.type === "trigger" ? (
                      <Webhook className="h-3.5 w-3.5 shrink-0 text-blue-500" />
                    ) : (
                      <CalendarClock className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    )}
                    <span className="truncate">{ev.name}</span>
                  </span>
                  <Badge variant={ev.valid ? (ev.type === "trigger" ? "info" : "secondary") : "destructive"}>
                    {ev.type}
                  </Badge>
                </div>
                <div className="truncate text-[11px] text-muted-foreground">
                  {ev.valid ? (ev.schedule ?? ev.at ?? ev.trigger?.endpointPath ?? "") : ev.error}
                </div>
                <div className="flex items-center gap-1.5">
                  {ev.payloadKind === "task" && <Badge variant="outline" className="text-[10px]">任务模板</Badge>}
                  {!ev.channelBound && ev.valid && <Badge variant="warning" className="text-[10px]">频道未绑定</Badge>}
                  {ev.hasRecentError && <Badge variant="destructive" className="text-[10px]">近期失败</Badge>}
                </div>
              </button>
            ))
          )}
        </div>

        {/* Right detail & history */}
        <div className="overflow-y-auto p-5 space-y-5">
          {selected ? (
            <div className="max-w-3xl space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border pb-3">
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <h3 className="font-mono text-sm font-medium text-foreground">{selected.name}</h3>
                    <Badge variant={selected.type === "trigger" ? "info" : "secondary"}>{selected.type}</Badge>
                    {selected.payloadKind && <Badge variant="outline">负载：{selected.payloadKind}</Badge>}
                  </div>
                  <div className="text-[11.5px] text-muted-foreground">
                    投递频道：{selected.channelLabel ?? selected.channelId ?? "—"}
                    {selected.nextRunAt ? ` · 下次预计 ${selected.nextRunAt}` : ""}
                  </div>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                  onClick={() => setDeleteTarget(selected.name)}
                >
                  <Trash2 className="h-3.5 w-3.5" /> 删除事件
                </Button>
              </div>

              {!selected.valid && (
                <div className="flex items-center gap-2 rounded-lg border border-destructive/35 bg-destructive/8 p-3 text-xs text-destructive">
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                  <span>{selected.error}</span>
                </div>
              )}

              {/* Trigger webhook card (strictly redacted — never exposes secret env value) */}
              {selected.trigger && (
                <div className="rounded-xl border border-border bg-card p-4 space-y-3 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-foreground">入站 Webhook 接入信息（脱敏）</span>
                    <Badge variant="info">{selected.trigger.auth}</Badge>
                  </div>

                  <div className="grid grid-cols-1 gap-2 @[520px]:grid-cols-2">
                    <div className="rounded-md bg-secondary/40 px-3 py-2 min-w-0">
                      <div className="text-[10.5px] text-muted-foreground">端点路径</div>
                      <div className="mt-0.5 overflow-x-auto whitespace-nowrap font-mono text-foreground">
                        {selected.trigger.endpointPath}
                      </div>
                    </div>
                    <div className="rounded-md bg-secondary/40 px-3 py-2 min-w-0">
                      <div className="text-[10.5px] text-muted-foreground">防重放 / 冷却</div>
                      <div className="mt-0.5 font-mono text-foreground">
                        去重 {selected.trigger.dedupeWindowSec}s · 冷却 {selected.trigger.cooldownSec}s
                      </div>
                    </div>
                    {selected.trigger.secretEnv && (
                      <div className="rounded-md bg-secondary/40 px-3 py-2 @[520px]:col-span-2 flex flex-wrap items-center justify-between gap-2 min-w-0">
                        <div className="min-w-0">
                          <div className="text-[10.5px] text-muted-foreground">HMAC 签名密钥环境变量（仅展示变量名）</div>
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
                      <span className="text-[11px] text-muted-foreground">脱敏 curl 调试命令</span>
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-6 text-[11px]"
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
                    <pre className="overflow-x-auto rounded-lg border border-border bg-background p-3 font-mono text-[11px] leading-relaxed">
                      {selected.trigger.curlSnippet}
                    </pre>
                  </div>
                </div>
              )}

              {selected.payloadPreview && (
                <div className="rounded-xl border border-border bg-card p-3.5 text-xs space-y-1">
                  <div className="text-[11px] text-muted-foreground">触发负载内容</div>
                  <div className="text-foreground whitespace-pre-wrap">{selected.payloadPreview}</div>
                  {selected.preActionCommand && (
                    <div className="pt-2 text-[11px] text-muted-foreground">
                      preAction：<code className="font-mono text-foreground">{selected.preActionCommand}</code>
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="text-xs text-muted-foreground">选择左侧事件查看详情与触发历史。</div>
          )}

          {/* Execution history */}
          <div className="max-w-3xl space-y-2.5">
            <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
              <History className="h-3.5 w-3.5 text-muted-foreground" />
              <span>执行历史{selected ? ` · ${selected.name}` : ""}（{visibleHistory.length}）</span>
            </div>
            {visibleHistory.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border py-6 text-center text-xs text-muted-foreground">
                暂无执行记录。
              </div>
            ) : (
              <div className="space-y-1.5">
                {visibleHistory.map((rec, idx) => (
                  <div
                    key={`${rec.ts}-${rec.eventName}-${idx}`}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2 text-xs"
                  >
                    <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                      <Badge
                        variant={
                          rec.result === "ok" ? "success" : rec.result === "error" ? "destructive" : "warning"
                        }
                      >
                        {rec.action}
                      </Badge>
                      <span className="font-mono text-[11px] text-foreground">{rec.eventName}</span>
                      {rec.reason && <span className="truncate text-[11px] text-muted-foreground">{rec.reason}</span>}
                    </div>
                    <span
                      className="shrink-0 font-mono text-[10.5px] tabular-nums text-muted-foreground"
                      title={rec.ts}
                    >
                      {formatLocalTimestampShort(rec.ts)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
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
