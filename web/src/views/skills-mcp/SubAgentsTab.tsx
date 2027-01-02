import { AlertTriangle, Bot, CheckCircle2, Loader2, Terminal, XCircle } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { api } from "@/lib/api-client";
import { formatApiErrorZh } from "@/lib/labels";
import type { SubAgentRoleInfo, SubAgentsCatalogResponse } from "@/lib/review-types";

const WORKLOAD_LABELS: Record<SubAgentRoleInfo["workload"], string> = {
  light: "轻量",
  standard: "标准",
  heavy: "重度",
};

interface SubAgentsTabProps {
  refreshToken: number;
}

export function SubAgentsTab({ refreshToken }: SubAgentsTabProps) {
  const [data, setData] = useState<SubAgentsCatalogResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const loadRoles = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    try {
      const res = await api.listSubAgents(controller.signal);
      if (controller.signal.aborted) return;
      setData(res);
    } catch (err) {
      if (controller.signal.aborted) return;
      toast.error(formatApiErrorZh(err, "加载子代理角色目录失败"));
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => () => abortRef.current?.abort(), []);

  useEffect(() => {
    void loadRoles();
  }, [loadRoles, refreshToken]);

  if (loading && !data) {
    return (
      <div className="flex flex-1 items-center justify-center py-10 text-xs text-muted-foreground">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" /> 读取子代理角色状态…
      </div>
    );
  }

  const roles = data?.roles ?? [];
  const warnings = data?.warnings ?? [];
  const internalRoles = roles.filter((r) => r.runtime === "internal");
  const externalRoles = roles.filter((r) => r.runtime === "external");

  const renderRoleCard = (role: SubAgentRoleInfo) => (
    <div
      key={role.name}
      className="flex flex-col gap-2.5 rounded-lg border border-border/60 bg-secondary/45 p-4 text-sm"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          {role.runtime === "external" ? (
            <Terminal className="h-4 w-4 shrink-0 text-info" />
          ) : (
            <Bot className="h-4 w-4 shrink-0 text-primary-text" />
          )}
          <span className="truncate font-mono text-ui font-medium text-foreground">{role.name}</span>
          {role.builtin && (
            <Badge variant="secondary" className="text-[11px]">
              内置
            </Badge>
          )}
        </div>
        <Badge variant={role.available ? "success" : "destructive"} className="shrink-0 gap-1">
          {role.available ? <CheckCircle2 className="h-3 w-3" /> : <XCircle className="h-3 w-3" />}
          {role.available ? "可用" : "不可用"}
        </Badge>
      </div>

      {role.description && <p className="text-xs leading-relaxed text-muted-foreground">{role.description}</p>}

      <div className="mt-auto flex flex-wrap items-center gap-1.5 text-xs">
        {role.harness && (
          <Badge variant="outline" className="font-mono text-[11px]">
            {role.harness}
          </Badge>
        )}
        <Badge variant={role.mutates === "write" ? "warning" : "outline"} className="text-[11px]">
          {role.mutates === "write" ? "可写工作区" : "只读"}
        </Badge>
        <Badge variant="outline" className="text-[11px]">
          负载：{WORKLOAD_LABELS[role.workload] ?? role.workload}
        </Badge>
        {role.resumable && (
          <Badge variant="outline" className="text-[11px]">
            支持续接
          </Badge>
        )}
        {role.model && (
          <span className="truncate font-mono text-[11px] text-muted-foreground" title={role.model}>
            模型：{role.model}
          </span>
        )}
      </div>

      {!role.available && role.unavailableReason && (
        <div className="rounded-md border border-destructive/30 bg-destructive/8 px-2.5 py-1.5 text-xs text-destructive">
          {role.unavailableReason}
        </div>
      )}
    </div>
  );

  return (
    <div className="flex-1 overflow-y-auto p-4">
      <div className="max-w-4xl space-y-5">
        {warnings.length > 0 && (
          <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-800 dark:text-amber-300 space-y-1">
            <div className="flex items-center gap-1.5 font-medium">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" /> 角色配置提醒（{warnings.length}）
            </div>
            {warnings.map((w, idx) => (
              <div key={idx} className="break-words">
                {w}
              </div>
            ))}
          </div>
        )}

        {roles.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border py-10 text-center text-xs text-muted-foreground">
            未发现已注册的子代理角色。可在 <code className="font-mono">workspace/sub-agents/</code> 中自定义角色文件。
          </div>
        ) : (
          <>
            {externalRoles.length > 0 && (
              <div className="space-y-2.5">
                <div className="text-xs font-medium text-muted-foreground">
                  外部 Coding CLI 角色（{externalRoles.filter((r) => r.available).length}/{externalRoles.length} 可用）
                </div>
                <div className="grid grid-cols-1 gap-3 @[680px]:grid-cols-2">{externalRoles.map(renderRoleCard)}</div>
              </div>
            )}

            {internalRoles.length > 0 && (
              <div className="space-y-2.5">
                <div className="text-xs font-medium text-muted-foreground">
                  内置与内部子代理角色（{internalRoles.filter((r) => r.available).length}/{internalRoles.length} 可用）
                </div>
                <div className="grid grid-cols-1 gap-3 @[680px]:grid-cols-2">{internalRoles.map(renderRoleCard)}</div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
