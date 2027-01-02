import { AlertTriangle, ArrowLeft, Bot, Loader2, Plug, Plus, RefreshCw, RotateCcw, Sparkles } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { InlineText } from "@/components/chat/InlineText";
import { MarkdownView } from "@/components/chat/MarkdownView";
import { ViewHeader } from "@/components/layout/ViewHeader";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { api } from "@/lib/api-client";
import { formatApiErrorZh, formatSkillDiagnosticMessageZh, skillDiagnosticTypeLabelZh } from "@/lib/labels";
import type { McpServerStatus, SkillDetailResponse, SkillsListResponse } from "@/lib/review-types";
import { useSplitPane } from "@/lib/use-split-pane";
import { cn, formatLocalTimestampShort, parseMarkdownFrontmatter } from "@/lib/utils";
import type { WsConnectionState } from "@/lib/ws-client";
import { SubAgentsTab } from "./SubAgentsTab";

interface SkillsMcpViewProps {
  refreshToken: number;
  wsState?: WsConnectionState;
  leftOpen?: boolean;
  onToggleLeft?: () => void;
  rightOpen?: boolean;
  onToggleRight?: () => void;
  onManage?: (id?: string) => void;
  onMcpUpdated?: (servers: McpServerStatus[]) => void;
}

export function mcpStateDot(server: McpServerStatus): {
  dot: string;
  label: string;
  badge: "success" | "info" | "destructive" | "outline" | "warning";
} {
  if (!server.enabled) return { dot: "bg-muted-foreground/40", label: "已禁用", badge: "outline" };
  switch (server.state) {
    case "connected":
      return { dot: "bg-emerald-500", label: "已连接", badge: "success" };
    case "connecting":
      return { dot: "bg-blue-500 animate-pulse", label: "连接中", badge: "info" };
    case "failed":
      return { dot: "bg-destructive", label: "异常", badge: "destructive" };
    case "disconnected":
      return { dot: "bg-amber-500", label: "已断开", badge: "warning" };
    case "closed":
      return { dot: "bg-muted-foreground/50", label: "已关闭", badge: "outline" };
    default:
      return { dot: "bg-slate-400", label: "待连接（按需启动）", badge: "outline" };
  }
}

export function SkillsMcpView({
  refreshToken,
  wsState,
  leftOpen,
  onToggleLeft,
  rightOpen,
  onToggleRight,
  onManage,
  onMcpUpdated,
}: SkillsMcpViewProps) {
  const [activeTab, setActiveTab] = useState<"mcp" | "skills" | "subagents">("mcp");
  const [localRefreshTick, setLocalRefreshTick] = useState(0);
  const [skillsData, setSkillsData] = useState<SkillsListResponse | null>(null);
  const [selectedSkill, setSelectedSkill] = useState<SkillDetailResponse | null>(null);
  const [mcpServers, setMcpServers] = useState<McpServerStatus[]>([]);
  const [mcpRefreshedAt, setMcpRefreshedAt] = useState<string>("");
  const [loading, setLoading] = useState(false);
  const [reloadingMcp, setReloadingMcp] = useState(false);
  const skillsPane = useSplitPane(760);

  const loadAbortRef = useRef<AbortController | null>(null);
  const skillAbortRef = useRef<AbortController | null>(null);

  const loadAll = useCallback(async () => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    setLoading(true);
    try {
      const [sk, mcp] = await Promise.all([api.listSkills(controller.signal), api.getMcpStatus(controller.signal)]);
      if (controller.signal.aborted) return;
      setSkillsData(sk);
      const sortedServers = [...mcp.servers].sort((a, b) => a.name.localeCompare(b.name));
      setMcpServers(sortedServers);
      setMcpRefreshedAt(mcp.refreshedAt);
      onMcpUpdated?.(sortedServers);
    } catch (err) {
      if (controller.signal.aborted) return;
      toast.error(formatApiErrorZh(err, "加载 Skills 与 MCP 状态失败"));
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [onMcpUpdated]);

  useEffect(
    () => () => {
      loadAbortRef.current?.abort();
      skillAbortRef.current?.abort();
    },
    [],
  );

  useEffect(() => {
    void loadAll();
  }, [loadAll, refreshToken]);

  useEffect(() => {
    if (activeTab === "skills" && skillsPane.split && !selectedSkill && skillsData?.skills.length) {
      void handleOpenSkill(skillsData.skills[0]!.name, false);
    }
  }, [activeTab, skillsPane.split, selectedSkill, skillsData]);

  const handleOpenSkill = async (name: string, openDetail = true) => {
    if (openDetail) skillsPane.openDetail();
    skillAbortRef.current?.abort();
    const controller = new AbortController();
    skillAbortRef.current = controller;
    try {
      const detail = await api.getSkillDetail(name, controller.signal);
      if (controller.signal.aborted) return;
      setSelectedSkill(detail);
    } catch (err) {
      if (controller.signal.aborted) return;
      toast.error(formatApiErrorZh(err, "读取 SKILL.md 失败"));
    }
  };

  const handleReloadMcp = async () => {
    setReloadingMcp(true);
    try {
      const res = await api.reloadMcp();
      const sortedServers = [...res.servers].sort((a, b) => a.name.localeCompare(b.name));
      setMcpServers(sortedServers);
      setMcpRefreshedAt(res.refreshedAt);
      onMcpUpdated?.(sortedServers);
      toast.success("已热重载 MCP 配置");
    } catch (err) {
      toast.error(formatApiErrorZh(err, "重载 MCP 失败"));
    } finally {
      setReloadingMcp(false);
    }
  };

  const failedCount = mcpServers.filter((s) => s.enabled && s.state === "failed").length;
  const parsedSkillDoc = useMemo(
    () => (selectedSkill ? parseMarkdownFrontmatter(selectedSkill.content) : null),
    [selectedSkill],
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      <ViewHeader
        title="技能、角色与 MCP"
        wsState={wsState}
        leftOpen={leftOpen}
        onToggleLeft={onToggleLeft}
        rightOpen={rightOpen}
        onToggleRight={onToggleRight}
        status={
          <div className="flex items-center gap-1.5">
            <Badge variant="secondary">全局</Badge>
            {failedCount > 0 && <Badge variant="destructive">{failedCount} 台 MCP 异常</Badge>}
          </div>
        }
      >
        {activeTab === "mcp" && onManage && (
          <Button size="sm" variant="outline" aria-label="添加服务器" title="添加服务器" onClick={() => onManage()}>
            <Plus className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">添加服务器</span>
          </Button>
        )}
        <Button
          size="icon"
          aria-label="刷新"
          title="刷新"
          variant="ghost"
          onClick={() => {
            void loadAll();
            setLocalRefreshTick((n) => n + 1);
          }}
          disabled={loading}
        >
          <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
        </Button>
      </ViewHeader>

      <Tabs
        value={activeTab}
        onValueChange={(v) => setActiveTab(v as "mcp" | "skills" | "subagents")}
        className="flex min-h-0 flex-1 flex-col"
      >
        <div className="shrink-0 border-b px-4 @[650px]:px-6">
          <TabsList>
            <TabsTrigger value="mcp" className="gap-1.5">
              <Plug className="h-3.5 w-3.5" /> MCP 服务器 ({mcpServers.length})
            </TabsTrigger>
            <TabsTrigger value="skills" className="gap-1.5">
              <Sparkles className="h-3.5 w-3.5" /> Skills ({skillsData?.skills.length ?? 0})
            </TabsTrigger>
            <TabsTrigger value="subagents" className="gap-1.5">
              <Bot className="h-3.5 w-3.5" /> 子代理角色
            </TabsTrigger>
          </TabsList>
        </div>

        <div className="@container flex min-h-0 flex-1 flex-col overflow-hidden">
          {/* 1. MCP Servers */}
          <TabsContent value="mcp" className="flex-1 overflow-y-auto p-4">
            <div className="space-y-4 max-w-4xl">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span>仅展示本地快照，调用工具时按需建立连接</span>
                  {mcpRefreshedAt && (
                    <span className="font-mono text-xs tabular-nums" title={mcpRefreshedAt}>
                      更新于 {formatLocalTimestampShort(mcpRefreshedAt)}
                    </span>
                  )}
                </div>
                {onManage && (
                  <Button size="sm" variant="outline" disabled={reloadingMcp} onClick={() => void handleReloadMcp()}>
                    <RotateCcw className={cn("h-3.5 w-3.5", reloadingMcp && "animate-spin")} />
                    热重载 MCP
                  </Button>
                )}
              </div>

              {loading && mcpServers.length === 0 ? (
                <div className="flex items-center justify-center py-10 text-xs text-muted-foreground">
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" /> 读取 MCP 状态…
                </div>
              ) : mcpServers.length === 0 ? (
                <div className="rounded-xl border border-dashed border-border py-10 text-center text-xs text-muted-foreground space-y-3">
                  <p>
                    尚未在 <code className="font-mono">config.jsonc</code> 的{" "}
                    <code className="font-mono">tools.mcp</code> 中配置 MCP 服务器。
                  </p>
                  {onManage && (
                    <Button size="sm" variant="outline" onClick={() => onManage()}>
                      添加服务器
                    </Button>
                  )}
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-3 @[680px]:grid-cols-2">
                  {mcpServers.map((server) => {
                    const status = mcpStateDot(server);
                    return (
                      <div
                        key={server.name}
                        data-testid={`mcp-card-${server.name}`}
                        className="flex flex-col gap-2.5 rounded-lg border border-border/60 bg-secondary/50 p-4 text-sm"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2">
                            <span className={cn("h-2.5 w-2.5 shrink-0 rounded-full", status.dot)} />
                            <span className="truncate font-mono text-ui font-medium text-foreground">
                              {server.name}
                            </span>
                            <Badge variant="outline" className="font-mono text-xs">
                              {server.transport === "http" ? "HTTP" : server.transport}
                            </Badge>
                          </div>
                          <Badge variant={status.badge}>{status.label}</Badge>
                        </div>

                        {server.description && <p className="text-muted-foreground">{server.description}</p>}

                        <div className="mt-auto space-y-2.5">
                          <div className="rounded-md bg-secondary/65 px-2.5 py-1.5 font-mono text-xs text-foreground break-all">
                            {server.target}
                          </div>

                          {server.error && (
                            <div className="rounded-md border border-destructive/30 bg-destructive/8 px-2.5 py-1.5 text-xs text-destructive">
                              {server.error}
                            </div>
                          )}

                          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                              {server.toolCount !== undefined && <span>已缓存工具：{server.toolCount}</span>}
                              {server.missingEnvVars && server.missingEnvVars.length > 0 && (
                                <Badge variant="warning">缺失环境变量：{server.missingEnvVars.join(", ")}</Badge>
                              )}
                            </div>
                            {onManage && (
                              <Button size="sm" variant="outline" onClick={() => onManage(server.name)}>
                                编辑
                              </Button>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </TabsContent>

          {/* 2. Skills */}
          <TabsContent value="skills" className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {skillsData && skillsData.diagnostics.length > 0 && (
              <div className="shrink-0 border-b border-border bg-attention/50 px-4 py-3 text-xs space-y-1.5">
                <div className="flex items-center gap-1.5 font-medium text-warning">
                  <AlertTriangle className="h-3.5 w-3.5" /> 加载诊断（{skillsData.diagnostics.length}）
                </div>
                {skillsData.diagnostics.map((d, idx) => (
                  <div key={idx} className="text-xs text-foreground">
                    <Badge variant="outline" className="mr-1.5 text-xs">
                      {skillDiagnosticTypeLabelZh(d.type)}
                    </Badge>
                    {d.name ? <span className="font-mono mr-1.5">{d.name}：</span> : null}
                    {formatSkillDiagnosticMessageZh(d.type, d.message)}
                  </div>
                ))}
              </div>
            )}

            <div ref={skillsPane.paneRef} className="flex min-h-0 flex-1">
              <div
                className={cn(
                  "min-h-0 min-w-0 w-full overflow-y-auto bg-background p-3 space-y-1.5",
                  skillsPane.split || !skillsPane.detailOpen || !selectedSkill ? "block" : "hidden",
                  skillsPane.split ? "w-[300px] shrink-0 border-r border-border" : "flex-1",
                )}
              >
                {skillsData?.skills.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-border py-10 text-center text-xs text-muted-foreground">
                    未在 <code className="font-mono">workspace/skills/</code> 或{" "}
                    <code className="font-mono">~/.agents/skills/</code> 发现可用 Skills。
                  </div>
                ) : (
                  skillsData?.skills.map((skill) => (
                    <button
                      key={skill.name}
                      type="button"
                      onClick={() => void handleOpenSkill(skill.name)}
                      className={cn(
                        "w-full rounded-md p-3 text-left text-sm transition-colors cursor-pointer space-y-1",
                        skillsPane.split && selectedSkill?.skill.name === skill.name
                          ? "bg-accent/70"
                          : "hover:bg-secondary",
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate font-mono font-medium text-foreground">{skill.name}</span>
                        <div className="flex shrink-0 items-center gap-1">
                          <Badge variant={skill.source === "workspace" ? "info" : "secondary"}>
                            {skill.source === "workspace" ? "工作区" : "共享"}
                          </Badge>
                          {skill.shadowedCount > 0 && <Badge variant="warning">覆盖 {skill.shadowedCount}</Badge>}
                        </div>
                      </div>
                      <p className="line-clamp-2 text-xs text-muted-foreground">
                        <InlineText text={skill.description} />
                      </p>
                      <div className="truncate font-mono text-xs text-muted-foreground">{skill.filePath}</div>
                    </button>
                  ))
                )}
              </div>

              <div
                className={cn(
                  "min-h-0 min-w-0 flex-1 overflow-y-auto p-5",
                  skillsPane.split || (skillsPane.detailOpen && selectedSkill) ? "block" : "hidden",
                )}
              >
                {!skillsPane.split && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="-ml-2 mb-3"
                    onClick={() => skillsPane.setDetailOpen(false)}
                  >
                    <ArrowLeft className="size-4" /> 返回 Skills 列表
                  </Button>
                )}
                {selectedSkill && parsedSkillDoc ? (
                  <div className="min-w-0 max-w-3xl space-y-3">
                    <div className="border-b border-border pb-2.5 space-y-1.5">
                      <div className="font-mono text-base font-medium text-foreground">{selectedSkill.skill.name}</div>
                      <div className="break-all font-mono text-xs text-muted-foreground">
                        {selectedSkill.skill.filePath}
                      </div>
                      {parsedSkillDoc.fields.length > 0 && (
                        <div className="flex flex-wrap gap-1.5 pt-1">
                          {parsedSkillDoc.fields
                            .filter((f) => f.key !== "name")
                            .map((f) => (
                              <span
                                key={f.key}
                                className="rounded bg-secondary/65 px-2 py-0.5 text-xs text-muted-foreground"
                              >
                                <span className="font-mono text-foreground">{f.key}:</span>{" "}
                                <InlineText text={f.value} />
                              </span>
                            ))}
                        </div>
                      )}
                    </div>
                    <MarkdownView content={parsedSkillDoc.body} />
                  </div>
                ) : (
                  <div className="py-16 text-center text-xs text-muted-foreground">
                    点击左侧任意 Skill 预览其 <code className="font-mono">SKILL.md</code> 说明。
                  </div>
                )}
              </div>
            </div>
          </TabsContent>

          {/* 3. Sub-Agent Roles */}
          <TabsContent value="subagents" className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <SubAgentsTab refreshToken={refreshToken + localRefreshTick} />
          </TabsContent>
        </div>
      </Tabs>
    </div>
  );
}
