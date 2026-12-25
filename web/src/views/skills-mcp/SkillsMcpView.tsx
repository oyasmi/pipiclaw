import {
  AlertTriangle,
  Loader2,
  PanelLeft,
  Plug,
  RefreshCw,
  Sparkles,
  Wrench,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { MarkdownView } from "@/components/chat/MarkdownView";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { api } from "@/lib/api-client";
import type { McpServerStatus, SkillDetailResponse, SkillsListResponse } from "@/lib/review-types";
import { cn, formatLocalTimestampShort, parseMarkdownFrontmatter } from "@/lib/utils";

interface SkillsMcpViewProps {
  refreshToken: number;
  leftOpen?: boolean;
  onToggleLeft?: () => void;
  onMcpUpdated?: (servers: McpServerStatus[]) => void;
}

function mcpStateDot(server: McpServerStatus): { dot: string; label: string; badge: "success" | "info" | "destructive" | "outline" | "warning" } {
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
      return { dot: "bg-slate-400", label: "休眠就绪（idle）", badge: "outline" };
  }
}

export function SkillsMcpView({ refreshToken, leftOpen, onToggleLeft, onMcpUpdated }: SkillsMcpViewProps) {
  const [skillsData, setSkillsData] = useState<SkillsListResponse | null>(null);
  const [selectedSkill, setSelectedSkill] = useState<SkillDetailResponse | null>(null);
  const [mcpServers, setMcpServers] = useState<McpServerStatus[]>([]);
  const [mcpRefreshedAt, setMcpRefreshedAt] = useState<string>("");
  const [loading, setLoading] = useState(false);
  const [reloadingMcp, setReloadingMcp] = useState(false);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [sk, mcp] = await Promise.all([api.listSkills(), api.getMcpStatus()]);
      setSkillsData(sk);
      setMcpServers(mcp.servers);
      setMcpRefreshedAt(mcp.refreshedAt);
      onMcpUpdated?.(mcp.servers);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "加载 Skills 与 MCP 状态失败");
    } finally {
      setLoading(false);
    }
  }, [onMcpUpdated]);

  useEffect(() => {
    void loadAll();
  }, [loadAll, refreshToken]);

  const handleOpenSkill = async (name: string) => {
    try {
      const detail = await api.getSkillDetail(name);
      setSelectedSkill(detail);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "读取 SKILL.md 失败");
    }
  };

  const handleReloadMcp = async () => {
    setReloadingMcp(true);
    try {
      const res = await api.reloadMcp();
      setMcpServers(res.servers);
      setMcpRefreshedAt(res.refreshedAt);
      onMcpUpdated?.(res.servers);
      toast.success("已热重载 MCP 配置");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "重载 MCP 失败");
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
          <Wrench className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="truncate text-[13.5px] font-medium text-foreground">Skills 与 MCP 能力板</span>
          {failedCount > 0 && <Badge variant="destructive">{failedCount} 台 MCP 异常</Badge>}
        </div>
        <div className="flex items-center gap-1.5">
          <Button size="sm" variant="outline" disabled={reloadingMcp} onClick={() => void handleReloadMcp()}>
            <RefreshCw className={cn("h-3.5 w-3.5", reloadingMcp && "animate-spin")} /> 热重载 MCP
          </Button>
          <Button size="sm" variant="ghost" onClick={() => void loadAll()} disabled={loading}>
            <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
          </Button>
        </div>
      </div>

      <Tabs defaultValue="mcp" className="flex min-h-0 flex-1 flex-col">
        <div className="shrink-0 border-b border-border bg-card/40 px-4 pt-2">
          <TabsList>
            <TabsTrigger value="mcp" className="gap-1.5">
              <Plug className="h-3.5 w-3.5" /> MCP 服务器 ({mcpServers.length})
            </TabsTrigger>
            <TabsTrigger value="skills" className="gap-1.5">
              <Sparkles className="h-3.5 w-3.5" /> Skills ({skillsData?.skills.length ?? 0})
            </TabsTrigger>
          </TabsList>
        </div>

        <div className="@container flex-1 overflow-y-auto p-4">
          {/* 1. MCP Servers */}
          <TabsContent value="mcp" className="space-y-4 max-w-4xl">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>零网络建连快照（按需连接时自动转为 connected）</span>
              {mcpRefreshedAt && (
                <span className="font-mono text-[11px] tabular-nums" title={mcpRefreshedAt}>
                  更新于 {formatLocalTimestampShort(mcpRefreshedAt)}
                </span>
              )}
            </div>

            {loading && mcpServers.length === 0 ? (
              <div className="flex items-center justify-center py-10 text-xs text-muted-foreground">
                <Loader2 className="mr-2 h-4 w-4 animate-spin" /> 读取 MCP 状态…
              </div>
            ) : mcpServers.length === 0 ? (
              <div className="rounded-xl border border-dashed border-border py-10 text-center text-xs text-muted-foreground">
                尚未在 <code className="font-mono">config.jsonc</code> 的 <code className="font-mono">tools.mcp</code> 中配置 MCP 服务器。
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-3 @[680px]:grid-cols-2">
                {mcpServers.map((server) => {
                  const status = mcpStateDot(server);
                  return (
                    <div
                      key={server.name}
                      data-testid={`mcp-card-${server.name}`}
                      className="rounded-xl border border-border bg-card p-4 text-xs space-y-2.5"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className={cn("h-2.5 w-2.5 shrink-0 rounded-full", status.dot)} />
                          <span className="truncate font-mono text-[13px] font-medium text-foreground">
                            {server.name}
                          </span>
                          <Badge variant="outline" className="font-mono text-[10px]">
                            {server.transport}
                          </Badge>
                        </div>
                        <Badge variant={status.badge}>{status.label}</Badge>
                      </div>

                      {server.description && <p className="text-muted-foreground">{server.description}</p>}

                      <div className="rounded-md bg-secondary/45 px-2.5 py-1.5 font-mono text-[11px] text-foreground break-all">
                        {server.target}
                      </div>

                      <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                        {server.toolCount !== undefined && <span>已缓存工具：{server.toolCount}</span>}
                        {server.missingEnvVars && server.missingEnvVars.length > 0 && (
                          <Badge variant="warning">缺失环境变量：{server.missingEnvVars.join(", ")}</Badge>
                        )}
                      </div>

                      {server.error && (
                        <div className="rounded-md border border-destructive/30 bg-destructive/8 px-2.5 py-1.5 text-[11px] text-destructive">
                          {server.error}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </TabsContent>

          {/* 2. Skills */}
          <TabsContent value="skills" className="space-y-4">
            {skillsData && skillsData.diagnostics.length > 0 && (
              <div className="rounded-xl border border-amber-500/35 bg-amber-500/8 p-3.5 text-xs space-y-1.5">
                <div className="flex items-center gap-1.5 font-medium text-amber-800 dark:text-amber-300">
                  <AlertTriangle className="h-3.5 w-3.5" /> 加载诊断（{skillsData.diagnostics.length}）
                </div>
                {skillsData.diagnostics.map((d, idx) => (
                  <div key={idx} className="text-[11.5px] text-foreground">
                    <Badge variant="outline" className="mr-1.5 text-[10px]">{d.type}</Badge>
                    {d.name ? <span className="font-mono mr-1">{d.name}:</span> : null}
                    {d.message}
                  </div>
                ))}
              </div>
            )}

            <div className="grid grid-cols-1 gap-4 @[760px]:grid-cols-[300px_1fr]">
              <div className="min-w-0 space-y-2">
                {skillsData?.skills.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-border py-10 text-center text-xs text-muted-foreground">
                    未在 <code className="font-mono">workspace/skills/</code> 或 <code className="font-mono">~/.agents/skills/</code> 发现可用 Skills。
                  </div>
                ) : (
                  skillsData?.skills.map((skill) => (
                    <button
                      key={skill.name}
                      type="button"
                      onClick={() => void handleOpenSkill(skill.name)}
                      className={cn(
                        "w-full rounded-xl border p-3 text-left text-xs transition-colors cursor-pointer space-y-1",
                        selectedSkill?.skill.name === skill.name
                          ? "border-ring bg-accent/70"
                          : "border-border bg-card hover:bg-accent/45",
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate font-mono font-medium text-foreground">{skill.name}</span>
                        <div className="flex shrink-0 items-center gap-1">
                          <Badge variant={skill.source === "workspace" ? "info" : "secondary"}>
                            {skill.source === "workspace" ? "workspace" : "~/.agents"}
                          </Badge>
                          {skill.shadowedCount > 0 && <Badge variant="warning">覆盖 {skill.shadowedCount}</Badge>}
                        </div>
                      </div>
                      <p className="line-clamp-2 text-[11.5px] text-muted-foreground">{skill.description}</p>
                      <div className="truncate font-mono text-[10px] text-muted-foreground">{skill.filePath}</div>
                    </button>
                  ))
                )}
              </div>

              <div className="min-w-0 overflow-x-auto rounded-xl border border-border bg-card p-4 min-h-[260px]">
                {selectedSkill && parsedSkillDoc ? (
                  <div className="min-w-0 space-y-3">
                    <div className="border-b border-border pb-2.5 space-y-1.5">
                      <div className="font-mono text-sm font-medium text-foreground">{selectedSkill.skill.name}</div>
                      <div className="break-all font-mono text-[10.5px] text-muted-foreground">
                        {selectedSkill.skill.filePath}
                      </div>
                      {parsedSkillDoc.fields.length > 0 && (
                        <div className="flex flex-wrap gap-1.5 pt-1">
                          {parsedSkillDoc.fields
                            .filter((f) => f.key !== "name")
                            .map((f) => (
                              <span
                                key={f.key}
                                className="rounded bg-secondary/65 px-2 py-0.5 text-[11px] text-muted-foreground"
                              >
                                <span className="font-mono text-foreground">{f.key}:</span> {f.value}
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
        </div>
      </Tabs>
    </div>
  );
}
