import {
  Check,
  ChevronDown,
  FolderGit2,
  Gauge,
  Minimize2,
  MoreHorizontal,
  PanelLeft,
  PanelRight,
  RefreshCw,
  RotateCcw,
  Sparkles,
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
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { ConversationSummary, DeskSummary, RuntimeSnapshot } from "@/lib/types";
import type { WsConnectionState } from "@/lib/ws-client";

interface TopBarProps {
  leftOpen: boolean;
  onToggleLeft: () => void;
  rightOpen: boolean;
  onToggleRight: () => void;
  onOpenContextInspector: () => void;
  conversation: ConversationSummary | null;
  desks: DeskSummary[];
  runtime: RuntimeSnapshot | null;
  wsState: WsConnectionState;
  onRenameConversation: (title: string) => Promise<void>;
  onBindDesk: (desk: string) => Promise<void>;
  onNewSession: () => Promise<void>;
  onCompact: () => Promise<void>;
  onReload: () => Promise<void>;
}

export function TopBar({
  leftOpen,
  onToggleLeft,
  rightOpen,
  onToggleRight,
  onOpenContextInspector,
  conversation,
  desks,
  runtime,
  wsState,
  onRenameConversation,
  onBindDesk,
  onNewSession,
  onCompact,
  onReload,
}: TopBarProps) {
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const isBusy =
    Boolean(runtime && runtime.turnPhase !== "idle") || Boolean(conversation && conversation.turnPhase !== "idle");
  const activeDesks = desks.filter((d) => !d.archived && d.availability === "available");
  const contextPct =
    runtime?.contextTokens !== undefined && runtime.contextWindow > 0
      ? Math.min(100, Math.round((runtime.contextTokens / runtime.contextWindow) * 100))
      : undefined;

  return (
    <header className="flex h-13 shrink-0 items-center gap-1 px-3 text-muted-foreground @[650px]:h-14 @[650px]:gap-2 @[650px]:px-6">
      {!leftOpen && (
        <Button
          variant="ghost"
          size="icon"
          onClick={onToggleLeft}
          aria-label="展开侧边栏"
          title="展开侧边栏（Ctrl/⌘+B）"
        >
          <PanelLeft className="size-[18px]" />
        </Button>
      )}
      {conversation ? (
        <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
          {/* Bound Desk switcher */}
          <Tooltip>
            <TooltipTrigger asChild>
              <div className="shrink-0">
                <DropdownMenu>
                  <DropdownMenuTrigger asChild disabled={isBusy}>
                    <button
                      type="button"
                      disabled={isBusy}
                      title={`当前工位：${runtime?.desk ?? conversation.desk}`}
                      aria-label={`切换工位，当前工位为 ${runtime?.desk ?? conversation.desk}`}
                      className="flex h-9 max-w-[128px] items-center gap-1 rounded-md px-1.5 text-ui hover:bg-accent disabled:opacity-50 @[460px]:h-8"
                    >
                      <FolderGit2 className="size-3.5 shrink-0 @[460px]:hidden" />
                      <span className="max-w-[72px] truncate @[460px]:max-w-none">
                        {runtime?.desk ?? conversation.desk}
                      </span>
                      <ChevronDown className="hidden size-3.5 shrink-0 @[460px]:block" />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start">
                    <DropdownMenuLabel>切换当前对话绑定的工位</DropdownMenuLabel>
                    <DropdownMenuSeparator />
                    {activeDesks.map((d) => (
                      <DropdownMenuItem
                        key={d.name}
                        onSelect={() => void onBindDesk(d.name)}
                        className="justify-between"
                      >
                        <span>{d.name}</span>
                        {d.name === (runtime?.desk ?? conversation.desk) && <Check className="h-3.5 w-3.5" />}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </TooltipTrigger>
            {isBusy && <TooltipContent>回合进行中不能切换工位</TooltipContent>}
          </Tooltip>
          <span aria-hidden="true" className="hidden text-input @[460px]:inline">
            /
          </span>
          {editingTitle ? (
            <Input
              value={titleDraft}
              onChange={(e) => setTitleDraft(e.target.value)}
              onBlur={() => {
                const next = titleDraft.trim();
                setEditingTitle(false);
                if (next && next !== conversation.title) void onRenameConversation(next);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  const next = titleDraft.trim();
                  setEditingTitle(false);
                  if (next && next !== conversation.title) void onRenameConversation(next);
                }
                if (e.key === "Escape") setEditingTitle(false);
              }}
              autoFocus
              className="h-7 w-full text-ui font-medium"
            />
          ) : (
            <button
              type="button"
              onClick={() => {
                setTitleDraft(conversation.title);
                setEditingTitle(true);
              }}
              title="点击重命名对话"
              className="min-h-8 min-w-10 appearance-none truncate rounded-md border-0 bg-transparent px-1.5 py-1 text-left text-sm @[460px]:text-reading font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring cursor-pointer"
            >
              {conversation.title}
            </button>
          )}
        </div>
      ) : (
        <span className="flex-1 text-sm font-medium">Pipiclaw</span>
      )}

      <div className="flex shrink-0 items-center gap-1.5">
        {runtime?.fallback && (
          <Badge
            variant="warning"
            className="hidden max-w-[260px] truncate @[560px]:inline-flex"
            title={`备用模型生效中（主模型 ${runtime.fallback.primary} 冷却中）`}
          >
            备用模型生效中（主模型 {runtime.fallback.primary} 冷却中）
          </Badge>
        )}
        {wsState !== "open" && (
          <Badge variant="warning" title="实时通道重连中">
            {wsState === "reconnecting" ? "重连中…" : "连接中…"}
          </Badge>
        )}

        {conversation && runtime && (
          <>
            {/* Context usage capsule */}
            <button
              type="button"
              onClick={onOpenContextInspector}
              title="查看上下文构成与用量统计"
              className="hidden h-8 items-center gap-1.5 rounded-md px-2 text-xs tabular-nums hover:bg-accent hover:text-foreground @[440px]:flex"
            >
              {contextPct === undefined ? (
                <Gauge className="size-4" />
              ) : (
                <span
                  aria-hidden
                  className="size-4 rounded-full [mask:radial-gradient(transparent_47%,black_51%)]"
                  style={{ background: `conic-gradient(var(--foreground) ${contextPct}%, var(--input) 0)` }}
                />
              )}
              {contextPct !== undefined ? `${contextPct}%` : "上下文"}
              {runtime.cacheHitRate !== undefined && (
                <span className="hidden @[650px]:inline">· 缓存 {Math.round(runtime.cacheHitRate * 100)}%</span>
              )}
            </button>

            {/* Quick session actions */}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" aria-label="会话快捷操作" title="会话快捷操作">
                  <MoreHorizontal className="size-[18px] text-muted-foreground" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={() => void onNewSession()}>
                  <RotateCcw className="h-3.5 w-3.5" /> 开启新会话（/new）
                </DropdownMenuItem>
                <DropdownMenuItem disabled={isBusy} onSelect={() => void onCompact()}>
                  <Minimize2 className="h-3.5 w-3.5" /> 压缩上下文（/compact）
                </DropdownMenuItem>
                <DropdownMenuItem disabled={isBusy} onSelect={() => void onReload()}>
                  <RefreshCw className="h-3.5 w-3.5" /> 热重载资源（/reload）
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={onOpenContextInspector}>
                  <Sparkles className="h-3.5 w-3.5" /> 上下文与用量详情
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        )}

        <Button
          variant={rightOpen ? "secondary" : "ghost"}
          size="icon"
          onClick={onToggleRight}
          aria-label={rightOpen ? "收起右侧检视面板" : "打开右侧检视面板"}
          title={rightOpen ? "收起右侧检视面板" : "打开右侧检视面板"}
        >
          <PanelRight className="size-[18px] text-muted-foreground" />
        </Button>
      </div>
    </header>
  );
}
