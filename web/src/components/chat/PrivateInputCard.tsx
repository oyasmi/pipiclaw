import { CheckCircle2, Eye, EyeOff, KeyRound, Loader2, RefreshCw, Send, XCircle } from "lucide-react";
import { memo, useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api-client";
import { formatApiErrorZh } from "@/lib/labels";
import type { PrivateInputStatus, PrivateInputSummary } from "@/lib/review-types";

interface PrivateInputCardProps {
  meta: {
    requestId: string;
    resolvedPath: string;
    purpose: string;
    status: PrivateInputStatus;
    expiresAt: number;
  };
}

function statusBadge(status: PrivateInputStatus) {
  switch (status) {
    case "saved":
      return <Badge variant="success">已安全写入</Badge>;
    case "cancelled":
      return <Badge variant="outline">已取消</Badge>;
    case "expired":
      return <Badge variant="warning">已过期</Badge>;
    case "failed":
      return <Badge variant="destructive">写入失败</Badge>;
    case "writing":
      return <Badge variant="outline">写入中…</Badge>;
    default:
      return <Badge variant="warning">等待录入</Badge>;
  }
}

export const PrivateInputCard = memo(function PrivateInputCard({ meta }: PrivateInputCardProps) {
  const [record, setRecord] = useState<PrivateInputSummary | null>(null);
  const [value, setValue] = useState("");
  const [revealed, setRevealed] = useState(false);
  const [multiline, setMultiline] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [notifying, setNotifying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notified, setNotified] = useState(false);

  const effectiveStatus: PrivateInputStatus = record?.status ?? meta.status;
  const effectiveError = error ?? record?.error ?? null;
  const effectiveExpiresAt = record?.expiresAt ?? meta.expiresAt;

  const refreshStatus = useCallback(async () => {
    setRefreshing(true);
    try {
      const latest = await api.getPrivateInput(meta.requestId);
      setRecord(latest);
      setError(null);
      if (latest.status !== "waiting") setValue("");
    } catch (err) {
      setError(formatApiErrorZh(err, "无法获取录入状态"));
    } finally {
      setRefreshing(false);
    }
  }, [meta.requestId]);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  // Auto-remask secret when tab goes hidden and always clear draft on unmount.
  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") setRevealed(false);
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      setValue("");
    };
  }, []);

  const handleToggleMultiline = () => {
    if (multiline && value.includes("\n")) {
      toast.info("当前内容包含换行符，无法切回单行以免丢失换行");
      return;
    }
    setMultiline((v) => !v);
  };

  const handleSubmit = async () => {
    if (!value || submitting || effectiveStatus !== "waiting") return;
    setSubmitting(true);
    setError(null);
    const payload = value;
    setValue("");
    setRevealed(false);
    try {
      const res = await api.submitPrivateInput(meta.requestId, payload);
      setRecord(res);
      setNotified(Boolean(res.notified));
      if (res.status === "saved") {
        toast.success("私密内容已直接写入目标文件（权限 0600）");
      } else if (res.error) {
        setError(res.error);
      }
    } catch (err) {
      setError(formatApiErrorZh(err, "提交失败，请先刷新状态核实后再操作"));
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancel = async () => {
    if (submitting || effectiveStatus !== "waiting") return;
    setSubmitting(true);
    setValue("");
    setRevealed(false);
    try {
      const res = await api.cancelPrivateInput(meta.requestId);
      setRecord(res);
      setNotified(Boolean(res.notified));
      toast.info("已取消本次私密内容录入");
    } catch (err) {
      setError(formatApiErrorZh(err, "取消失败，请刷新状态核实"));
    } finally {
      setSubmitting(false);
    }
  };

  const handleNotify = async () => {
    setNotifying(true);
    try {
      const res = await api.notifyPrivateInput(meta.requestId);
      setRecord(res);
      setNotified(Boolean(res.notified));
      toast.success(res.notified ? "已通知助手继续处理" : "通知未送达，请稍后重试");
    } catch (err) {
      toast.error(formatApiErrorZh(err, "通知助手失败"));
    } finally {
      setNotifying(false);
    }
  };

  const isWaiting = effectiveStatus === "waiting";
  const isTerminal = effectiveStatus === "saved" || effectiveStatus === "cancelled" || effectiveStatus === "failed";
  const remainingMinutes = Math.max(0, Math.ceil((effectiveExpiresAt - Date.now()) / 60_000));

  return (
    <div className="my-2 rounded-xl border border-amber-500/35 bg-amber-500/5 p-3.5 text-xs shadow-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 font-medium text-foreground">
          <KeyRound className="h-4 w-4 text-amber-600 dark:text-amber-400" />
          <span>私密内容录入</span>
          {statusBadge(effectiveStatus)}
        </div>
        <div className="flex items-center gap-1">
          {isWaiting && <span className="text-[11px] text-muted-foreground">剩余约 {remainingMinutes} 分钟</span>}
          <Button
            type="button"
            size="icon"
            variant="ghost"
            aria-label="刷新状态"
            disabled={refreshing}
            onClick={() => void refreshStatus()}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
          </Button>
        </div>
      </div>

      <p className="mt-1.5 text-foreground/90">{meta.purpose}</p>
      <div className="mt-1 rounded-md border border-border/70 bg-card/80 px-2.5 py-1 font-mono text-[11px] text-muted-foreground break-all">
        目标文件：{meta.resolvedPath}（新建 · 权限 0600 · 不经过聊天记录与模型）
      </div>

      {isWaiting && (
        <div className="mt-3 space-y-2">
          <div className="flex items-center justify-between text-[11px] text-muted-foreground">
            <span>内容仅保存在当前输入框内存中，提交/取消/离开后立即清空。</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleToggleMultiline}
                className="text-foreground/80 hover:underline cursor-pointer"
              >
                {multiline ? "切回单行" : "多行输入"}
              </button>
              <button
                type="button"
                onClick={() => setRevealed((v) => !v)}
                className="inline-flex items-center gap-1 text-foreground/80 hover:underline cursor-pointer"
              >
                {revealed ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
                {revealed ? "隐藏" : "显示"}
              </button>
            </div>
          </div>
          {multiline ? (
            <textarea
              value={value}
              onChange={(e) => setValue(e.target.value)}
              rows={4}
              autoComplete="off"
              spellCheck={false}
              aria-label="私密内容"
              placeholder="在此输入或粘贴需要安全写入的内容…"
              className={`w-full rounded-md border border-input bg-background px-2.5 py-2 font-mono text-xs focus:outline-none focus:ring-2 focus:ring-ring ${revealed ? "" : "[-webkit-text-security:disc]"}`}
            />
          ) : (
            <input
              type={revealed ? "text" : "password"}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              autoComplete="new-password"
              spellCheck={false}
              aria-label="私密内容"
              placeholder="在此输入或粘贴密钥…"
              className="w-full rounded-md border border-input bg-background px-2.5 py-2 font-mono text-xs focus:outline-none focus:ring-2 focus:ring-ring"
            />
          )}
          <div className="flex items-center justify-end gap-2">
            <Button type="button" size="sm" variant="outline" disabled={submitting} onClick={() => void handleCancel()}>
              <XCircle className="h-3.5 w-3.5" /> 取消
            </Button>
            <Button type="button" size="sm" disabled={!value || submitting} onClick={() => void handleSubmit()}>
              {submitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
              安全写入文件
            </Button>
          </div>
        </div>
      )}

      {effectiveStatus === "saved" && (
        <div className="mt-2.5 flex items-center justify-between gap-2 text-emerald-700 dark:text-emerald-400">
          <span className="inline-flex items-center gap-1.5">
            <CheckCircle2 className="h-3.5 w-3.5" /> 已直接写入目标文件，内容未进入对话历史。
          </span>
          {!notified && (
            <Button size="sm" variant="outline" disabled={notifying} onClick={() => void handleNotify()}>
              {notifying && <Loader2 className="h-3 w-3 animate-spin" />}
              通知助手
            </Button>
          )}
        </div>
      )}

      {isTerminal && effectiveStatus !== "saved" && !notified && (
        <div className="mt-2.5 flex justify-end">
          <Button size="sm" variant="outline" disabled={notifying} onClick={() => void handleNotify()}>
            {notifying && <Loader2 className="h-3 w-3 animate-spin" />}
            通知助手
          </Button>
        </div>
      )}

      {effectiveError && <p className="mt-2 text-xs text-destructive">{effectiveError}</p>}
    </div>
  );
});
