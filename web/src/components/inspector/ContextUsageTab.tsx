import { AlertTriangle, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api-client";
import { formatApiErrorZh } from "@/lib/labels";
import type { ContextReport, RuntimeSnapshot, UsageReport, UsageSummary } from "@/lib/types";
import { formatTokensCompact, formatUsd } from "@/lib/utils";

const USAGE_KIND_LABELS: Record<string, string> = {
  turn: "对话",
  chat: "对话",
  subagent: "委派",
  delegation: "委派",
  task: "任务",
  memory: "后台整理",
  reflect: "后台整理",
  maintenance: "后台整理",
  auto_title: "自动标题",
};

function labelForUsageKind(kind: string): string {
  return USAGE_KIND_LABELS[kind.toLowerCase()] ?? kind;
}

function UsageBreakdown({ summary }: { summary: UsageSummary }) {
  const kindEntries = Object.entries(summary.byKind).filter(([, v]) => v > 0);
  const topModels = Object.entries(summary.byModel)
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3);
  const unknownCount = Math.max(summary.unknownCostCount, summary.unknownUsageCount);

  if (kindEntries.length === 0 && topModels.length === 0 && unknownCount === 0) return null;

  return (
    <div className="mt-2 space-y-1.5 border-t border-border/60 pt-2">
      {kindEntries.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] text-muted-foreground">分类：</span>
          {kindEntries.map(([kind, cost]) => (
            <span
              key={kind}
              className="rounded bg-card px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-foreground"
            >
              {labelForUsageKind(kind)} {formatUsd(cost)}
            </span>
          ))}
        </div>
      )}
      {topModels.length > 0 && (
        <div className="space-y-0.5">
          <div className="text-[11px] text-muted-foreground">主要模型消耗（Top {topModels.length}）</div>
          {topModels.map(([model, cost]) => (
            <div key={model} className="flex items-center justify-between gap-2 text-[11px]">
              <span className="truncate font-mono text-muted-foreground" title={model}>
                {model}
              </span>
              <span className="shrink-0 font-mono tabular-nums text-foreground">{formatUsd(cost)}</span>
            </div>
          ))}
        </div>
      )}
      {unknownCount > 0 && (
        <div className="flex items-start gap-1.5 rounded-md border border-amber-500/35 bg-amber-500/10 px-2 py-1.5 text-[11px] text-amber-800 dark:text-amber-300">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>另有 {unknownCount} 次外部执行成本未知，未计入以上美元合计。</span>
        </div>
      )}
    </div>
  );
}

export function ContextUsageTab({
  desk,
  conversationId,
  runtime,
}: {
  desk: string;
  conversationId: string | null;
  runtime?: RuntimeSnapshot | null;
}) {
  const [contextData, setContextData] = useState<ContextReport | null>(null);
  const [contextLoading, setContextLoading] = useState(false);
  const [contextError, setContextError] = useState<string | null>(null);
  const [usageMode, setUsageMode] = useState<"default" | "7d" | "month">("default");
  const [usageData, setUsageData] = useState<UsageReport | null>(null);
  const [usageLoading, setUsageLoading] = useState(false);
  const [usageError, setUsageError] = useState<string | null>(null);
  const contextReqRef = useRef(0);
  const usageReqRef = useRef(0);
  const prevTurnPhaseRef = useRef(runtime?.turnPhase);

  const loadContext = useCallback(async () => {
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
  }, [conversationId]);

  const loadUsage = useCallback(async () => {
    const reqId = ++usageReqRef.current;
    setUsageLoading(true);
    setUsageError(null);
    setUsageData((prev) => (prev && prev.desk !== desk ? null : prev));
    await api
      .getUsage({ desk, ...(conversationId ? { conversationId } : {}), mode: usageMode })
      .then((data) => {
        if (reqId === usageReqRef.current) setUsageData(data);
      })
      .catch((err) => {
        if (reqId === usageReqRef.current) setUsageError(formatApiErrorZh(err, "读取费用与用量失败"));
      })
      .finally(() => {
        if (reqId === usageReqRef.current) setUsageLoading(false);
      });
  }, [conversationId, desk, usageMode]);

  const loadContextAndUsage = useCallback(async () => {
    await Promise.all([loadContext(), loadUsage()]);
  }, [loadContext, loadUsage]);

  useEffect(() => {
    void loadContext();
  }, [loadContext, desk]);

  useEffect(() => {
    void loadUsage();
  }, [loadUsage]);

  // Automatically refresh context and usage when a turn settles back to idle.
  useEffect(() => {
    const prev = prevTurnPhaseRef.current;
    const next = runtime?.turnPhase;
    prevTurnPhaseRef.current = next;
    if (prev && prev !== "idle" && next === "idle") {
      void loadContextAndUsage();
    }
  }, [runtime?.turnPhase, loadContextAndUsage]);

  const hasContextWindow = Boolean(runtime && runtime.desk === desk && runtime.contextWindow > 0);
  const usedTokens = runtime?.contextTokens ?? 0;
  const maxTokens = runtime?.contextWindow ?? 0;
  const windowPct = hasContextWindow ? Math.min(100, Math.round((usedTokens / Math.max(1, maxTokens)) * 100)) : 0;

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <div className="flex items-center justify-between">
        <span className="text-sm font-medium text-foreground">上下文窗口与预算</span>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => void loadContextAndUsage()}
          disabled={contextLoading || usageLoading}
        >
          <RefreshCw className={`h-3.5 w-3.5 ${contextLoading || usageLoading ? "animate-spin" : ""}`} /> 刷新
        </Button>
      </div>

      {hasContextWindow && (
        <div className="rounded-lg border border-border/80 bg-secondary/50 p-3 space-y-2">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="font-medium text-foreground">当前对话上下文水位</span>
            <span className="font-mono tabular-nums text-foreground">
              {formatTokensCompact(usedTokens)} / {formatTokensCompact(maxTokens)} tok ({windowPct}%)
            </span>
          </div>
          <div className="relative h-2 w-full overflow-hidden rounded-full bg-secondary">
            <div
              className={`h-full rounded-full transition-all ${
                windowPct >= 90 ? "bg-destructive" : windowPct >= 70 ? "bg-amber-500" : "bg-info"
              }`}
              style={{ width: `${windowPct}%` }}
            />
            <div
              aria-hidden="true"
              title="70% 自动预防压缩参考线"
              className="pointer-events-none absolute inset-y-0 w-0.5 bg-amber-600/80 dark:bg-amber-300/80"
              style={{ left: "70%" }}
            />
          </div>
          <div className="flex items-center justify-between text-[11px] text-muted-foreground">
            <span>{runtime?.isCompacting ? "正在自动压缩历史上下文…" : "超过 70% 时系统将自动预防压缩"}</span>
            <span className="font-mono">参考线 70%</span>
          </div>
        </div>
      )}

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

        {usageError && (
          <div className="rounded-lg border border-destructive/30 bg-destructive/8 p-3 text-xs text-destructive">
            {usageError}
          </div>
        )}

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
                <UsageBreakdown summary={w.desk} />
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
  );
}
