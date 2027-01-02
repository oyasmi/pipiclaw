import {
  AlertTriangle,
  Box,
  Check,
  ChevronRight,
  Copy,
  ExternalLink,
  FolderCog,
  Globe,
  HardDrive,
  Laptop,
  MessageSquare,
  Plug,
  Plus,
  RefreshCw,
  ScrollText,
  ShieldCheck,
  Waypoints,
} from "lucide-react";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { BrandMark } from "@/components/ui/brand-mark";
import { Button } from "@/components/ui/button";
import type { ModelsCatalog } from "@/lib/types";
import { cn } from "@/lib/utils";
import { DoctorCard } from "./DoctorCard";
import type { Editor } from "./fields";
import type { SettingsSnapshot } from "./settings-types";

const DOCS_URL = "https://github.com/oyasmi/pipiclaw/blob/master/docs/configuration.md";

const LOG_LEVELS: Record<string, string> = { debug: "Debug", info: "Info", warn: "Warn", error: "Error" };
const SOURCE_LABELS: Record<string, string> = {
  auto: "自动选择",
  duckduckgo: "DuckDuckGo",
  exa: "Exa",
  tavily: "Tavily",
  parallel: "Parallel",
  jina: "Jina",
  searxng: "SearXNG",
};

function formatUptime(startedAt: string): string {
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start)) return "运行中";
  const diffSec = Math.max(0, Math.floor((Date.now() - start) / 1000));
  if (diffSec < 60) return "刚刚启动";
  const days = Math.floor(diffSec / 86400);
  const hours = Math.floor((diffSec % 86400) / 3600);
  const minutes = Math.floor((diffSec % 3600) / 60);
  if (days > 0) return `已运行 ${days}天 ${hours}小时`;
  if (hours > 0) return `已运行 ${hours}小时 ${minutes}分`;
  return `已运行 ${minutes}分钟`;
}

function StatusDot({ tone }: { tone: "success" | "warning" | "error" | "muted" }) {
  return (
    <span
      className={cn(
        "size-2 shrink-0 rounded-full",
        tone === "success" &&
          "bg-switch-checked shadow-[0_0_0_3px_color-mix(in_srgb,var(--switch-checked)_20%,transparent)]",
        tone === "warning" && "bg-amber-500 shadow-[0_0_0_3px_rgb(245_158_11_/_20%)]",
        tone === "error" &&
          "bg-destructive-solid shadow-[0_0_0_3px_color-mix(in_srgb,var(--destructive)_20%,transparent)]",
        tone === "muted" && "bg-muted-foreground/45",
      )}
    />
  );
}

export function InstanceCard({
  data,
  models,
  editor,
  refreshing,
  onRefresh,
}: {
  data: SettingsSnapshot;
  models: ModelsCatalog | null;
  editor: Editor;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const [copiedPath, setCopiedPath] = useState(false);
  const [copiedRestart, setCopiedRestart] = useState(false);
  const { active } = data;
  const info = active.instance;
  const dingPendingRestart = active.dingtalkPendingRestart ?? data.channels.dingtalk.enabled !== active.dingtalkEnabled;
  const logPendingRestart = data.logging.file.enabled !== active.logging.fileEnabled;
  const pendingItems = [dingPendingRestart && "钉钉渠道", logPendingRestart && "文件日志开关"].filter(
    Boolean,
  ) as string[];
  const logOverridden = active.logging.levelOverride || active.logging.fileOverride;
  const activeLogLabel = LOG_LEVELS[active.logging.level.toLowerCase()] ?? active.logging.level;

  const modelText = data.model.default ?? (models?.automaticModel ? `自动 · ${models.automaticModel}` : "暂无可用模型");
  const webProxyLabel =
    data.tools.web.proxy === null ? "跟随系统" : data.tools.web.proxy === "direct" ? "直接连接" : "自定义代理";
  const mainSearchLabel = SOURCE_LABELS[active.search.toLowerCase()] ?? active.search;
  const fallbackSearchLabel = active.fallbacks?.length
    ? active.fallbacks.map((p) => SOURCE_LABELS[p.toLowerCase()] ?? p).join(" → ")
    : active.fallback
      ? (SOURCE_LABELS[active.fallback.toLowerCase()] ?? active.fallback)
      : "关闭";
  const noModels = models !== null && models.models.length === 0;

  async function copyText(text: string, setFlag: (value: boolean) => void) {
    try {
      await navigator.clipboard.writeText(text);
      setFlag(true);
      window.setTimeout(() => setFlag(false), 1800);
    } catch {
      // Clipboard may be unavailable; value stays visible/selectable.
    }
  }

  return (
    <div className="space-y-3.5 pb-6">
      {/* Zero-model onboarding callout */}
      {noModels && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-primary/25 bg-primary/8 px-4 py-3.5">
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium text-foreground">尚未接入可用模型</div>
            <p className="mt-0.5 text-ui text-muted-foreground">接入官方供应商或自定义网关后即可开始对话。</p>
          </div>
          <Button type="button" size="sm" onClick={() => editor.go({ section: "providers", adding: "choose" })}>
            <Plus className="size-4" />
            添加模型供应商
          </Button>
        </div>
      )}

      {/* 1. Hero Identity Banner */}
      <div className="rounded-xl border border-primary/20 bg-gradient-to-br from-[#167ce8]/10 via-card to-[#733de1]/10 p-4 dark:from-[#2279eb]/16 dark:via-card dark:to-[#8b5cf6]/16">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <div className="rounded-[10px] bg-white/80 p-1 shadow-xs ring-1 ring-black/5 dark:bg-white/10 dark:ring-white/10">
              <BrandMark />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-base font-semibold tracking-tight text-foreground">Pipiclaw</span>
                <Badge variant="info" className="font-mono">
                  v{active.version}
                </Badge>
                <span className="inline-flex items-center gap-1.5 rounded-full bg-success/12 px-2 py-0.5 text-xs font-medium text-success">
                  <StatusDot tone="success" />
                  运行中
                </span>
              </div>
              <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground tabular-nums">
                <span>{formatUptime(info.startedAt)}</span>
                <span aria-hidden="true">·</span>
                <span className="font-mono">PID {info.pid}</span>
              </p>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button type="button" variant="outline" size="sm" disabled={refreshing} onClick={onRefresh}>
              <RefreshCw className={cn("size-3.5", refreshing && "animate-spin")} />
              刷新
            </Button>
            <Button type="button" variant="outline" size="sm" asChild>
              <a href={DOCS_URL} target="_blank" rel="noreferrer">
                配置指南
                <ExternalLink className="size-3" />
              </a>
            </Button>
          </div>
        </div>
      </div>

      {/* Pending restart banner */}
      {pendingItems.length > 0 && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-warning/35 bg-attention px-4 py-3 text-ui text-warning"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <AlertTriangle className="size-4 shrink-0" />
            <span className="break-words">
              {pendingItems.join("、")}已修改，需执行 <code className="font-mono">pipiclaw restart</code> 后生效。
            </span>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void copyText("pipiclaw restart", setCopiedRestart)}
            className="border-warning/40 bg-background/70 text-foreground hover:bg-background"
          >
            {copiedRestart ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
            {copiedRestart ? "已复制" : "复制命令"}
          </Button>
        </div>
      )}

      {/* 2. Channel Status Tiles */}
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
        <div className="rounded-lg border border-border/80 bg-secondary/45 p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
              <Waypoints className="size-3.5 text-primary-text" />
              Web API
            </span>
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-success">
              <StatusDot tone="success" />
              运行中
            </span>
          </div>
          <div
            className="mt-2 truncate font-mono text-xs text-muted-foreground"
            title={info.webapi.tcp ?? "仅本机 Socket"}
          >
            {info.webapi.tcp ? info.webapi.tcp.replace(/^https?:\/\//, "") : "仅本机 Socket"}
          </div>
          {info.webapi.socket && (
            <Badge variant="outline" className="mt-1.5 text-[11px]">
              本机 Socket
            </Badge>
          )}
        </div>

        <div className="rounded-lg border border-border/80 bg-secondary/45 p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
              <Laptop className="size-3.5 text-sky-600 dark:text-sky-400" />
              Web 工作台
            </span>
            <span
              className={cn(
                "inline-flex items-center gap-1.5 text-xs font-medium",
                active.webEnabled ? "text-success" : "text-muted-foreground",
              )}
            >
              <StatusDot tone={active.webEnabled ? "success" : "muted"} />
              {active.webEnabled ? "已启用" : "已关闭"}
            </span>
          </div>
          <div className="mt-2 text-xs text-muted-foreground">内置 Web 对话与控制工作台</div>
        </div>

        <button
          type="button"
          onClick={() => editor.go({ section: "ding" })}
          className="group rounded-lg border border-border/80 bg-secondary/45 p-3 text-left transition-colors hover:border-primary/40 hover:bg-secondary/75"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
              <MessageSquare className="size-3.5 text-[#0089ff] dark:text-[#4cb0ff]" />
              钉钉渠道
            </span>
            <span className="inline-flex items-center gap-1">
              <span
                className={cn(
                  "inline-flex items-center gap-1.5 text-xs font-medium",
                  active.dingtalkEnabled ? "text-success" : "text-muted-foreground",
                )}
              >
                <StatusDot tone={active.dingtalkEnabled ? "success" : "muted"} />
                {active.dingtalkEnabled ? "已启用" : "已关闭"}
              </span>
              <ChevronRight className="size-3.5 text-muted-foreground/60 transition-transform group-hover:translate-x-0.5 group-hover:text-foreground" />
            </span>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {dingPendingRestart ? (
              <Badge variant="warning">待重启生效</Badge>
            ) : (
              <span className="text-xs text-muted-foreground">
                {active.dingtalkEnabled ? "Stream 渠道已加载" : "未在当前进程启用"}
              </span>
            )}
          </div>
        </button>
      </div>

      {/* 3. Active Capabilities & Runtime Snapshot */}
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        <button
          type="button"
          onClick={() => editor.go({ section: "model" })}
          className="group flex flex-col rounded-lg border border-border/80 bg-card p-3 text-left transition-colors hover:border-primary/40 hover:bg-secondary/40"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <Box className="size-3.5 text-indigo-600 dark:text-indigo-400" />
              默认模型
            </span>
            <span className="inline-flex items-center gap-1">
              <Badge variant="info" className="font-mono">
                {data.model.thinking}
              </Badge>
              <ChevronRight className="size-3.5 text-muted-foreground/60 transition-transform group-hover:translate-x-0.5 group-hover:text-foreground" />
            </span>
          </div>
          <div className="mt-1.5 truncate font-mono text-xs font-medium text-foreground" title={modelText}>
            {modelText}
          </div>
          {data.model.fallback && (
            <div className="mt-1 truncate text-xs text-muted-foreground">备用：{data.model.fallback}</div>
          )}
        </button>

        <button
          type="button"
          onClick={() => editor.go({ section: "web" })}
          className="group flex flex-col rounded-lg border border-border/80 bg-card p-3 text-left transition-colors hover:border-primary/40 hover:bg-secondary/40"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <Globe className="size-3.5 text-sky-600 dark:text-sky-400" />
              联网与搜索
            </span>
            <span className="inline-flex items-center gap-1">
              <Badge variant={data.tools.web.enabled ? "success" : "outline"}>
                {data.tools.web.enabled ? "已开启" : "已关闭"}
              </Badge>
              <ChevronRight className="size-3.5 text-muted-foreground/60 transition-transform group-hover:translate-x-0.5 group-hover:text-foreground" />
            </span>
          </div>
          <div className="mt-1.5 text-xs font-medium text-foreground">
            {mainSearchLabel} · 备源 {fallbackSearchLabel}
          </div>
          <div className="mt-1 text-xs text-muted-foreground">代理：{webProxyLabel}</div>
        </button>

        <button
          type="button"
          onClick={() => editor.go({ section: "mcp" })}
          className="group flex flex-col rounded-lg border border-border/80 bg-card p-3 text-left transition-colors hover:border-primary/40 hover:bg-secondary/40"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <Plug className="size-3.5 text-emerald-600 dark:text-emerald-400" />
              MCP 工具
            </span>
            <span className="inline-flex items-center gap-1">
              <Badge variant={info.mcp.enabled ? "success" : "outline"}>{info.mcp.enabled ? "已开启" : "已关闭"}</Badge>
              <ChevronRight className="size-3.5 text-muted-foreground/60 transition-transform group-hover:translate-x-0.5 group-hover:text-foreground" />
            </span>
          </div>
          <div className="mt-1.5 text-xs font-medium text-foreground tabular-nums">
            {info.mcp.total} 台已配置 · {info.mcp.connected} 已连接
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs">
            {info.mcp.failed > 0 && <Badge variant="destructive">{info.mcp.failed} 异常</Badge>}
            {info.mcp.missingEnv > 0 && <Badge variant="warning">{info.mcp.missingEnv} 缺变量</Badge>}
            {info.mcp.failed === 0 && info.mcp.missingEnv === 0 && (
              <span className="text-muted-foreground">{info.mcp.enabledCount > 0 ? "无异常服务" : "暂无启用服务"}</span>
            )}
          </div>
        </button>

        <button
          type="button"
          onClick={() => editor.go({ section: "general" })}
          className="group flex flex-col rounded-lg border border-border/80 bg-card p-3 text-left transition-colors hover:border-primary/40 hover:bg-secondary/40"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <ShieldCheck className="size-3.5 text-violet-600 dark:text-violet-400" />
              后台与安全
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="text-xs text-muted-foreground tabular-nums">
                {info.deskCount} 工位 · {info.activeRunnerCount} 活跃会话
              </span>
              <ChevronRight className="size-3.5 text-muted-foreground/60 transition-transform group-hover:translate-x-0.5 group-hover:text-foreground" />
            </span>
          </div>
          <div className="mt-2 flex flex-wrap gap-1.5">
            <Badge variant={data.tools.tasks.enabled ? "success" : "outline"}>
              后台任务 {data.tools.tasks.enabled ? "开" : "关"}
            </Badge>
            <Badge variant={data.memoryMaintenance.enabled ? "success" : "outline"}>
              记忆整理 {data.memoryMaintenance.enabled ? "开" : "关"}
            </Badge>
            <Badge variant={info.securityEnabled ? "info" : "warning"}>
              安全守卫 {info.securityEnabled ? "开" : "关"}
            </Badge>
          </div>
        </button>
      </div>

      {/* 4. Logging & Host Environment Strip */}
      <div className="divide-y rounded-lg border border-border/80 bg-secondary/35 text-xs">
        <button
          type="button"
          onClick={() => editor.go({ section: "general" })}
          className="group flex w-full flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-left transition-colors hover:bg-secondary/70"
        >
          <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
            <ScrollText className="size-3.5 text-muted-foreground" />
            生效日志：{activeLogLabel} · 文件日志{active.logging.fileEnabled ? "已启用" : "已关闭"}
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            {logOverridden && <Badge variant="warning">ENV 覆盖</Badge>}
            {logPendingRestart && <Badge variant="warning">待重启生效</Badge>}
            <ChevronRight className="size-3.5 text-muted-foreground/60 transition-transform group-hover:translate-x-0.5 group-hover:text-foreground" />
          </div>
        </button>
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
          <span className="inline-flex items-center gap-1.5 text-muted-foreground">
            <HardDrive className="size-3.5" />
            Node.js {info.nodeVersion} · {info.platform} ({info.arch})
          </span>
          <div className="flex min-w-0 items-center gap-1.5">
            <FolderCog className="size-3.5 shrink-0 text-muted-foreground" />
            <code className="truncate font-mono text-foreground" title={info.appHomeDir}>
              {info.appHomeDir}
            </code>
            <button
              type="button"
              onClick={() => void copyText(info.appHomeDir, setCopiedPath)}
              aria-label={copiedPath ? "已复制配置目录" : "复制配置目录"}
              title={copiedPath ? "已复制" : "复制配置目录"}
              className="flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              {copiedPath ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
            </button>
          </div>
        </div>
      </div>

      {/* 5. System Health Doctor */}
      <DoctorCard />
    </div>
  );
}
