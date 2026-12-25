import {
  BookOpen,
  Brain,
  CalendarDays,
  ExternalLink,
  Loader2,
  PanelLeft,
  RefreshCw,
  Search,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { MarkdownView } from "@/components/chat/MarkdownView";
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
import { api } from "@/lib/api-client";
import type {
  JournalDayResponse,
  MemoryDetailResponse,
  MemoryListResponse,
  MemoryType,
} from "@/lib/review-types";
import { cn } from "@/lib/utils";

interface MemoryJournalViewProps {
  desk: string;
  refreshToken: number;
  leftOpen?: boolean;
  onToggleLeft?: () => void;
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
  leftOpen,
  onToggleLeft,
  onOpenMarkdownPreview,
}: MemoryJournalViewProps) {
  const [tab, setTab] = useState<"memory" | "journal">("memory");

  // Memory state
  const [memType, setMemType] = useState<MemoryType | "all">("all");
  const [memQuery, setMemQuery] = useState("");
  const [memList, setMemList] = useState<MemoryListResponse | null>(null);
  const [memLoading, setMemLoading] = useState(false);
  const [selectedMemName, setSelectedMemName] = useState<string | null>(null);
  const [memDetail, setMemDetail] = useState<MemoryDetailResponse | null>(null);
  const [forgetTarget, setForgetTarget] = useState<string | null>(null);
  const [forgetting, setForgetting] = useState(false);

  // Journal state
  const [journalDates, setJournalDates] = useState<string[]>([]);
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [journalDay, setJournalDay] = useState<JournalDayResponse | null>(null);
  const [journalLoading, setJournalLoading] = useState(false);

  const loadMemory = useCallback(async () => {
    setMemLoading(true);
    try {
      const res = await api.listMemory(desk, {
        ...(memType !== "all" ? { type: memType } : {}),
        ...(memQuery.trim() ? { q: memQuery.trim() } : {}),
      });
      setMemList(res);
      setSelectedMemName((prev) => {
        if (prev && res.entries.some((e) => e.name === prev)) return prev;
        return res.entries[0]?.name ?? null;
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "加载长期记忆失败");
    } finally {
      setMemLoading(false);
    }
  }, [desk, memType, memQuery]);

  const loadJournalList = useCallback(async () => {
    setJournalLoading(true);
    try {
      const res = await api.listJournal(desk);
      setJournalDates(res.dates);
      if (res.latestDate && res.latestContent !== undefined && res.latestRawUrl) {
        setSelectedDate((prev) => (prev && res.dates.includes(prev) ? prev : res.latestDate!));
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
      toast.error(err instanceof Error ? err.message : "加载工位日记失败");
    } finally {
      setJournalLoading(false);
    }
  }, [desk]);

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
  }, [desk, selectedMemName, refreshToken]);

  const selectJournalDate = async (date: string) => {
    setSelectedDate(date);
    setJournalLoading(true);
    try {
      const day = await api.getJournalDay(desk, date);
      setJournalDay(day);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "读取当日日记失败");
    } finally {
      setJournalLoading(false);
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
      toast.error(err instanceof Error ? err.message : "遗忘记忆失败");
    } finally {
      setForgetting(false);
    }
  };

  const overview = memList?.overview;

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
          <Brain className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="truncate text-[13.5px] font-medium text-foreground">长期记忆与工位日记</span>
          <Badge variant="outline" className="hidden sm:inline-flex">工位 {desk}</Badge>
        </div>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => void (tab === "memory" ? loadMemory() : loadJournalList())}
          disabled={memLoading || journalLoading}
        >
          <RefreshCw className={cn("h-3.5 w-3.5", (memLoading || journalLoading) && "animate-spin")} /> 刷新
        </Button>
      </div>

      <Tabs value={tab} onValueChange={(v) => setTab(v as "memory" | "journal")} className="flex min-h-0 flex-1 flex-col">
        <div className="shrink-0 border-b border-border bg-card/40 px-4 pt-2">
          <TabsList>
            <TabsTrigger value="memory" className="gap-1.5">
              <Brain className="h-3.5 w-3.5" /> 长期记忆 ({overview?.total ?? 0})
            </TabsTrigger>
            <TabsTrigger value="journal" className="gap-1.5">
              <BookOpen className="h-3.5 w-3.5" /> 工位日记
            </TabsTrigger>
          </TabsList>
        </div>

        {/* 1. Memory Tab */}
        <TabsContent value="memory" className="@container flex min-h-0 flex-1 flex-col overflow-hidden">
          {overview && (
            <div className="shrink-0 flex flex-wrap items-center gap-3 border-b border-border bg-secondary/25 px-4 py-2 text-[11.5px] text-muted-foreground tabular-nums">
              <span>总计 <strong className="font-medium text-foreground">{overview.total}</strong> 条</span>
              <span>
                索引预算 {overview.indexUnits} / {overview.indexMaxUnits} u
                {overview.indexOverBudget && <Badge variant="warning" className="ml-1">超预算</Badge>}
              </span>
              {overview.probationaryCount > 0 && (
                <Badge variant="info">观察期 {overview.probationaryCount}</Badge>
              )}
              {overview.staleCount > 0 && (
                <Badge variant="warning">久未印证 {overview.staleCount}</Badge>
              )}
              {overview.malformedCount > 0 && (
                <Badge variant="destructive">解析异常 {overview.malformedCount}</Badge>
              )}
              <span className="ml-auto">上次整理：{overview.lastReflectAt ?? "从未"}</span>
            </div>
          )}

          <div className="grid min-h-0 flex-1 grid-cols-1 @[760px]:grid-cols-[300px_1fr]">
            {/* Left list */}
            <div className="flex min-h-0 flex-col border-b border-border @[760px]:border-b-0 @[760px]:border-r bg-sidebar/30">
              <div className="border-b border-border p-3 space-y-2">
                <div className="relative">
                  <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-muted-foreground" />
                  <Input
                    value={memQuery}
                    onChange={(e) => setMemQuery(e.target.value)}
                    placeholder="搜索记忆名称或内容…"
                    className="h-7.5 pl-8 text-xs"
                  />
                </div>
                <div className="flex flex-wrap gap-1">
                  {MEMORY_TYPES.map((t) => (
                    <button
                      key={t.value}
                      type="button"
                      onClick={() => setMemType(t.value)}
                      className={cn(
                        "rounded-md px-2 py-0.5 text-[11px] cursor-pointer transition-colors",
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
                    暂无匹配的长期记忆。
                  </div>
                ) : (
                  memList.entries.map((entry) => (
                    <button
                      key={entry.name}
                      type="button"
                      onClick={() => setSelectedMemName(entry.name)}
                      className={cn(
                        "w-full rounded-lg border px-3 py-2 text-left text-xs transition-colors cursor-pointer space-y-1",
                        selectedMemName === entry.name
                          ? "border-ring bg-accent/70"
                          : "border-transparent hover:bg-accent/45",
                      )}
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="truncate font-mono text-[11.5px] font-medium text-foreground">
                          {entry.name}
                        </span>
                        <Badge variant="outline" className="text-[10px]">
                          {entry.type}
                        </Badge>
                      </div>
                      <p className="line-clamp-2 text-[11.5px] text-muted-foreground">{entry.description}</p>
                      <div className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
                        <span>更新 {entry.updated}</span>
                        {entry.expires && <Badge variant="info" className="text-[9.5px]">观察期至 {entry.expires}</Badge>}
                        {entry.stale && <Badge variant="warning" className="text-[9.5px]">久未印证</Badge>}
                      </div>
                    </button>
                  ))
                )}
              </div>
            </div>

            {/* Right detail */}
            <div className="overflow-y-auto p-5">
              {memDetail ? (
                <div className="max-w-3xl space-y-4">
                  <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-3">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="font-mono text-sm font-medium text-foreground">{memDetail.name}</h3>
                        <Badge variant="secondary">{memDetail.type}</Badge>
                        <Badge variant="outline">来源：{memDetail.source}</Badge>
                        {memDetail.expires && <Badge variant="info">观察期至 {memDetail.expires}</Badge>}
                      </div>
                      <div className="text-[11.5px] text-muted-foreground">
                        创建 {memDetail.created} · 更新 {memDetail.updated}
                        {memDetail.confirmed ? ` · 印证 ${memDetail.confirmed}` : ""}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Button size="sm" variant="outline" asChild>
                        <a href={memDetail.rawUrl} target="_blank" rel="noopener noreferrer">
                          <ExternalLink className="h-3.5 w-3.5" /> 在 PipiView 打开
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

                  <div className="rounded-xl border border-border bg-secondary/30 p-3.5 text-xs text-foreground">
                    {memDetail.description}
                  </div>

                  {memDetail.body.trim() && (
                    <div className="rounded-xl border border-border bg-card p-4">
                      <MarkdownView
                        content={memDetail.body}
                        onOpenMarkdownPath={(p) => onOpenMarkdownPreview("desk", p)}
                      />
                    </div>
                  )}
                </div>
              ) : (
                <div className="py-12 text-center text-xs text-muted-foreground">
                  选择左侧记忆条目即可查阅详情或执行遗忘（Tombstone）。
                </div>
              )}
            </div>
          </div>
        </TabsContent>

        {/* 2. Journal Tab */}
        <TabsContent value="journal" className="@container flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="grid min-h-0 flex-1 grid-cols-1 @[760px]:grid-cols-[240px_1fr] overflow-hidden">
          <div className="overflow-y-auto border-b border-border @[760px]:border-b-0 @[760px]:border-r bg-sidebar/30 p-3 space-y-1">
            {journalDates.length === 0 ? (
              <div className="py-8 text-center text-xs text-muted-foreground">暂无工作日记记录。</div>
            ) : (
              journalDates.map((date) => (
                <button
                  key={date}
                  type="button"
                  onClick={() => void selectJournalDate(date)}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-xs font-mono cursor-pointer transition-colors",
                    selectedDate === date
                      ? "bg-accent font-medium text-foreground"
                      : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                  )}
                >
                  <CalendarDays className="h-3.5 w-3.5 shrink-0" />
                  <span>{date}</span>
                </button>
              ))
            )}
          </div>

          <div className="overflow-y-auto p-5">
            {journalLoading && !journalDay ? (
              <div className="flex items-center justify-center py-10 text-xs text-muted-foreground">
                <Loader2 className="mr-2 h-4 w-4 animate-spin" /> 读取日记中…
              </div>
            ) : journalDay ? (
              <div className="max-w-3xl space-y-3">
                <div className="flex items-center justify-between border-b border-border pb-2.5">
                  <h3 className="font-mono text-sm font-medium text-foreground">工作日记 {journalDay.date}</h3>
                  <Button size="sm" variant="outline" asChild>
                    <a href={journalDay.rawUrl} target="_blank" rel="noopener noreferrer">
                      <ExternalLink className="h-3.5 w-3.5" /> 在 PipiView 打开
                    </a>
                  </Button>
                </div>
                <div className="rounded-xl border border-border bg-card p-4">
                  <MarkdownView
                    content={journalDay.content}
                    onOpenMarkdownPath={(p) => onOpenMarkdownPreview("desk", p)}
                  />
                </div>
              </div>
            ) : (
              <div className="py-12 text-center text-xs text-muted-foreground">
                工作日记由后台整理按天写入，有对话或归档任务后会出现。
              </div>
            )}
          </div>
          </div>
        </TabsContent>
      </Tabs>

      {/* Forget confirmation dialog */}
      <Dialog open={Boolean(forgetTarget)} onOpenChange={(open) => !open && setForgetTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>确认遗忘记忆「{forgetTarget}」？</DialogTitle>
            <DialogDescription>
              该记忆将从工位删除并写入忽略名单（Tombstone），后台整理不会再自动写回；若你之后在对话中重新提起，仍可再次记录。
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
