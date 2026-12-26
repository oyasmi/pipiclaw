import {
  Activity,
  Check,
  Copy,
  ExternalLink,
  FileDiff,
  FileText,
  Gauge,
  Loader2,
  Maximize2,
  Minimize2,
  RefreshCw,
  Terminal,
  X,
} from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { MarkdownView } from "@/components/chat/MarkdownView";
import { WorktreeDiffViewer } from "@/components/diff/WorktreeDiffViewer";
import { LiveOutputViewer } from "@/components/inspector/LiveOutputViewer";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api, buildRawFileUrl } from "@/lib/api-client";
import { formatApiErrorZh } from "@/lib/labels";
import type { InspectorDockState, InspectorDockTab } from "@/lib/inspector-dock";
import type { PrimaryView } from "@/lib/review-types";
import type { ContextReport, DeskSummary, DocumentPreviewTarget, RuntimeSnapshot, UsageReport } from "@/lib/types";
import { cn, formatTokensCompact, formatUsd } from "@/lib/utils";

interface RightInspectorProps {
  dock: InspectorDockState;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  fullscreen: boolean;
  onToggleFullscreen: () => void;
  onClose: () => void;
  desk: string;
  deskSummary?: DeskSummary | null;
  conversationId: string | null;
  runtime: RuntimeSnapshot | null;
  onSelectPreviewDoc: (scope: "cwd" | "desk", path: string) => void;
  onNavigateView?: (view: PrimaryView) => void;
  onContinueInChat?: (prompt: string) => void;
}

function tabIcon(kind: InspectorDockTab["kind"]) {
  switch (kind) {
    case "document":
      return FileText;
    case "context":
      return Gauge;
    case "background":
      return Activity;
    case "diff":
      return FileDiff;
    case "log":
      return Terminal;
  }
}

function DocumentTabView({
  desk,
  doc,
  onSelectPreviewDoc,
}: {
  desk: string;
  doc: DocumentPreviewTarget;
  onSelectPreviewDoc: (scope: "cwd" | "desk", path: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [docPathInput, setDocPathInput] = useState(doc.path);
  const [docScope, setDocScope] = useState<"cwd" | "desk">(doc.scope);
  const [docContent, setDocContent] = useState<string | null>(null);
  const [docContentType, setDocContentType] = useState<string>("text/plain");
  const [docLoading, setDocLoading] = useState(false);
  const [docError, setDocError] = useState<string | null>(null);
  const [copiedPath, setCopiedPath] = useState(false);

  useEffect(() => {
    setEditing(false);
    setDocPathInput(doc.path);
    setDocScope(doc.scope);
    let cancelled = false;
    setDocLoading(true);
    setDocError(null);
    api
      .fetchRawText(doc.rawUrl)
      .then((res) => {
        if (cancelled) return;
        setDocContent(res.text);
        setDocContentType(res.contentType);
      })
      .catch((err) => {
        if (cancelled) return;
        setDocError(err instanceof Error ? err.message : "加载文件失败");
      })
      .finally(() => {
        if (!cancelled) setDocLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [doc]);

  const handleOpenManualPath = (e: FormEvent) => {
    e.preventDefault();
    const cleaned = docPathInput.trim().replace(/^\/+/, "");
    if (!cleaned) return;
    setEditing(false);
    onSelectPreviewDoc(docScope, cleaned);
  };

  const isMarkdownDoc = /\.md$/i.test(doc.path) || docContentType.includes("text/markdown");

  return (
    <div className="mx-auto max-w-thread space-y-5">
      {editing ? (
        <form
          onKeyDown={(e) => {
            if (e.key === "Escape") setEditing(false);
          }}
          onSubmit={handleOpenManualPath}
          className="flex items-center gap-1.5"
        >
          <select
            value={docScope}
            onChange={(e) => setDocScope(e.target.value as "cwd" | "desk")}
            aria-label="文件根目录"
            className="h-8 rounded-md border border-input bg-card px-2 text-xs text-foreground"
          >
            <option value="cwd">工作目录</option>
            <option value="desk">工位目录</option>
          </select>
          <Input
            autoFocus
            value={docPathInput}
            onChange={(e) => setDocPathInput(e.target.value)}
            placeholder="输入相对路径，如 README.md 或 MEMORY.md"
            className="h-8 font-mono text-xs"
          />
          <Button type="submit" size="sm" variant="secondary">
            打开
          </Button>
          <Button type="button" size="icon" variant="ghost" onClick={() => setEditing(false)} aria-label="取消编辑路径">
            <X className="size-4" />
          </Button>
        </form>
      ) : (
        <div className="flex items-center justify-between gap-1 text-muted-foreground">
          <button
            className="min-w-0 truncate rounded-md py-1 text-left text-ui hover:text-foreground"
            title={`工位 ${doc.desk} · 点击编辑路径 ${doc.path}`}
            onClick={() => {
              setDocPathInput(doc.path);
              setDocScope(doc.scope);
              setEditing(true);
            }}
          >
            {doc.scope === "cwd" ? "工作目录" : "工位目录"}　/　{doc.path}
          </button>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              size="icon"
              aria-label="复制路径"
              title="复制路径"
              variant="ghost"
              onClick={() => {
                void navigator.clipboard.writeText(doc.path).then(() => {
                  setCopiedPath(true);
                  toast.success("已复制相对路径");
                  setTimeout(() => setCopiedPath(false), 1500);
                });
              }}
            >
              {copiedPath ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
            </Button>
            <Button size="icon" variant="ghost" asChild>
              <a
                href={doc.rawUrl}
                target="_blank"
                rel="noopener noreferrer"
                aria-label="在新标签打开原文件"
                title="在新标签打开原文件"
              >
                <ExternalLink className="size-4" />
              </a>
            </Button>
          </div>
        </div>
      )}

      {docLoading ? (
        <div className="flex items-center justify-center py-10 text-xs text-muted-foreground">
          <Loader2 className="mr-2 h-4 w-4 animate-spin" /> 正在读取文件…
        </div>
      ) : docError ? (
        <div className="rounded-lg border border-destructive/30 bg-destructive/8 p-3 text-xs text-destructive">
          {docError}
        </div>
      ) : docContent !== null ? (
        <div className="min-w-0">
          {isMarkdownDoc ? (
            <MarkdownView content={docContent} onOpenMarkdownPath={(nextPath) => onSelectPreviewDoc(doc.scope, nextPath)} />
          ) : (
            <pre className="overflow-x-auto font-mono text-xs leading-relaxed whitespace-pre-wrap">{docContent}</pre>
          )}
        </div>
      ) : null}

      {doc.path !== "MEMORY.md" && (
        <div className="flex justify-end">
          <Button size="sm" variant="ghost" asChild>
            <a href={buildRawFileUrl(desk, "desk", "MEMORY.md")} target="_blank" rel="noopener noreferrer">
              <ExternalLink className="h-3 w-3" /> 直开 MEMORY.md
            </a>
          </Button>
        </div>
      )}
    </div>
  );
}

export function RightInspector({
  dock,
  onSelectTab,
  onCloseTab,
  fullscreen,
  onToggleFullscreen,
  onClose,
  desk,
  deskSummary,
  conversationId,
  runtime,
  onSelectPreviewDoc,
  onNavigateView,
  onContinueInChat,
}: RightInspectorProps) {
  // Context & usage state
  const [contextData, setContextData] = useState<ContextReport | null>(null);
  const [contextLoading, setContextLoading] = useState(false);
  const [contextError, setContextError] = useState<string | null>(null);
  const [usageMode, setUsageMode] = useState<"default" | "7d" | "month">("default");
  const [usageData, setUsageData] = useState<UsageReport | null>(null);
  const [usageLoading, setUsageLoading] = useState(false);
  const contextReqRef = useRef(0);
  const usageReqRef = useRef(0);

  const activeTab = dock.tabs.find((t) => t.id === dock.activeTabId) ?? dock.tabs[0];

  const activeTabRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    activeTabRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeTab?.id]);

  const loadContext = async () => {
    const reqId = ++contextReqRef.current;
    if (!conversationId) {
      setContextData(null);
      setContextError(null);
      setContextLoading(false);
      return;
    }
    setContextLoading(true);
    setContextError(null);
    await api
      .getContext(conversationId)
      .then((data) => {
        if (reqId === contextReqRef.current) setContextData(data);
      })
      .catch((err) => {
        if (reqId === contextReqRef.current) setContextError(formatApiErrorZh(err, "读取上下文失败"));
      })
      .finally(() => {
        if (reqId === contextReqRef.current) setContextLoading(false);
      });
  };

  const loadUsage = async () => {
    const reqId = ++usageReqRef.current;
    setUsageLoading(true);
    setUsageData((prev) => (prev && prev.desk !== desk ? null : prev));
    await api
      .getUsage({ desk, ...(conversationId ? { conversationId } : {}), mode: usageMode })
      .then((data) => {
        if (reqId === usageReqRef.current) setUsageData(data);
      })
      .catch(() => undefined)
      .finally(() => {
        if (reqId === usageReqRef.current) setUsageLoading(false);
      });
  };

  const loadContextAndUsage = async () => {
    await Promise.all([loadContext(), loadUsage()]);
  };

  useEffect(() => {
    if (activeTab?.kind === "context") {
      void loadContext();
    }
  }, [activeTab?.kind, conversationId, desk]);

  useEffect(() => {
    if (activeTab?.kind === "context") {
      void loadUsage();
    }
  }, [activeTab?.kind, conversationId, desk, usageMode]);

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

  return (
    <div className="@container flex h-full flex-col">
      {/* Multi-Tab Dock Header */}
      <div className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-border px-2.5">
        <div
          role="tablist"
          aria-label="右侧检视页签"
          className="flex h-full min-w-0 flex-1 items-stretch gap-1 overflow-x-auto"
        >
          {dock.tabs.map((tab) => {
            const Icon = tabIcon(tab.kind);
            const active = tab.id === activeTab?.id;
            const closable = tab.kind !== "context" && tab.kind !== "background";
            return (
              <div
                key={tab.id}
                className={cn(
                  "inline-flex max-w-[220px] shrink-0 items-center gap-1 border-b-2 px-2 text-ui transition-colors",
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
                  className="flex h-full min-w-0 items-center gap-1.5"
                >
                  <Icon className="h-3.5 w-3.5 shrink-0" />
                  <span
                    className={cn(
                      "truncate",
                      !active && !closable && dock.tabs.length > 3 && "hidden @[420px]:inline",
                    )}
                  >
                    {tab.title}
                  </span>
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

        <div className="flex shrink-0 items-center gap-1">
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

        {activeTab?.kind === "diff" && (
          <WorktreeDiffViewer
            desk={activeTab.desk}
            taskId={activeTab.taskId}
            source={activeTab.source}
            rev={activeTab.rev}
            compact={!fullscreen}
          />
        )}

        {activeTab?.kind === "log" && (
          <LiveOutputViewer
            desk={activeTab.desk}
            targetKind={activeTab.targetKind}
            targetId={activeTab.targetId}
            initialStream={activeTab.stream}
            onContinueInChat={onContinueInChat}
          />
        )}

        {activeTab?.kind === "context" && (
          <div className="mx-auto max-w-3xl space-y-4">
            <div className="flex items-center justify-between">
              <span className="text-sm font-medium text-foreground">系统提示词与工具预算</span>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => void loadContextAndUsage()}
                disabled={contextLoading || usageLoading}
              >
                <RefreshCw className={`h-3.5 w-3.5 ${contextLoading || usageLoading ? "animate-spin" : ""}`} /> 刷新
              </Button>
            </div>

            {!conversationId && (
              <div className="rounded-lg border border-dashed border-border bg-secondary/25 p-3.5 text-xs text-muted-foreground">
                当前工位「{desk}」暂无活跃对话，选择或新建对话后可查看系统提示词构成与工具预算。
              </div>
            )}

            {contextError && (
              <div className="rounded-lg border border-destructive/30 bg-destructive/8 p-3 text-xs text-destructive">
                {contextError}
              </div>
            )}

            {contextData && (
              <div className="space-y-3">
                <div className="grid grid-cols-2 gap-2">
                  <div className="rounded-lg bg-secondary p-3">
                    <div className="text-xs text-muted-foreground">系统提示词总量</div>
                    <div className="mt-0.5 text-sm font-medium tabular-nums">
                      {contextData.totalUnits.toLocaleString()} u{" "}
                      <span className="text-xs font-normal text-muted-foreground">
                        (≈{formatTokensCompact(contextData.estimatedTokens)} tok)
                      </span>
                    </div>
                  </div>
                  <div className="rounded-lg bg-secondary p-3">
                    <div className="text-xs text-muted-foreground">提示词缓存命中</div>
                    <div className="mt-0.5 text-sm font-medium tabular-nums">
                      {contextData.sessionUsage?.cacheHitRate !== undefined
                        ? `${Math.round(contextData.sessionUsage.cacheHitRate * 100)}%`
                        : "尚无数据"}
                    </div>
                  </div>
                </div>

                <div className="rounded-lg bg-secondary/60 p-3 space-y-1.5">
                  <div className="flex items-center justify-between text-xs">
                    <span
                      className="text-muted-foreground"
                      title="u 为 Pipiclaw 内部提示词计量单位（1 u ≈ 1–1.5 tokens），用于稳定衡量预算。"
                    >
                      工具定义预算（{contextData.toolCount} 个工具）
                    </span>
                    <span className="font-mono text-xs tabular-nums">
                      {contextData.toolSchemaUnits} / {contextData.toolSchemaTargetUnits} u
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-secondary">
                    <div
                      className={`h-full rounded-full ${
                        contextData.toolSchemaUnits > contextData.toolSchemaTargetUnits ? "bg-amber-500" : "bg-info"
                      }`}
                      style={{
                        width: `${Math.min(100, Math.round((contextData.toolSchemaUnits / Math.max(1, contextData.toolSchemaTargetUnits)) * 100))}%`,
                      }}
                    />
                  </div>
                </div>
              </div>
            )}

            <div className="border-t border-border pt-3 space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-sm font-medium text-foreground">费用与 Token 用量</span>
                <div className="flex gap-1">
                  {(["default", "7d", "month"] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => setUsageMode(mode)}
                      className={`rounded-sm px-2 py-0.5 text-xs cursor-pointer ${
                        usageMode === mode
                          ? "bg-primary text-primary-foreground"
                          : "bg-secondary text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      {mode === "default" ? "今日/本月" : mode === "7d" ? "近7天" : "本月"}
                    </button>
                  ))}
                </div>
              </div>

              {usageLoading && !usageData ? (
                <div className="py-4 text-center text-xs text-muted-foreground">正在统计用量…</div>
              ) : usageData ? (
                <div className="space-y-2">
                  {usageData.windows.map((w) => (
                    <div key={w.title} className="rounded-lg bg-secondary/60 p-3 text-xs space-y-1">
                      <div className="font-medium text-foreground">{w.title}</div>
                      {w.conversation && (
                        <div className="flex items-center justify-between text-muted-foreground">
                          <span>当前对话</span>
                          <span className="font-mono text-foreground">
                            {formatUsd(w.conversation.totalCost)} · {formatTokensCompact(w.conversation.totalTokens)} tok
                          </span>
                        </div>
                      )}
                      <div className="flex items-center justify-between text-muted-foreground">
                        <span>工位（{usageData.desk ?? desk}）</span>
                        <span className="font-mono text-foreground">
                          {formatUsd(w.desk.totalCost)} · {formatTokensCompact(w.desk.totalTokens)} tok
                        </span>
                      </div>
                      {w.global && (
                        <div className="flex items-center justify-between text-muted-foreground">
                          <span>全局</span>
                          <span className="font-mono text-foreground">
                            {formatUsd(w.global.totalCost)} · {formatTokensCompact(w.global.totalTokens)} tok
                          </span>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              ) : null}
            </div>

            {contextData && (
              <details className="rounded-lg border border-border/70 bg-secondary/30 p-3 text-xs">
                <summary className="cursor-pointer select-none font-medium text-muted-foreground hover:text-foreground">
                  查看系统提示词分段与已注册工具明细（{contextData.sections.length} 段 · {contextData.tools.length} 工具）
                </summary>
                <div className="mt-3 space-y-3">
                  <div className="space-y-1.5">
                    <div className="text-xs font-medium text-foreground">提示词分段</div>
                    <div className="space-y-1">
                      {contextData.sections.map((sec) => (
                        <div key={sec.id} className="flex items-center justify-between gap-2 text-xs">
                          <span className="truncate font-mono text-muted-foreground">{sec.id}</span>
                          <div className="flex items-center gap-1.5 shrink-0">
                            {sec.truncated && <Badge variant="warning">截断</Badge>}
                            <span className="tabular-nums text-foreground">{sec.injectedUnits} u</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                  <div className="border-t pt-3 space-y-2">
                    <div className="text-xs font-medium text-foreground">已注册工具（{contextData.tools.length}）</div>
                    <div className="flex flex-wrap gap-1">
                      {contextData.tools.map((tool) => (
                        <Badge key={tool} variant="outline" className="font-mono text-xs">
                          {tool}
                        </Badge>
                      ))}
                    </div>
                  </div>
                </div>
              </details>
            )}
          </div>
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
                  <div className="mt-0.5 text-lg font-medium tabular-nums">
                    {bg?.waitingDecisionTasks ?? 0}
                  </div>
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
