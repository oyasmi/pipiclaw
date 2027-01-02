import {
  AlertTriangle,
  ArrowLeft,
  BookOpen,
  Brain,
  CalendarDays,
  CheckCircle2,
  ChevronRight,
  ExternalLink,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { MarkdownView } from "@/components/chat/MarkdownView";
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
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { api } from "@/lib/api-client";
import { formatApiErrorZh, memorySourceLabelZh, memoryTypeLabelZh } from "@/lib/labels";
import type { JournalDayResponse, MemoryDetailResponse, MemoryListResponse, MemoryType } from "@/lib/review-types";
import { useSplitPane } from "@/lib/use-split-pane";
import { cn, formatLocalDateTime } from "@/lib/utils";
import type { WsConnectionState } from "@/lib/ws-client";
import { EvolutionsTab } from "./EvolutionsTab";
import { MemoryEditorDialog } from "./MemoryEditorDialog";

interface MemoryJournalViewProps {
  desk: string;
  refreshToken: number;
  wsState?: WsConnectionState;
  leftOpen?: boolean;
  onToggleLeft?: () => void;
  rightOpen?: boolean;
  onToggleRight?: () => void;
  onOpenMarkdownPreview: (scope: "cwd" | "desk", path: string) => void;
}

const MEMORY_TYPES: Array<{ value: MemoryType | "all"; label: string }> = [
  { value: "all", label: "全部" },
  { value: "user", label: "用户偏好" },
  { value: "feedback", label: "行为反馈" },
  { value: "project", label: "项目事实" },
  { value: "reference", label: "参考指针" },
];

export function MemoryJournalView({
  desk,
  refreshToken,
  wsState,
  leftOpen,
  onToggleLeft,
  rightOpen,
  onToggleRight,
  onOpenMarkdownPreview,
}: MemoryJournalViewProps) {
  const [tab, setTab] = useState<"memory" | "journal" | "evolutions">("memory");
  const [localRefreshTick, setLocalRefreshTick] = useState(0);

  // Memory state
  const [memType, setMemType] = useState<MemoryType | "all">("all");
  const [memQuery, setMemQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [memList, setMemList] = useState<MemoryListResponse | null>(null);
  const [memLoading, setMemLoading] = useState(false);
  const [selectedMemName, setSelectedMemName] = useState<string | null>(null);
  const [memDetail, setMemDetail] = useState<MemoryDetailResponse | null>(null);
  const [forgetTarget, setForgetTarget] = useState<string | null>(null);
  const [forgetting, setForgetting] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingMemory, setEditingMemory] = useState<MemoryDetailResponse | null>(null);
  const [promoting, setPromoting] = useState(false);
  const [retryingReflect, setRetryingReflect] = useState(false);
  const memReqSeqRef = useRef(0);

  // Journal state
  const [journalDates, setJournalDates] = useState<string[]>([]);
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const selectedDateRef = useRef<string | null>(null);
  selectedDateRef.current = selectedDate;
  const [journalDay, setJournalDay] = useState<JournalDayResponse | null>(null);
  const [journalLoading, setJournalLoading] = useState(false);

  const memPane = useSplitPane(760);
  const journalPane = useSplitPane(760);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(memQuery), 200);
    return () => window.clearTimeout(timer);
  }, [memQuery]);

  const loadMemory = useCallback(async () => {
    const seq = ++memReqSeqRef.current;
    setMemLoading(true);
    try {
      const res = await api.listMemory(desk, {
        ...(memType !== "all" ? { type: memType } : {}),
        ...(debouncedQuery.trim() ? { q: debouncedQuery.trim() } : {}),
      });
      if (seq !== memReqSeqRef.current) return;
      setMemList(res);
      setSelectedMemName((prev) => {
        if (prev && res.entries.some((e) => e.name === prev)) return prev;
        return res.entries[0]?.name ?? null;
      });
    } catch (err) {
      if (seq !== memReqSeqRef.current) return;
      toast.error(formatApiErrorZh(err, "加载长期记忆失败"));
    } finally {
      if (seq === memReqSeqRef.current) setMemLoading(false);
    }
  }, [desk, memType, debouncedQuery]);

  const journalAbortRef = useRef<AbortController | null>(null);

  const loadJournalList = useCallback(async () => {
    journalAbortRef.current?.abort();
    const controller = new AbortController();
    journalAbortRef.current = controller;
    setJournalLoading(true);
    try {
      const res = await api.listJournal(desk, controller.signal);
      if (controller.signal.aborted) return;
      setJournalDates(res.dates);
      const current = selectedDateRef.current;
      if (current && res.dates.includes(current)) {
        if (current === res.latestDate && res.latestContent !== undefined && res.latestRawUrl) {
          setJournalDay({
            desk,
            date: res.latestDate,
            content: res.latestContent,
            rawUrl: res.latestRawUrl,
          });
        } else {
          const day = await api.getJournalDay(desk, current, controller.signal);
          if (controller.signal.aborted) return;
          setJournalDay(day);
        }
      } else if (res.latestDate && res.latestContent !== undefined && res.latestRawUrl) {
        setSelectedDate(res.latestDate);
        setJournalDay({
          desk,
          date: res.latestDate,
          content: res.latestContent,
          rawUrl: res.latestRawUrl,
        });
      } else {
        setSelectedDate(null);
        setJournalDay(null);
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      toast.error(formatApiErrorZh(err, "加载工位日记失败"));
    } finally {
      if (!controller.signal.aborted) setJournalLoading(false);
    }
  }, [desk]);

  useEffect(() => () => journalAbortRef.current?.abort(), []);

  useEffect(() => {
    setSelectedMemName(null);
    setMemDetail(null);
    setSelectedDate(null);
    setJournalDay(null);
  }, [desk]);

  useEffect(() => {
    void loadMemory();
  }, [loadMemory, refreshToken]);

  useEffect(() => {
    if (tab === "journal") void loadJournalList();
  }, [tab, loadJournalList, refreshToken]);

  useEffect(() => {
    if (!selectedMemName) {
      setMemDetail(null);
      return;
    }
    let cancelled = false;
    api
      .getMemoryEntry(desk, selectedMemName)
      .then((detail) => {
        if (!cancelled) setMemDetail(detail);
      })
      .catch(() => {
        if (!cancelled) setMemDetail(null);
      });
    return () => {
      cancelled = true;
    };
  }, [desk, selectedMemName, refreshToken, localRefreshTick]);

  const selectJournalDate = async (date: string) => {
    journalAbortRef.current?.abort();
    const controller = new AbortController();
    journalAbortRef.current = controller;
    setSelectedDate(date);
    setJournalLoading(true);
    try {
      const day = await api.getJournalDay(desk, date, controller.signal);
      if (controller.signal.aborted) return;
      setJournalDay(day);
    } catch (err) {
      if (controller.signal.aborted) return;
      toast.error(formatApiErrorZh(err, "读取当日日记失败"));
    } finally {
      if (!controller.signal.aborted) setJournalLoading(false);
    }
  };

  const handleConfirmForget = async () => {
    if (!forgetTarget) return;
    setForgetting(true);
    try {
      await api.forgetMemoryEntry(desk, forgetTarget);
      toast.success(`已遗忘记忆「${forgetTarget}」并写入忽略名单`);
      setForgetTarget(null);
      setSelectedMemName(null);
      setMemDetail(null);
      await loadMemory();
    } catch (err) {
      toast.error(formatApiErrorZh(err, "遗忘记忆失败"));
    } finally {
      setForgetting(false);
    }
  };

  const handlePromoteMemory = async () => {
    if (!memDetail || promoting) return;
    setPromoting(true);
    try {
      await api.saveMemoryEntry(desk, memDetail.name, {
        type: memDetail.type,
        description: memDetail.description,
        details: memDetail.body || undefined,
        promote: true,
      });
      toast.success(`已将记忆「${memDetail.name}」确认转正`);
      setLocalRefreshTick((n) => n + 1);
      await loadMemory();
    } catch (err) {
      toast.error(formatApiErrorZh(err, "转正记忆失败"));
    } finally {
      setPromoting(false);
    }
  };

  const handleRetryReflect = async () => {
    if (retryingReflect) return;
    setRetryingReflect(true);
    try {
      const res = await api.retryMemoryReflect(desk);
      toast.success(res.requeued > 0 ? `已重新入队 ${res.requeued} 条失败整理任务` : "当前没有待重试的整理任务");
      await loadMemory();
    } catch (err) {
      toast.error(formatApiErrorZh(err, "重试失败整理出错"));
    } finally {
      setRetryingReflect(false);
    }
  };

  const overview = memList?.overview;
  const failedReflectCount = overview?.boundaryReflect?.failed ?? 0;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <ViewHeader
        title="记忆与日记"
        desk={desk}
        wsState={wsState}
        leftOpen={leftOpen}
        onToggleLeft={onToggleLeft}
        rightOpen={rightOpen}
        onToggleRight={onToggleRight}
      >
        {tab === "memory" && (
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setEditingMemory(null);
              setEditorOpen(true);
            }}
          >
            <Plus className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">新建记忆</span>
          </Button>
        )}
        <Button
          size="icon"
          variant="ghost"
          aria-label="刷新"
          title="刷新"
          onClick={() => {
            if (tab === "memory") void loadMemory();
            else if (tab === "journal") void loadJournalList();
            else setLocalRefreshTick((n) => n + 1);
          }}
          disabled={memLoading || journalLoading}
        >
          <RefreshCw className={cn("h-3.5 w-3.5", (memLoading || journalLoading) && "animate-spin")} />
        </Button>
      </ViewHeader>

      <Tabs
        value={tab}
        onValueChange={(v) => setTab(v as "memory" | "journal" | "evolutions")}
        className="flex min-h-0 flex-1 flex-col"
      >
        <div className="shrink-0 border-b px-4 @[650px]:px-6">
          <TabsList>
            <TabsTrigger value="memory" className="gap-1.5">
              <Brain className="h-3.5 w-3.5" /> 长期记忆 ({overview?.total ?? 0})
            </TabsTrigger>
            <TabsTrigger value="journal" className="gap-1.5">
              <BookOpen className="h-3.5 w-3.5" /> 工作日记
            </TabsTrigger>
            <TabsTrigger value="evolutions" className="gap-1.5">
              <Sparkles className="h-3.5 w-3.5" /> 持续演进
            </TabsTrigger>
          </TabsList>
        </div>

        {/* 1. Memory Tab */}
        <TabsContent value="memory" className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {overview && (
            <div className="shrink-0 flex flex-wrap items-center gap-3 border-b border-border bg-secondary/25 px-4 py-2 text-xs text-muted-foreground tabular-nums">
              <span>
                总计 <strong className="font-medium text-foreground">{overview.total}</strong> 条
              </span>
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="cursor-help underline decoration-dotted decoration-muted-foreground/60 underline-offset-3">
                    索引占用 {overview.indexUnits} / {overview.indexMaxUnits} 单元
                    {overview.indexOverBudget && (
                      <Badge variant="warning" className="ml-1">
                        超预算
                      </Badge>
                    )}
                  </span>
                </TooltipTrigger>
                <TooltipContent side="bottom">
                  长期记忆索引在每次对话启动时占用的上下文预算（约按字符权重计）。
                </TooltipContent>
              </Tooltip>
              {overview.probationaryCount > 0 && <Badge variant="info">观察期 {overview.probationaryCount}</Badge>}
              {overview.staleCount > 0 && <Badge variant="warning">久未印证 {overview.staleCount}</Badge>}
              {overview.malformedCount > 0 && <Badge variant="destructive">解析异常 {overview.malformedCount}</Badge>}
              <span className="ml-auto">
                上次整理：{overview.lastReflectAt ? formatLocalDateTime(overview.lastReflectAt) : "从未"}
              </span>
            </div>
          )}

          {failedReflectCount > 0 && (
            <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-b border-amber-500/30 bg-amber-500/10 px-4 py-2 text-xs text-amber-800 dark:text-amber-300">
              <span className="inline-flex items-center gap-1.5">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                后台记忆整理有 {failedReflectCount} 条任务执行失败，可能存在未归档的会话记忆。
              </span>
              <Button size="sm" variant="outline" disabled={retryingReflect} onClick={() => void handleRetryReflect()}>
                <RefreshCw className={cn("h-3 w-3", retryingReflect && "animate-spin")} />
                重试失败整理
              </Button>
            </div>
          )}

          {overview && overview.total === 0 && !memLoading ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 py-12 text-center">
              <Brain className="h-8 w-8 text-muted-foreground/45" />
              <p className="text-sm font-medium text-foreground">当前工位暂无长期记忆</p>
              <p className="max-w-md text-xs text-muted-foreground">
                日常对话中助手会自动沉淀，也可以手动新建或在对话中使用 <code className="font-mono">/memory</code> 管理。
              </p>
              <Button
                size="sm"
                variant="outline"
                className="mt-1"
                onClick={() => {
                  setEditingMemory(null);
                  setEditorOpen(true);
                }}
              >
                <Plus className="h-3.5 w-3.5" /> 新建记忆
              </Button>
            </div>
          ) : (
            <div ref={memPane.paneRef} className="flex min-h-0 flex-1">
              {/* Left list */}
              <div
                className={cn(
                  "min-h-0 min-w-0 w-full flex-col overflow-hidden bg-background",
                  memPane.split || !memPane.detailOpen || !selectedMemName ? "flex" : "hidden",
                  memPane.split ? "w-[300px] shrink-0 border-r border-border" : "flex-1",
                )}
              >
                <div className="border-b border-border p-3 space-y-2.5">
                  <div className="relative">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
                    <Input
                      value={memQuery}
                      onChange={(e) => setMemQuery(e.target.value)}
                      placeholder="搜索记忆名称或内容…"
                      className="h-9 pl-8 text-ui"
                    />
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {MEMORY_TYPES.map((t) => (
                      <button
                        key={t.value}
                        type="button"
                        onClick={() => setMemType(t.value)}
                        className={cn(
                          "min-h-9 rounded-md px-3 text-xs cursor-pointer transition-colors sm:min-h-7 sm:px-2.5",
                          memType === t.value
                            ? "bg-primary text-primary-foreground"
                            : "bg-secondary text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {t.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex-1 overflow-y-auto p-2 space-y-1">
                  {memLoading && !memList ? (
                    <div className="flex items-center justify-center py-8 text-xs text-muted-foreground">
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" /> 加载记忆中…
                    </div>
                  ) : !memList || memList.entries.length === 0 ? (
                    <div className="px-3 py-8 text-center text-xs text-muted-foreground">
                      {!overview || overview.total === 0
                        ? "当前工位暂无长期记忆，日常对话中助手会自动沉淀，也可用 /memory 管理。"
                        : "未找到匹配的记忆条目。"}
                    </div>
                  ) : (
                    memList.entries.map((entry) => (
                      <button
                        key={entry.name}
                        type="button"
                        onClick={() => {
                          setSelectedMemName(entry.name);
                          memPane.openDetail();
                        }}
                        className={cn(
                          "w-full rounded-md px-3 py-3 text-left text-sm transition-colors cursor-pointer space-y-1",
                          memPane.split && selectedMemName === entry.name ? "bg-accent/70" : "hover:bg-secondary",
                        )}
                      >
                        <div className="flex min-w-0 items-center justify-between gap-1.5">
                          <span className="min-w-0 flex-1 truncate font-mono text-sm font-medium text-foreground">
                            {entry.name}
                          </span>
                          <Badge variant="outline" className="shrink-0 text-xs">
                            {memoryTypeLabelZh(entry.type)}
                          </Badge>
                        </div>
                        <p className="line-clamp-2 break-words text-xs text-muted-foreground">{entry.description}</p>
                        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                          <span>更新 {entry.updated}</span>
                          {entry.expires && (
                            <Badge variant="info" className="text-xs">
                              观察期至 {entry.expires}
                            </Badge>
                          )}
                          {entry.stale && (
                            <Badge variant="warning" className="text-xs">
                              久未印证
                            </Badge>
                          )}
                        </div>
                      </button>
                    ))
                  )}
                </div>
              </div>

              {/* Right detail */}
              <div
                className={cn(
                  "min-h-0 min-w-0 flex-1 overflow-y-auto p-5",
                  memPane.split || (memPane.detailOpen && selectedMemName) ? "block" : "hidden",
                )}
              >
                {!memPane.split && (
                  <Button variant="ghost" size="sm" className="-ml-2 mb-3" onClick={() => memPane.setDetailOpen(false)}>
                    <ArrowLeft className="size-4" /> 返回记忆列表
                  </Button>
                )}
                {memDetail ? (
                  <div className="max-w-3xl space-y-4">
                    <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-3">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="font-mono text-base font-medium text-foreground">{memDetail.name}</h3>
                          <Badge variant="secondary">{memoryTypeLabelZh(memDetail.type)}</Badge>
                          <Badge variant="outline">来源：{memorySourceLabelZh(memDetail.source)}</Badge>
                          {memDetail.expires && <Badge variant="info">观察期至 {memDetail.expires}</Badge>}
                        </div>
                        <div className="text-xs text-muted-foreground">
                          创建 {memDetail.created} · 更新 {memDetail.updated}
                          {memDetail.confirmed ? ` · 印证 ${memDetail.confirmed}` : ""}
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {memDetail.expires && (
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={promoting}
                            onClick={() => void handlePromoteMemory()}
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" /> 确认转正
                          </Button>
                        )}
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => {
                            setEditingMemory(memDetail);
                            setEditorOpen(true);
                          }}
                        >
                          <Pencil className="h-3.5 w-3.5" /> 编辑
                        </Button>
                        <Button size="sm" variant="outline" asChild>
                          <a href={memDetail.rawUrl} target="_blank" rel="noopener noreferrer">
                            <ExternalLink className="h-3.5 w-3.5" /> 打开原文件
                          </a>
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                          onClick={() => setForgetTarget(memDetail.name)}
                        >
                          <Trash2 className="h-3.5 w-3.5" /> 遗忘
                        </Button>
                      </div>
                    </div>

                    <div className="rounded-lg bg-secondary/60 p-3.5 text-ui text-foreground">
                      {memDetail.description}
                    </div>

                    {memDetail.body.trim() && (
                      <div className="border-t pt-5">
                        <MarkdownView
                          content={memDetail.body}
                          onOpenMarkdownPath={(p) => onOpenMarkdownPreview("desk", p)}
                        />
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="py-12 text-center text-xs text-muted-foreground">
                    {!overview || overview.total === 0
                      ? "当前工位暂无长期记忆条目。"
                      : "选择左侧记忆条目即可查阅详情或遗忘该记忆。"}
                  </div>
                )}
              </div>
            </div>
          )}
        </TabsContent>

        {/* 2. Journal Tab */}
        <TabsContent value="journal" className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {journalDates.length === 0 && !journalLoading ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 py-12 text-center">
              <BookOpen className="h-8 w-8 text-muted-foreground/45" />
              <p className="text-sm font-medium text-foreground">当前工位暂无工作日记</p>
              <p className="max-w-md text-xs text-muted-foreground">
                工作日记由后台整理按天写入，有对话或归档任务后会出现。
              </p>
            </div>
          ) : (
            <div ref={journalPane.paneRef} className="flex min-h-0 flex-1 overflow-hidden">
              <div
                className={cn(
                  "min-w-0 w-full overflow-y-auto overflow-x-hidden bg-background p-3 space-y-1",
                  journalPane.split || !journalPane.detailOpen || !selectedDate ? "block" : "hidden",
                  journalPane.split ? "w-[220px] shrink-0 border-r border-border" : "flex-1",
                )}
              >
                {journalDates.length === 0 ? (
                  <div className="py-8 text-center text-xs text-muted-foreground">暂无工作日记记录。</div>
                ) : (
                  <>
                    <div className="flex items-center justify-between px-2.5 pb-1.5 text-[11px] text-muted-foreground">
                      <span>共 {journalDates.length} 天记录</span>
                      {!journalPane.split && <span>点击日期查看</span>}
                    </div>
                    {journalDates.map((date) => (
                      <button
                        key={date}
                        type="button"
                        onClick={() => {
                          void selectJournalDate(date);
                          journalPane.openDetail();
                        }}
                        className={cn(
                          "flex min-h-10 w-full items-center gap-2 rounded-lg px-2.5 py-2 text-xs font-mono cursor-pointer transition-colors sm:min-h-8",
                          journalPane.split && selectedDate === date
                            ? "bg-accent font-medium text-foreground"
                            : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                        )}
                      >
                        <CalendarDays className="h-3.5 w-3.5 shrink-0" />
                        <span className="flex-1 text-left">{date}</span>
                        {!journalPane.split && <ChevronRight className="h-3.5 w-3.5 shrink-0 opacity-60" />}
                      </button>
                    ))}
                  </>
                )}
              </div>

              <div
                className={cn(
                  "min-h-0 min-w-0 flex-1 overflow-y-auto p-5",
                  journalPane.split || (journalPane.detailOpen && selectedDate) ? "block" : "hidden",
                )}
              >
                {!journalPane.split && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="-ml-2 mb-3"
                    onClick={() => journalPane.setDetailOpen(false)}
                  >
                    <ArrowLeft className="size-4" /> 返回日期列表
                  </Button>
                )}
                {journalLoading && !journalDay ? (
                  <div className="flex items-center justify-center py-10 text-xs text-muted-foreground">
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" /> 读取日记中…
                  </div>
                ) : journalDay ? (
                  (() => {
                    const escapedDate = journalDay.date.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                    const cleanedJournalBody = journalDay.content.replace(
                      new RegExp(`^\\s*#{1,2}\\s+${escapedDate}\\s*(?:\\n+|$)`),
                      "",
                    );
                    return (
                      <div className="max-w-3xl space-y-4">
                        <div className="flex items-center justify-between border-b border-border pb-3">
                          <h3 className="font-mono text-base font-medium text-foreground">
                            工作日记 {journalDay.date}
                          </h3>
                          <Button size="sm" variant="outline" asChild>
                            <a href={journalDay.rawUrl} target="_blank" rel="noopener noreferrer">
                              <ExternalLink className="h-3.5 w-3.5" /> 打开原文件
                            </a>
                          </Button>
                        </div>
                        {cleanedJournalBody.trim() ? (
                          <MarkdownView
                            content={cleanedJournalBody}
                            onOpenMarkdownPath={(p) => onOpenMarkdownPreview("desk", p)}
                          />
                        ) : (
                          <div className="rounded-lg border border-dashed border-border px-4 py-8 text-center text-xs text-muted-foreground">
                            当日日记尚无正文条目，后台整理完成后会自动补充。
                          </div>
                        )}
                      </div>
                    );
                  })()
                ) : (
                  <div className="py-12 text-center text-xs text-muted-foreground">
                    工作日记由后台整理按天写入，有对话或归档任务后会出现。
                  </div>
                )}
              </div>
            </div>
          )}
        </TabsContent>

        {/* 3. Evolutions Tab */}
        <TabsContent value="evolutions" className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <EvolutionsTab
            desk={desk}
            refreshToken={refreshToken + localRefreshTick}
            onOpenMarkdownPreview={onOpenMarkdownPreview}
          />
        </TabsContent>
      </Tabs>

      <MemoryEditorDialog
        open={editorOpen}
        desk={desk}
        editing={editingMemory}
        onOpenChange={setEditorOpen}
        onSaved={(savedName) => {
          setSelectedMemName(savedName);
          setLocalRefreshTick((n) => n + 1);
          void loadMemory();
        }}
      />

      {/* Forget confirmation dialog */}
      <Dialog open={Boolean(forgetTarget)} onOpenChange={(open) => !open && setForgetTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>确认遗忘记忆「{forgetTarget}」？</DialogTitle>
            <DialogDescription>
              该记忆将从工位删除并记入忽略名单，后台整理不会再自动写回；若你之后在对话中重新提起，仍可再次记录。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setForgetTarget(null)}>
              取消
            </Button>
            <Button variant="destructive" disabled={forgetting} onClick={() => void handleConfirmForget()}>
              确认遗忘
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
