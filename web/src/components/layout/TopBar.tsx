import {
  Check,
  ChevronDown,
  Cpu,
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
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { ConversationSummary, DeskSummary, ModelsCatalog, RuntimeSnapshot } from "@/lib/types";
import { cn, formatTokensCompact } from "@/lib/utils";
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
  modelsCatalog: ModelsCatalog | null;
  wsState: WsConnectionState;
  onRenameConversation: (title: string) => Promise<void>;
  onBindDesk: (desk: string) => Promise<void>;
  onUpdateRuntime: (patch: { model?: string; thinking?: string; setDefault?: boolean }) => Promise<void>;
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
  modelsCatalog,
  wsState,
  onRenameConversation,
  onBindDesk,
  onUpdateRuntime,
  onNewSession,
  onCompact,
  onReload,
}: TopBarProps) {
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [modelPopoverOpen, setModelPopoverOpen] = useState(false);
  const [modelSearch, setModelSearch] = useState("");
  const [saveAsDefault, setSaveAsDefault] = useState(false);
  const [updatingRuntime, setUpdatingRuntime] = useState(false);

  const isBusy = Boolean(runtime && runtime.turnPhase !== "idle") || Boolean(conversation && conversation.turnPhase !== "idle");
  const activeDesks = desks.filter((d) => !d.archived && d.availability === "available");
  const contextPct =
    runtime?.contextTokens !== undefined && runtime.contextWindow > 0
      ? Math.min(100, Math.round((runtime.contextTokens / runtime.contextWindow) * 100))
      : undefined;

  const filteredModels = (modelsCatalog?.models ?? []).filter((m) => {
    if (!modelSearch.trim()) return true;
    const q = modelSearch.trim().toLowerCase();
    return m.ref.toLowerCase().includes(q) || m.name.toLowerCase().includes(q);
  });

  const applyModelOrThinking = async (patch: { model?: string; thinking?: string }) => {
    setUpdatingRuntime(true);
    try {
      await onUpdateRuntime({ ...patch, setDefault: saveAsDefault });
      if (patch.model) setModelPopoverOpen(false);
    } finally {
      setUpdatingRuntime(false);
    }
  };

  return (
    <header className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border bg-card/85 px-3 backdrop-blur-xs">
      {/* Left: sidebar toggle + title + desk badge */}
      <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
        <Button
          variant="ghost"
          size="icon"
          className="shrink-0"
          onClick={onToggleLeft}
          title={leftOpen ? "折叠侧边栏（Ctrl/⌘+B）" : "展开侧边栏（Ctrl/⌘+B）"}
        >
          <PanelLeft className="h-4 w-4 text-muted-foreground" />
        </Button>

        {conversation ? (
          <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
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
                className="h-7 w-44 text-[13px] font-medium"
              />
            ) : (
              <button
                type="button"
                onClick={() => {
                  setTitleDraft(conversation.title);
                  setEditingTitle(true);
                }}
                title="点击重命名对话"
                className="min-w-0 max-w-[200px] xl:max-w-[260px] truncate rounded px-1.5 py-0.5 text-[13.5px] font-medium text-foreground hover:bg-accent cursor-pointer"
              >
                {conversation.title}
              </button>
            )}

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
                        className="inline-flex shrink-0 max-w-[140px] items-center gap-1 whitespace-nowrap rounded-md border border-border bg-secondary/70 px-2 py-0.5 text-[11.5px] font-medium text-secondary-foreground transition-colors hover:bg-accent disabled:opacity-50 cursor-pointer"
                      >
                        <FolderGit2 className="h-3 w-3 shrink-0 text-muted-foreground" />
                        <span className="truncate">{runtime?.desk ?? conversation.desk}</span>
                        <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />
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
          </div>
        ) : (
          <span className="text-[13px] font-medium text-muted-foreground">Pipiclaw Workbench</span>
        )}
      </div>

      {/* Right: WS badge + Model/Thinking selector + Context pill + Quick actions + Inspector toggle */}
      <div className="flex shrink-0 items-center gap-1.5">
        {wsState !== "open" && (
          <Badge variant="warning" title="实时通道重连中">
            {wsState === "reconnecting" ? "重连中…" : "连接中…"}
          </Badge>
        )}

        {conversation && runtime && (
          <>
            {/* Model & Thinking Popover */}
            <Popover open={modelPopoverOpen} onOpenChange={setModelPopoverOpen}>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  disabled={isBusy}
                  title={isBusy ? "回合进行中不可切换模型" : "切换模型与思考档位"}
                  className="inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border border-border bg-secondary/60 px-2 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50 cursor-pointer"
                >
                  <Cpu className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span className="max-w-[115px] xl:max-w-[170px] truncate font-mono text-[11.5px]">{runtime.model}</span>
                  <span className="shrink-0 rounded bg-card px-1 py-0.2 text-[10.5px] text-muted-foreground">
                    {runtime.thinkingLevel}
                  </span>
                  <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />
                </button>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-[330px] space-y-3 p-3">
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-foreground">思考档位（Thinking）</span>
                    <span className="text-[11px] text-muted-foreground">当前：{runtime.thinkingLevel}</span>
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {(runtime.availableThinkingLevels.length > 0
                      ? runtime.availableThinkingLevels
                      : ["off", "low", "medium", "high"]
                    ).map((level) => (
                      <button
                        key={level}
                        type="button"
                        disabled={updatingRuntime}
                        onClick={() => void applyModelOrThinking({ thinking: level })}
                        className={cn(
                          "rounded-sm border px-1.5 py-0.5 text-[11px] font-medium transition-colors cursor-pointer",
                          runtime.thinkingLevel === level
                            ? "border-primary bg-primary text-primary-foreground"
                            : "border-border bg-secondary/60 text-foreground hover:bg-accent",
                        )}
                      >
                        {level}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="border-t border-border pt-2.5 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-foreground">模型</span>
                    <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground cursor-pointer">
                      <Switch checked={saveAsDefault} onCheckedChange={setSaveAsDefault} />
                      设为全局默认
                    </label>
                  </div>
                  <Input
                    value={modelSearch}
                    onChange={(e) => setModelSearch(e.target.value)}
                    placeholder="搜索模型（provider / id）…"
                    className="h-7 text-xs"
                  />
                  <div className="max-h-56 overflow-y-auto space-y-0.5 pr-0.5">
                    {filteredModels.length === 0 ? (
                      <div className="py-4 text-center text-xs text-muted-foreground">暂无匹配模型</div>
                    ) : (
                      filteredModels.map((m) => {
                        const selected = m.ref === runtime.model;
                        return (
                          <button
                            key={m.ref}
                            type="button"
                            disabled={updatingRuntime}
                            onClick={() => void applyModelOrThinking({ model: m.ref })}
                            className={cn(
                              "flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left transition-colors cursor-pointer",
                              selected ? "bg-accent text-foreground" : "hover:bg-accent/60",
                            )}
                          >
                            <div className="min-w-0">
                              <div className="truncate font-mono text-[11.5px] font-medium">{m.ref}</div>
                              <div className="flex items-center gap-1.5 text-[10.5px] text-muted-foreground">
                                <span>{formatTokensCompact(m.contextWindow)} ctx</span>
                                {m.reasoning && <span>· 推理</span>}
                                {m.vision && <span>· 看图</span>}
                              </div>
                            </div>
                            {selected && <Check className="h-3.5 w-3.5 shrink-0 text-primary" />}
                          </button>
                        );
                      })
                    )}
                  </div>
                </div>
              </PopoverContent>
            </Popover>

            {/* Context usage capsule */}
            <button
              type="button"
              onClick={onOpenContextInspector}
              title="查看上下文构成与用量统计"
              className="hidden sm:inline-flex h-7 items-center gap-1.5 rounded-md border border-border bg-secondary/50 px-2 text-[11.5px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground cursor-pointer"
            >
              <Gauge className="h-3.5 w-3.5" />
              <span className="tabular-nums">
                {contextPct !== undefined ? `${contextPct}%` : "上下文"}
                {runtime.cacheHitRate !== undefined ? ` · 缓存 ${Math.round(runtime.cacheHitRate * 100)}%` : ""}
              </span>
            </button>

            {/* Quick session actions */}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" title="会话快捷操作">
                  <MoreHorizontal className="h-4 w-4 text-muted-foreground" />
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
          title={rightOpen ? "收起右侧检视面板" : "打开右侧检视面板"}
        >
          <PanelRight className="h-4 w-4 text-muted-foreground" />
        </Button>
      </div>
    </header>
  );
}
