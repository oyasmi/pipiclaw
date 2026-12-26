import { RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api-client";
import { formatApiErrorZh } from "@/lib/labels";
import type { ContextReport, UsageReport } from "@/lib/types";
import { formatTokensCompact, formatUsd } from "@/lib/utils";

export function ContextUsageTab({ desk, conversationId }: { desk: string; conversationId: string | null }) {
  const [contextData, setContextData] = useState<ContextReport | null>(null);
  const [contextLoading, setContextLoading] = useState(false);
  const [contextError, setContextError] = useState<string | null>(null);
  const [usageMode, setUsageMode] = useState<"default" | "7d" | "month">("default");
  const [usageData, setUsageData] = useState<UsageReport | null>(null);
  const [usageLoading, setUsageLoading] = useState(false);
  const contextReqRef = useRef(0);
  const usageReqRef = useRef(0);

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
    void loadContext();
  }, [conversationId, desk]);

  useEffect(() => {
    void loadUsage();
  }, [conversationId, desk, usageMode]);

  return (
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
  );
}
