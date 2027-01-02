import {
  Activity,
  ChevronDown,
  FileDiff,
  FileText,
  FolderTree,
  Gauge,
  Maximize2,
  Minimize2,
  Terminal,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ContextUsageTab } from "@/components/inspector/ContextUsageTab";
import { DocumentTabView } from "@/components/inspector/DocumentTabView";
import { LiveOutputViewer } from "@/components/inspector/LiveOutputViewer";
import { WorkspaceChangesTab } from "@/components/inspector/WorkspaceChangesTab";
import { WorkspaceFilesTab } from "@/components/inspector/WorkspaceFilesTab";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { api } from "@/lib/api-client";
import { type InspectorDockState, type InspectorDockTab, isPinnedInspectorTab } from "@/lib/inspector-dock";
import type { PrimaryView } from "@/lib/review-types";
import type { DeskSummary, RuntimeSnapshot } from "@/lib/types";
import { cn } from "@/lib/utils";

interface RightInspectorProps {
  dock: InspectorDockState;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onCloseOtherTabs?: () => void;
  onCloseAllClosableTabs?: () => void;
  fullscreen: boolean;
  onToggleFullscreen: () => void;
  onClose: () => void;
  desk: string;
  deskSummary?: DeskSummary | null;
  conversationId: string | null;
  runtime: RuntimeSnapshot | null;
  runsTick?: number;
  isStreaming?: boolean;
  onSelectPreviewDoc: (scope: "cwd" | "desk", path: string) => void;
  onAttachFile?: (path: string) => void;
  onNavigateView?: (view: PrimaryView) => void;
  onContinueInChat?: (prompt: string) => void;
}

function tabIcon(kind: InspectorDockTab["kind"]) {
  switch (kind) {
    case "document":
      return FileText;
    case "files":
      return FolderTree;
    case "changes":
      return FileDiff;
    case "context":
      return Gauge;
    case "background":
      return Activity;
    case "log":
      return Terminal;
  }
}

export function RightInspector({
  dock,
  onSelectTab,
  onCloseTab,
  onCloseOtherTabs,
  onCloseAllClosableTabs,
  fullscreen,
  onToggleFullscreen,
  onClose,
  desk,
  deskSummary,
  conversationId,
  runtime,
  runsTick = 0,
  isStreaming = false,
  onSelectPreviewDoc,
  onAttachFile,
  onNavigateView,
  onContinueInChat,
}: RightInspectorProps) {
  const activeTab = dock.tabs.find((t) => t.id === dock.activeTabId) ?? dock.tabs[0];
  const [dirtyCount, setDirtyCount] = useState(0);
  const [changesRefreshTick, setChangesRefreshTick] = useState(0);
  const prevStreamingRef = useRef(isStreaming);

  // Refresh Git dirty badge and open changes list automatically when a streaming turn finishes.
  useEffect(() => {
    const wasStreaming = prevStreamingRef.current;
    prevStreamingRef.current = isStreaming;
    if (wasStreaming && !isStreaming) {
      setChangesRefreshTick((n) => n + 1);
      void api
        .getDeskGitStatus(desk)
        .then((res) => {
          if (res.isGitRepo) setDirtyCount(res.files.length);
        })
        .catch(() => undefined);
    }
  }, [isStreaming, desk]);

  const activeTabRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    activeTabRef.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [activeTab?.id]);

  const bg =
    runtime && runtime.desk === desk
      ? runtime.background
      : deskSummary
        ? {
            activeTasks: deskSummary.activeTasks,
            waitingDecisionTasks: deskSummary.waitingDecisionTasks,
            runningRuns: deskSummary.runningRuns,
            runningJobs: deskSummary.runningJobs,
          }
        : undefined;

  const closableTabs = dock.tabs.filter((t) => !isPinnedInspectorTab(t));

  return (
    <div className="@container flex h-full flex-col">
      {/* Multi-Tab Dock Header */}
      <div className="flex h-14 shrink-0 items-center justify-between gap-1.5 border-b border-border px-2.5">
        <div className="relative flex h-full min-w-0 flex-1 items-stretch">
          <div
            role="tablist"
            aria-label="右侧检视页签"
            className="flex h-full min-w-0 flex-1 items-stretch gap-0.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {dock.tabs.map((tab) => {
              const Icon = tabIcon(tab.kind);
              const active = tab.id === activeTab?.id;
              const closable = !isPinnedInspectorTab(tab);
              const badgeCount = tab.kind === "changes" && dirtyCount > 0 ? dirtyCount : 0;
              return (
                <div
                  key={tab.id}
                  className={cn(
                    "inline-flex max-w-[144px] shrink-0 items-center gap-1 border-b-2 px-1.5 text-ui transition-colors",
                    active
                      ? "border-foreground text-foreground font-medium"
                      : "border-transparent text-muted-foreground hover:bg-secondary/50 hover:text-foreground",
                  )}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={active}
                    title={tab.title}
                    aria-label={tab.title}
                    ref={active ? activeTabRef : undefined}
                    onClick={() => onSelectTab(tab.id)}
                    className="flex h-full min-w-0 items-center gap-1.5 cursor-pointer"
                  >
                    <Icon className="h-3.5 w-3.5 shrink-0" />
                    <span
                      className={cn(
                        "truncate",
                        !active && !closable && dock.tabs.length > 4 && "hidden @[520px]:inline",
                      )}
                    >
                      {tab.title}
                    </span>
                    {badgeCount > 0 && (
                      <span className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-amber-500/20 px-1 text-[10px] font-medium tabular-nums text-amber-700 dark:text-amber-300">
                        {badgeCount > 99 ? "99+" : badgeCount}
                      </span>
                    )}
                  </button>
                  {closable && (
                    <button
                      type="button"
                      aria-label={`关闭页签 ${tab.title}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onCloseTab(tab.id);
                      }}
                      className="rounded p-0.5 opacity-65 hover:bg-accent hover:opacity-100 cursor-pointer"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
          {dock.tabs.length > 3 && (
            <div className="pointer-events-none absolute inset-y-0 right-0 w-6 bg-gradient-to-l from-card to-transparent" />
          )}
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          {closableTabs.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" aria-label="管理已打开页签" title="管理已打开页签">
                  <ChevronDown className="h-3.5 w-3.5" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-56">
                {dock.tabs.map((tab) => {
                  const Icon = tabIcon(tab.kind);
                  const active = tab.id === activeTab?.id;
                  const closable = !isPinnedInspectorTab(tab);
                  return (
                    <DropdownMenuItem
                      key={tab.id}
                      onSelect={() => onSelectTab(tab.id)}
                      className="justify-between gap-2"
                    >
                      <span className={cn("flex min-w-0 items-center gap-2", active && "font-medium")}>
                        <Icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        <span className="truncate">{tab.title}</span>
                      </span>
                      {closable && (
                        <button
                          type="button"
                          aria-label={`从菜单关闭页签 ${tab.title}`}
                          onClick={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            onCloseTab(tab.id);
                          }}
                          className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      )}
                    </DropdownMenuItem>
                  );
                })}
                {(onCloseOtherTabs || onCloseAllClosableTabs) && (
                  <>
                    <DropdownMenuSeparator />
                    {onCloseOtherTabs && closableTabs.length > 1 && (
                      <DropdownMenuItem onSelect={onCloseOtherTabs}>关闭其他可关闭页签</DropdownMenuItem>
                    )}
                    {onCloseAllClosableTabs && (
                      <DropdownMenuItem onSelect={onCloseAllClosableTabs}>关闭全部文件与日志页签</DropdownMenuItem>
                    )}
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          <Button
            variant="ghost"
            size="icon"
            className="hidden md:inline-flex"
            onClick={onToggleFullscreen}
            aria-label={fullscreen ? "退出全屏" : "全屏展开面板"}
            title={fullscreen ? "退出全屏" : "全屏展开面板"}
          >
            {fullscreen ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
          </Button>
          <Button variant="ghost" size="icon" onClick={onClose} aria-label="收起面板" title="收起面板">
            <X className="h-4 w-4" />
          </Button>
        </div>
      </div>

      {/* Body */}
      <div className="flex-1 overflow-y-auto p-4 @[480px]:px-6">
        {activeTab?.kind === "document" && (
          <DocumentTabView desk={desk} doc={activeTab.doc} onSelectPreviewDoc={onSelectPreviewDoc} />
        )}

        {activeTab?.kind === "log" && (
          <LiveOutputViewer
            desk={activeTab.desk}
            targetKind={activeTab.targetKind}
            targetId={activeTab.targetId}
            initialStream={activeTab.stream}
            runsTick={runsTick}
            onContinueInChat={onContinueInChat}
          />
        )}

        {activeTab?.kind === "context" && (
          <ContextUsageTab desk={desk} conversationId={conversationId} runtime={runtime} />
        )}

        {activeTab?.kind === "files" && (
          <WorkspaceFilesTab desk={desk} onSelectPreviewDoc={onSelectPreviewDoc} onAttachFile={onAttachFile} />
        )}

        {activeTab?.kind === "changes" && (
          <WorkspaceChangesTab
            desk={desk}
            refreshTrigger={changesRefreshTick}
            onSelectPreviewDoc={onSelectPreviewDoc}
            onAttachFile={onAttachFile}
            onDirtyCountChange={setDirtyCount}
          />
        )}

        {activeTab?.kind === "background" && (
          <div className="mx-auto max-w-3xl space-y-3">
            <div className="rounded-lg bg-secondary/60 p-3 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-sm font-medium text-foreground">工位「{desk}」后台活动</span>
                {bg?.waitingDecisionTasks ? (
                  <Badge variant="warning">{bg.waitingDecisionTasks} 项待确认</Badge>
                ) : (
                  <Badge variant="outline">运行平稳</Badge>
                )}
              </div>
              <div className="grid grid-cols-2 gap-2 pt-1">
                <div className="rounded-md bg-card p-3">
                  <div className="text-xs text-muted-foreground">活跃任务</div>
                  <div className="mt-0.5 text-lg font-medium tabular-nums">{bg?.activeTasks ?? 0}</div>
                </div>
                <div className="rounded-md bg-card p-3">
                  <div className="text-xs text-muted-foreground">等你回复 / 已暂停</div>
                  <div className="mt-0.5 text-lg font-medium tabular-nums">{bg?.waitingDecisionTasks ?? 0}</div>
                </div>
                <div className="rounded-md bg-card p-3">
                  <div className="text-xs text-muted-foreground">运行中委派</div>
                  <div className="mt-0.5 text-lg font-medium tabular-nums">{bg?.runningRuns ?? 0}</div>
                </div>
                <div className="rounded-md bg-card p-3">
                  <div className="text-xs text-muted-foreground">后台作业</div>
                  <div className="mt-0.5 text-lg font-medium tabular-nums">{bg?.runningJobs ?? 0}</div>
                </div>
              </div>
            </div>
            {onNavigateView && (
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="secondary" onClick={() => onNavigateView("tasks")}>
                  查看任务
                </Button>
                <Button size="sm" variant="outline" onClick={() => onNavigateView("runs")}>
                  查看委派与作业
                </Button>
                <Button size="sm" variant="outline" onClick={() => onSelectPreviewDoc("desk", "MEMORY.md")}>
                  预览 MEMORY.md
                </Button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
