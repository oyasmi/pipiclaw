import {
  Activity,
  Archive,
  ArchiveRestore,
  Brain,
  CalendarClock,
  ChevronDown,
  Edit3,
  FolderCog,
  FolderGit2,
  ListChecks,
  LogOut,
  Mail,
  MailOpen,
  MessageSquare,
  Monitor,
  Moon,
  MoreHorizontal,
  Pin,
  PinOff,
  Plus,
  Search,
  Sun,
  Trash2,
  Wrench,
} from "lucide-react";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import type { PrimaryView } from "@/lib/review-types";
import type { ThemePreference } from "@/lib/theme";
import type { ConversationSummary, DeskSummary, PrincipalInfo } from "@/lib/types";
import { cn, formatRelativeTimeZh } from "@/lib/utils";

interface LeftSidebarProps {
  activeView: PrimaryView;
  onSelectView: (view: PrimaryView) => void;
  navCounts: {
    waitingTasks: number;
    activeTasks: number;
    runningWork: number;
    failedMcp: number;
  };
  desks: DeskSummary[];
  selectedDeskFilter: string | null; // null = all desks
  onSelectDeskFilter: (desk: string | null) => void;
  conversations: ConversationSummary[];
  activeConversationId: string | null;
  onSelectConversation: (id: string) => void;
  onNewConversation: () => void;
  onRenameConversation: (id: string, title: string) => Promise<void>;
  onTogglePinConversation: (id: string, pinned: boolean) => Promise<void>;
  onToggleUnreadConversation: (id: string, unread: boolean) => Promise<void>;
  onDeleteConversation: (id: string) => Promise<void>;
  onOpenCreateDesk: () => void;
  onOpenDeskCwd: (desk: DeskSummary) => void;
  onArchiveDesk: (desk: DeskSummary) => Promise<void>;
  onUnarchiveDesk: (desk: DeskSummary) => Promise<void>;
  principal?: PrincipalInfo;
  version: string;
  theme: ThemePreference;
  onThemeChange: (next: ThemePreference) => void;
  onLogout: () => void;
}

export function LeftSidebar({
  activeView,
  onSelectView,
  navCounts,
  desks,
  selectedDeskFilter,
  onSelectDeskFilter,
  conversations,
  activeConversationId,
  onSelectConversation,
  onNewConversation,
  onRenameConversation,
  onTogglePinConversation,
  onToggleUnreadConversation,
  onDeleteConversation,
  onOpenCreateDesk,
  onOpenDeskCwd,
  onArchiveDesk,
  onUnarchiveDesk,
  principal,
  version,
  theme,
  onThemeChange,
  onLogout,
}: LeftSidebarProps) {
  const [search, setSearch] = useState("");
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");

  const activeDesks = desks.filter((d) => !d.archived);
  const archivedDesks = desks.filter((d) => d.archived);
  const selectedDeskObj = selectedDeskFilter ? desks.find((d) => d.name === selectedDeskFilter) : undefined;
  const canCreateDesk = !principal || principal.local || principal.desks === null;

  const filteredConversations = conversations.filter((conv) => {
    if (selectedDeskFilter && conv.desk !== selectedDeskFilter) return false;
    if (!search.trim()) return true;
    const needle = search.trim().toLowerCase();
    return (
      conv.title.toLowerCase().includes(needle) ||
      conv.lastPreview.toLowerCase().includes(needle) ||
      conv.desk.toLowerCase().includes(needle)
    );
  });

  const pinned = filteredConversations.filter((c) => c.pinned);
  const regular = filteredConversations.filter((c) => !c.pinned);

  const commitRename = async (id: string) => {
    const next = renameDraft.trim();
    setRenamingId(null);
    if (!next) return;
    await onRenameConversation(id, next);
  };

  const cycleTheme = () => {
    if (theme === "system") {
      const currentlyDark = document.documentElement.classList.contains("dark");
      onThemeChange(currentlyDark ? "light" : "dark");
      return;
    }
    onThemeChange(theme === "dark" ? "light" : "dark");
  };

  const renderConversationRow = (conv: ConversationSummary) => {
    const active = conv.id === activeConversationId;
    const busy = conv.turnPhase !== "idle";
    const isRenaming = renamingId === conv.id;

    return (
      <div
        key={conv.id}
        className={cn(
          "group relative flex items-start gap-2 rounded-md px-2.5 py-2 transition-colors",
          active ? "bg-accent text-foreground" : "text-sidebar-foreground hover:bg-accent/60",
        )}
      >
        <button
          type="button"
          onClick={() => onSelectConversation(conv.id)}
          className="flex min-w-0 flex-1 flex-col text-left cursor-pointer"
        >
          <div className="flex items-center gap-1.5">
            {busy ? (
              <span
                className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-blue-500"
                title="正在运行回合"
              />
            ) : conv.hasError ? (
              <span className="h-2 w-2 shrink-0 rounded-full bg-destructive" title="上轮回复异常" />
            ) : !active && conv.unread ? (
              <span className="h-2 w-2 shrink-0 rounded-full bg-blue-500" title="有未读更新" />
            ) : null}

            {isRenaming ? (
              <input
                value={renameDraft}
                onChange={(e) => setRenameDraft(e.target.value)}
                onClick={(e) => e.stopPropagation()}
                onBlur={() => void commitRename(conv.id)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void commitRename(conv.id);
                  if (e.key === "Escape") setRenamingId(null);
                }}
                autoFocus
                className="h-5 w-full rounded border border-ring bg-card px-1 text-[13px] font-medium text-foreground focus:outline-none"
              />
            ) : (
              <span className={cn("truncate text-[13px]", active || conv.unread ? "font-medium text-foreground" : "font-normal")}>
                {conv.title}
              </span>
            )}
          </div>

          <div className="mt-0.5 flex items-center justify-between gap-1.5 text-[11px] text-muted-foreground">
            <span className="truncate">{conv.lastPreview || "空对话"}</span>
            <span className="shrink-0 tabular-nums">{formatRelativeTimeZh(conv.updatedAt)}</span>
          </div>

          {!selectedDeskFilter && (
            <div className="mt-1 flex items-center gap-1">
              <span className="rounded bg-secondary px-1.5 py-0.2 text-[10px] text-muted-foreground">{conv.desk}</span>
              {conv.pinned && <Pin className="h-2.5 w-2.5 text-muted-foreground" />}
            </div>
          )}
        </button>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="对话操作"
              onClick={(e) => e.stopPropagation()}
              className="mt-0.5 shrink-0 rounded p-1 text-muted-foreground opacity-0 transition-opacity hover:bg-card hover:text-foreground group-hover:opacity-100 data-[state=open]:opacity-100 cursor-pointer"
            >
              <MoreHorizontal className="h-3.5 w-3.5" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              onSelect={() => {
                setRenamingId(conv.id);
                setRenameDraft(conv.title);
              }}
            >
              <Edit3 className="h-3.5 w-3.5" />
              重命名
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void onTogglePinConversation(conv.id, !conv.pinned)}>
              {conv.pinned ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />}
              {conv.pinned ? "取消置顶" : "置顶对话"}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void onToggleUnreadConversation(conv.id, !conv.unread)}>
              {conv.unread ? <MailOpen className="h-3.5 w-3.5" /> : <Mail className="h-3.5 w-3.5" />}
              {conv.unread ? "标为已读" : "标为未读"}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              destructive
              disabled={busy}
              onSelect={() => void onDeleteConversation(conv.id)}
            >
              <Trash2 className="h-3.5 w-3.5" />
              {busy ? "运行中不可删除" : "删除对话"}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    );
  };

  return (
    <div className="flex h-full flex-col">
      {/* Top: Brand + Desk Switcher */}
      <div className="border-b border-border p-3 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-lg border border-border bg-card px-2.5 py-1.5 text-left transition-colors hover:bg-accent cursor-pointer"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <div className="min-w-0">
                    <div className="truncate text-[13px] font-medium text-foreground">
                      {selectedDeskFilter ?? "全部工位"}
                    </div>
                    {selectedDeskObj && (
                      <div className="truncate font-mono text-[10.5px] text-muted-foreground">
                        {selectedDeskObj.cwd}
                      </div>
                    )}
                  </div>
                </div>
                <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent className="w-[248px]" align="start">
              <DropdownMenuLabel>工位（Desks）</DropdownMenuLabel>
              <DropdownMenuItem onSelect={() => onSelectDeskFilter(null)}>
                <span className="flex-1">全部工位</span>
                <span className="text-[11px] text-muted-foreground">{conversations.length}</span>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              {activeDesks.map((desk) => (
                <DropdownMenuItem
                  key={desk.name}
                  onSelect={() => onSelectDeskFilter(desk.name)}
                  className="justify-between"
                >
                  <div className="min-w-0">
                    <div className="truncate font-medium">{desk.name}</div>
                    {desk.customCwd && (
                      <div className="truncate font-mono text-[10px] text-muted-foreground">{desk.customCwd}</div>
                    )}
                  </div>
                  <div className="flex items-center gap-1">
                    {desk.activeTasks > 0 && <Badge variant="info">{desk.activeTasks} 任务</Badge>}
                  </div>
                </DropdownMenuItem>
              ))}
              {archivedDesks.length > 0 && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuLabel>已归档工位</DropdownMenuLabel>
                  {archivedDesks.map((desk) => (
                    <DropdownMenuItem
                      key={desk.name}
                      onSelect={() => void onUnarchiveDesk(desk)}
                      className="justify-between text-muted-foreground"
                    >
                      <span className="truncate">{desk.name}</span>
                      <span className="flex items-center gap-1 text-[11px]">
                        <ArchiveRestore className="h-3 w-3" /> 恢复
                      </span>
                    </DropdownMenuItem>
                  ))}
                </>
              )}
              <DropdownMenuSeparator />
              <DropdownMenuItem
                disabled={!canCreateDesk}
                onSelect={() => {
                  if (canCreateDesk) onOpenCreateDesk();
                }}
                title={canCreateDesk ? "创建新的独立工位" : "当前密钥仅授权指定工位，需使用 --all-desks 密钥或本机创建新工位"}
              >
                <Plus className="h-3.5 w-3.5" />
                <span>{canCreateDesk ? "新建工位…" : "新建工位（需全工位权限）"}</span>
              </DropdownMenuItem>
              {selectedDeskObj && !selectedDeskObj.archived && (
                <>
                  <DropdownMenuItem onSelect={() => onOpenDeskCwd(selectedDeskObj)}>
                    <FolderCog className="h-3.5 w-3.5" /> 配置工作目录…
                  </DropdownMenuItem>
                  {selectedDeskObj.name !== "default" && (
                    <DropdownMenuItem destructive onSelect={() => void onArchiveDesk(selectedDeskObj)}>
                      <Archive className="h-3.5 w-3.5" /> 归档工位「{selectedDeskObj.name}」
                    </DropdownMenuItem>
                  )}
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>

          <Button size="icon" variant="secondary" onClick={onNewConversation} title="新建对话（Ctrl/⌘+N）">
            <Plus className="h-4 w-4" />
          </Button>
        </div>

        {/* Primary 6-view control tower navigation */}
        <nav aria-label="主视图导航" className="grid grid-cols-2 gap-1 rounded-lg bg-secondary/60 p-1">
          {[
            { id: "chat" as const, label: "对话", icon: MessageSquare },
            {
              id: "tasks" as const,
              label: "任务",
              icon: ListChecks,
              badge:
                navCounts.waitingTasks > 0
                  ? { text: String(navCounts.waitingTasks), cls: "bg-amber-500 text-white" }
                  : navCounts.activeTasks > 0
                    ? { text: String(navCounts.activeTasks), cls: "bg-secondary text-muted-foreground" }
                    : undefined,
            },
            {
              id: "runs" as const,
              label: "委派与作业",
              icon: Activity,
              badge:
                navCounts.runningWork > 0
                  ? { text: String(navCounts.runningWork), cls: "bg-blue-500 text-white" }
                  : undefined,
            },
            { id: "memory" as const, label: "记忆与日记", icon: Brain },
            { id: "events" as const, label: "事件与触发器", icon: CalendarClock },
            {
              id: "skills-mcp" as const,
              label: "Skills & MCP",
              icon: Wrench,
              badge:
                navCounts.failedMcp > 0
                  ? { text: String(navCounts.failedMcp), cls: "bg-destructive text-white" }
                  : undefined,
            },
          ].map((item) => {
            const Icon = item.icon;
            const active = activeView === item.id;
            return (
              <button
                key={item.id}
                type="button"
                data-testid={`nav-${item.id}`}
                aria-current={active ? "page" : undefined}
                onClick={() => onSelectView(item.id)}
                className={cn(
                  "flex items-center justify-between gap-1 rounded-md px-2 py-1.5 text-[11.5px] outline-none transition-colors cursor-pointer focus-visible:ring-2 focus-visible:ring-ring/50",
                  active
                    ? "bg-card font-medium text-foreground shadow-xs"
                    : "text-muted-foreground hover:bg-card/60 hover:text-foreground",
                )}
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <Icon className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">{item.label}</span>
                </span>
                {item.badge && (
                  <span
                    className={cn(
                      "inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full px-1 text-[10px] font-medium tabular-nums",
                      item.badge.cls,
                    )}
                  >
                    {item.badge.text}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        {/* Search */}
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="筛选对话…"
            className="h-7.5 pl-8 text-xs"
          />
        </div>
      </div>

      {/* Conversation List */}
      <div className="flex-1 overflow-y-auto px-2 py-2 space-y-3">
        {filteredConversations.length === 0 ? (
          <div className="px-3 py-8 text-center text-xs text-muted-foreground">
            <p>暂无对话。</p>
            <Button size="sm" variant="secondary" className="mt-2.5" onClick={onNewConversation}>
              <Plus className="h-3.5 w-3.5" /> 开始新对话
            </Button>
          </div>
        ) : (
          <>
            {pinned.length > 0 && (
              <div className="space-y-0.5">
                <div className="px-2 pb-1 text-[10.5px] font-medium text-muted-foreground">已置顶</div>
                {pinned.map(renderConversationRow)}
              </div>
            )}
            <div className="space-y-0.5">
              {pinned.length > 0 && (
                <div className="px-2 pb-1 text-[10.5px] font-medium text-muted-foreground">最近对话</div>
              )}
              {regular.map(renderConversationRow)}
            </div>
          </>
        )}
      </div>

      {/* Footer: principal, theme, logout */}
      <div className="flex items-center justify-between gap-2 border-t border-border px-3 py-2 text-[11px] text-muted-foreground">
        <div className="min-w-0">
          <div className="truncate font-medium text-foreground">{principal?.name ?? "local"}</div>
          <div className="truncate text-[10.5px]">Pipiclaw v{version}</div>
        </div>
        <div className="flex items-center gap-1">
          <Button variant="ghost" size="icon" onClick={cycleTheme} title="切换主题（浅色/深色/跟随系统）">
            {theme === "dark" ? (
              <Moon className="h-3.5 w-3.5" />
            ) : theme === "light" ? (
              <Sun className="h-3.5 w-3.5" />
            ) : (
              <Monitor className="h-3.5 w-3.5" />
            )}
          </Button>
          {!principal?.local && (
            <Button variant="ghost" size="icon" onClick={onLogout} title="退出登录">
              <LogOut className="h-3.5 w-3.5" />
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
