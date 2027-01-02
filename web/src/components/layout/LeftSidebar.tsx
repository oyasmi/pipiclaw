import {
  Activity,
  Archive,
  ArchiveRestore,
  Blocks,
  BookOpen,
  CalendarClock,
  Check,
  ChevronDown,
  CircleAlert,
  Edit3,
  FolderCog,
  Layers,
  ListChecks,
  LoaderCircle,
  LogOut,
  Mail,
  MailOpen,
  MessageSquare,
  Monitor,
  Moon,
  MoreHorizontal,
  PanelLeft,
  Pin,
  PinOff,
  Plus,
  Search,
  Settings,
  SquarePen,
  Sun,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { BrandMark } from "@/components/ui/brand-mark";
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
import { SidebarHistorySearch } from "./SidebarHistorySearch";

interface LeftSidebarProps {
  onClose: () => void;
  activeView: PrimaryView;
  onSelectView: (view: PrimaryView) => void;
  navCounts: {
    waitingTasks: number;
    activeTasks: number;
    runningWork: number;
    failedMcp: number;
  };
  desks: DeskSummary[];
  effectiveDesk: string;
  selectedDeskFilter: string | null; // null = all desks
  onSelectDeskFilter: (desk: string | null) => void;
  conversations: ConversationSummary[];
  hasMoreConversations?: boolean;
  loadingMoreConversations?: boolean;
  onLoadMoreConversations?: () => void;
  activeConversationId: string | null;
  onSelectConversation: (id: string) => void;
  onNavigateTask?: (taskId: string) => void;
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
  onSettings?: () => void;
  onLogout: () => void;
}

export function LeftSidebar({
  onClose,
  activeView,
  onSelectView,
  navCounts,
  desks,
  effectiveDesk,
  selectedDeskFilter,
  onSelectDeskFilter,
  conversations,
  hasMoreConversations = false,
  loadingMoreConversations = false,
  onLoadMoreConversations,
  activeConversationId,
  onSelectConversation,
  onNavigateTask,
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
  onSettings,
  onLogout,
}: LeftSidebarProps) {
  const [deskMenuOpen, setDeskMenuOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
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

  const activeRowRef = useRef<HTMLDivElement>(null);
  const convCountsByDesk = useMemo(() => {
    const map = new Map<string, number>();
    for (const c of conversations) map.set(c.desk, (map.get(c.desk) ?? 0) + 1);
    return map;
  }, [conversations]);

  useEffect(() => {
    if (!searchOpen && activeConversationId) {
      activeRowRef.current?.scrollIntoView?.({ block: "nearest" });
    }
  }, [searchOpen, activeConversationId]);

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
    const active = activeView === "chat" && conv.id === activeConversationId;
    const busy = conv.turnPhase !== "idle";
    const isRenaming = renamingId === conv.id;

    return (
      <div
        key={conv.id}
        ref={active ? activeRowRef : undefined}
        className={cn(
          "group relative flex items-center rounded-md hover:bg-accent/60",
          active && "bg-accent hover:bg-accent",
        )}
      >
        {isRenaming ? (
          <Input
            value={renameDraft}
            onChange={(e) => setRenameDraft(e.target.value)}
            onBlur={() => void commitRename(conv.id)}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
              if (e.key === "Escape") setRenamingId(null);
            }}
            autoFocus
            aria-label="对话标题"
          />
        ) : (
          <button
            type="button"
            onClick={() => onSelectConversation(conv.id)}
            aria-current={active || undefined}
            title={conv.title}
            className="min-w-0 flex-1 rounded-md py-2 pl-3 pr-10 text-left pointer-coarse:pr-14"
          >
            <div
              className={cn(
                "truncate text-sm",
                active || conv.unread ? "font-medium text-foreground" : "text-sidebar-foreground",
              )}
            >
              {conv.title}
            </div>
            <div className="truncate text-xs text-muted-foreground">
              {!selectedDeskFilter && <>{conv.desk} · </>}
              {formatRelativeTimeZh(conv.updatedAt)}
            </div>
            {search.trim() && (
              <div className="mt-1 line-clamp-2 break-all text-xs text-muted-foreground">{conv.lastPreview}</div>
            )}
            <span className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground group-hover:invisible group-focus-within:invisible pointer-coarse:right-9 pointer-coarse:group-hover:visible">
              {busy ? (
                <LoaderCircle aria-label="运行中" className="size-4 animate-spin text-info" />
              ) : conv.hasError ? (
                <CircleAlert aria-label="上轮回复异常" className="size-4 text-destructive" />
              ) : !active && conv.unread ? (
                <span aria-label="有未读更新" className="block size-2 rounded-full bg-info" />
              ) : conv.pinned ? (
                <Pin aria-label="已置顶" className="size-3.5" />
              ) : null}
            </span>
          </button>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="对话操作"
              onClick={(e) => e.stopPropagation()}
              className="absolute right-1 rounded-md p-1.5 text-muted-foreground opacity-0 transition-opacity hover:bg-card hover:text-foreground group-hover:opacity-100 group-focus-within:opacity-100 pointer-coarse:opacity-100 data-[state=open]:opacity-100 cursor-pointer"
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
            <DropdownMenuItem destructive disabled={busy} onSelect={() => void onDeleteConversation(conv.id)}>
              <Trash2 className="h-3.5 w-3.5" />
              {busy ? "运行中不可删除" : "删除对话"}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-col text-sidebar-foreground">
      <div className="flex h-14 shrink-0 items-center gap-2 px-5">
        <BrandMark />
        <span className="flex-1 text-lg font-semibold tracking-tight text-foreground">Pipiclaw</span>
        <Button size="icon" variant="ghost" onClick={onClose} aria-label="折叠侧边栏" title="折叠侧边栏（Ctrl/⌘+B）">
          <PanelLeft className="size-[18px]" />
        </Button>
      </div>
      <div className="min-h-0 overflow-y-auto px-3 pb-2 [@media(min-height:640px)]:flex [@media(min-height:640px)]:flex-col">
        <div className="shrink-0">
          <DropdownMenu open={deskMenuOpen} onOpenChange={setDeskMenuOpen}>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className="flex min-h-10 w-full min-w-0 items-center justify-between gap-2 rounded-md border border-border bg-card px-2.5 py-1.5 text-left transition-colors hover:bg-accent cursor-pointer"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <Layers className="h-4 w-4 shrink-0 text-muted-foreground" />
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium text-foreground">
                      {selectedDeskFilter ?? "全部工位"}
                    </div>
                    {selectedDeskObj && (
                      <div className="truncate font-mono text-xs text-muted-foreground">{selectedDeskObj.cwd}</div>
                    )}
                  </div>
                </div>
                <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent className="w-[248px]" align="start">
              <DropdownMenuLabel>工位</DropdownMenuLabel>
              <DropdownMenuItem onSelect={() => onSelectDeskFilter(null)}>
                <span className="flex flex-1 items-center gap-1.5">
                  <Check
                    className={cn("h-3.5 w-3.5 shrink-0", selectedDeskFilter === null ? "opacity-100" : "opacity-0")}
                  />
                  <span>全部工位</span>
                </span>
                <span className="text-xs text-muted-foreground tabular-nums">{conversations.length}</span>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              {activeDesks.map((desk) => (
                <div key={desk.name} className="flex items-center gap-0.5">
                  <DropdownMenuItem
                    onSelect={() => onSelectDeskFilter(desk.name)}
                    className="min-w-0 flex-1 justify-between"
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      <Check
                        className={cn(
                          "h-3.5 w-3.5 shrink-0",
                          selectedDeskFilter === desk.name ? "opacity-100" : "opacity-0",
                        )}
                      />
                      <div className="min-w-0">
                        <div className="truncate font-medium">{desk.name}</div>
                        {desk.customCwd && (
                          <div className="truncate font-mono text-xs text-muted-foreground">{desk.customCwd}</div>
                        )}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {desk.activeTasks > 0 && <Badge variant="info">{desk.activeTasks} 任务</Badge>}
                      <span className="text-xs text-muted-foreground tabular-nums">
                        {convCountsByDesk.get(desk.name) ?? 0}
                      </span>
                    </div>
                  </DropdownMenuItem>
                  <button
                    type="button"
                    aria-label={`配置工位 ${desk.name} 工作目录`}
                    title={`配置工位「${desk.name}」工作目录`}
                    onClick={(e) => {
                      e.stopPropagation();
                      setDeskMenuOpen(false);
                      onOpenDeskCwd(desk);
                    }}
                    className="mr-1 inline-flex size-7 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground cursor-pointer"
                  >
                    <FolderCog className="h-3.5 w-3.5" />
                  </button>
                </div>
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
                      <span className="flex items-center gap-1 text-xs">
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
                title={
                  canCreateDesk ? "创建新的独立工位" : "当前密钥仅授权指定工位，需使用 --all-desks 密钥或本机创建新工位"
                }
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

          <nav aria-label="主视图导航" className="mt-3 space-y-0.5">
            {[
              { id: "chat" as const, label: "对话", icon: MessageSquare },
              {
                id: "tasks" as const,
                label: "任务",
                icon: ListChecks,
                badge:
                  navCounts.waitingTasks > 0
                    ? { text: String(navCounts.waitingTasks), cls: "bg-attention text-warning" }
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
                    ? { text: String(navCounts.runningWork), cls: "text-muted-foreground" }
                    : undefined,
              },
              { id: "memory" as const, label: "记忆与日记", icon: BookOpen },
              { id: "events" as const, label: "事件与触发器", icon: CalendarClock },
              {
                id: "skills-mcp" as const,
                label: "技能、角色与 MCP",
                icon: Blocks,
                badge:
                  navCounts.failedMcp > 0
                    ? { text: String(navCounts.failedMcp), cls: "bg-destructive text-destructive-foreground" }
                    : undefined,
              },
            ].map((item) => {
              const Icon = item.icon;
              const active = activeView === item.id;
              return (
                <div
                  key={item.id}
                  className={cn(
                    "flex items-center rounded-md transition-colors hover:bg-accent/60",
                    active && "bg-primary/12 text-primary-text hover:bg-primary/15 dark:bg-primary/18",
                  )}
                >
                  <button
                    type="button"
                    data-testid={`nav-${item.id}`}
                    aria-current={active ? "page" : undefined}
                    onClick={() => onSelectView(item.id)}
                    className={cn(
                      "flex h-9 min-w-0 flex-1 items-center gap-3 rounded-md px-3 text-left text-sm pointer-coarse:h-10",
                      active && "font-medium",
                    )}
                  >
                    <Icon className="size-[17px] shrink-0" />
                    <span className="flex-1 truncate">{item.label}</span>
                    {item.badge && (
                      <span className={cn("rounded-sm px-1.5 text-xs tabular-nums", item.badge.cls)}>
                        {item.badge.text}
                      </span>
                    )}
                  </button>
                  {item.id === "chat" && (
                    <Button
                      size="icon"
                      variant="ghost"
                      className="mr-1 hover:bg-background/70"
                      onClick={onNewConversation}
                      aria-label="新建对话"
                      title="新建对话（Ctrl/⌘+N）"
                    >
                      <SquarePen className="size-4" />
                    </Button>
                  )}
                </div>
              );
            })}
          </nav>

          <div className="mb-1 mt-4 flex h-8 items-center justify-between pl-3 pr-1 text-xs text-muted-foreground">
            最近对话
            <Button
              size="icon"
              variant="ghost"
              aria-label={searchOpen ? "关闭搜索" : "搜索对话"}
              title={searchOpen ? "关闭搜索" : "搜索对话"}
              aria-expanded={searchOpen}
              onClick={() => {
                setSearchOpen(!searchOpen);
                setSearch("");
              }}
            >
              {searchOpen ? <X className="size-4" /> : <Search className="size-4" />}
            </Button>
          </div>
          {searchOpen && (
            <div className="mb-1 border-b border-border/60 pb-2.5">
              <Input
                autoFocus
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    setSearch("");
                    setSearchOpen(false);
                  }
                }}
                placeholder="搜索标题、消息或工位…"
              />
            </div>
          )}
        </div>
        {filteredConversations.length === 0 && search.trim().length < 2 ? (
          <div className="px-3 py-8 text-center text-xs text-muted-foreground">
            <p>{search.trim() ? "没有匹配的对话。" : "暂无对话。"}</p>
            <Button size="sm" variant="secondary" className="mt-2.5" onClick={onNewConversation}>
              <Plus className="h-3.5 w-3.5" /> 开始新对话
            </Button>
          </div>
        ) : (
          <div className="min-h-0 space-y-0.5 pt-2 pb-4 [mask-image:linear-gradient(to_bottom,transparent,black_10px,black_calc(100%-18px),transparent)] [@media(min-height:640px)]:overflow-y-auto">
            {pinned.map(renderConversationRow)}
            {regular.map(renderConversationRow)}
            {hasMoreConversations && onLoadMoreConversations && !search.trim() && (
              <div className="px-2 pt-2">
                <Button
                  size="sm"
                  variant="ghost"
                  className="w-full text-xs text-muted-foreground"
                  disabled={loadingMoreConversations}
                  onClick={onLoadMoreConversations}
                >
                  {loadingMoreConversations ? "正在加载…" : "加载更多对话"}
                </Button>
              </div>
            )}
            {searchOpen && search.trim().length >= 2 && (
              <SidebarHistorySearch
                desk={effectiveDesk}
                query={search}
                onSelectConversation={onSelectConversation}
                onSelectTask={onNavigateTask}
              />
            )}
          </div>
        )}
      </div>

      {/* Footer: principal, settings, theme, account */}
      <div className="mx-4 mt-auto flex min-h-14 shrink-0 items-center gap-2 border-t px-1 text-xs text-muted-foreground">
        <span className="grid size-7 shrink-0 place-items-center rounded-full bg-primary/12 font-semibold text-primary-text">
          {(principal?.name ?? "local").slice(0, 1).toUpperCase()}
        </span>
        <div className="min-w-0 flex-1 truncate text-ui font-medium text-foreground">{principal?.name ?? "local"}</div>
        <div className="flex items-center gap-0.5">
          {onSettings && (
            <Button
              variant="ghost"
              size="icon"
              onClick={onSettings}
              aria-label="设置"
              title="设置（Ctrl/⌘+,）"
              aria-keyshortcuts="Control+, Meta+,"
            >
              <Settings className="size-4" />
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon"
            onClick={cycleTheme}
            aria-label="切换浅色 / 深色主题"
            title="切换主题（浅色 / 深色）"
          >
            {theme === "dark" ? (
              <Moon className="h-3.5 w-3.5" />
            ) : theme === "light" ? (
              <Sun className="h-3.5 w-3.5" />
            ) : (
              <Monitor className="h-3.5 w-3.5" />
            )}
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon" aria-label="显示与账户" title="显示与账户">
                <MoreHorizontal className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuLabel>Pipiclaw v{version}</DropdownMenuLabel>
              <DropdownMenuItem onSelect={() => onThemeChange("system")}>
                <Monitor className="size-4" />
                跟随系统主题
              </DropdownMenuItem>
              {!principal?.local && (
                <DropdownMenuItem onSelect={onLogout}>
                  <LogOut className="size-4" />
                  退出登录
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
    </div>
  );
}
