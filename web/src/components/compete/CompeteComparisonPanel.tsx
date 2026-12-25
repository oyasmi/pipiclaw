import { CheckCircle2, ExternalLink, FileDiff, FileText, Send, ShieldAlert, XCircle } from "lucide-react";
import { type FormEvent, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { RunSummary } from "@/lib/review-types";
import { formatUsd } from "@/lib/utils";

interface CompeteComparisonPanelProps {
  runs: RunSummary[];
  onInspectRunLog: (runId: string) => void;
  onInspectRunDiff: (runId: string) => void;
  onSendDecision?: (text: string) => Promise<void>;
}

function verdictBadge(run: RunSummary) {
  if (run.verificationVerdict === "pass") {
    return (
      <Badge variant="success" className="gap-1">
        <CheckCircle2 className="h-3 w-3" /> VERDICT: PASS
      </Badge>
    );
  }
  if (run.verificationVerdict === "fail") {
    return (
      <Badge variant="destructive" className="gap-1">
        <XCircle className="h-3 w-3" /> VERDICT: FAIL
      </Badge>
    );
  }
  if (run.verdictMissing) {
    return (
      <Badge variant="warning" className="gap-1">
        <ShieldAlert className="h-3 w-3" /> VERDICT: MISSING
      </Badge>
    );
  }
  return null;
}

export function CompeteComparisonPanel({
  runs,
  onInspectRunLog,
  onInspectRunDiff,
  onSendDecision,
}: CompeteComparisonPanelProps) {
  const [decisionText, setDecisionText] = useState("");
  const [sending, setSending] = useState(false);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = decisionText.trim();
    if (!trimmed || !onSendDecision) return;
    setSending(true);
    try {
      await onSendDecision(trimmed);
      setDecisionText("");
    } finally {
      setSending(false);
    }
  };

  if (runs.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-border py-10 text-center text-xs text-muted-foreground">
        暂无并行的候选委派记录。
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
        {runs.map((run) => (
          <div
            key={run.runId}
            className="flex flex-col justify-between gap-3 rounded-xl border border-border bg-card p-3.5"
          >
            <div className="space-y-2">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-[13px] font-medium text-foreground">{run.agent}</span>
                    {run.item && <Badge variant="outline">{run.item}</Badge>}
                  </div>
                  <div className="mt-0.5 font-mono text-[11px] text-muted-foreground">
                    {run.runId}
                    {run.model ? ` · ${run.model}` : ""}
                  </div>
                </div>
                <Badge
                  variant={
                    run.status === "completed"
                      ? "success"
                      : run.status === "running"
                        ? "info"
                        : run.status === "failed"
                          ? "destructive"
                          : "outline"
                  }
                >
                  {run.status}
                </Badge>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {verdictBadge(run)}
                {run.purpose === "verify" && <Badge variant="secondary">独立验证器</Badge>}
                {run.worktree && (
                  <Badge variant="outline">{run.worktree.changedFiles.length} 个文件变更</Badge>
                )}
              </div>

              <div className="grid grid-cols-2 gap-1.5 rounded-md bg-secondary/45 px-2.5 py-2 text-[11px] tabular-nums">
                <div>
                  <span className="text-muted-foreground">耗时：</span>
                  <span className="font-mono text-foreground">{(run.durationMs / 1000).toFixed(1)}s</span>
                </div>
                <div>
                  <span className="text-muted-foreground">费用：</span>
                  <span className="font-mono text-foreground">
                    {run.costKnown && run.usd !== undefined ? formatUsd(run.usd) : "未知"}
                  </span>
                </div>
              </div>

              {run.executionSummary && (
                <p className="line-clamp-3 text-xs leading-relaxed text-muted-foreground">
                  {run.executionSummary}
                </p>
              )}
              {run.failureReason && (
                <p className="rounded bg-destructive/10 px-2 py-1 text-[11px] text-destructive">
                  {run.failureReason}
                </p>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-1.5 border-t border-border pt-2.5">
              <Button size="sm" variant="secondary" className="h-7 text-[11.5px]" onClick={() => onInspectRunLog(run.runId)}>
                <FileText className="h-3 w-3" /> 查看输出
              </Button>
              {run.worktree && (
                <Button size="sm" variant="outline" className="h-7 text-[11.5px]" onClick={() => onInspectRunDiff(run.runId)}>
                  <FileDiff className="h-3 w-3" /> 代码 Diff
                </Button>
              )}
              {run.outputRawUrl && (
                <Button size="sm" variant="ghost" className="h-7 text-[11.5px]" asChild>
                  <a href={run.outputRawUrl} target="_blank" rel="noopener noreferrer" title="在新标签 / PipiView 打开">
                    <ExternalLink className="h-3 w-3" /> 原文件
                  </a>
                </Button>
              )}
            </div>
          </div>
        ))}
      </div>

      {onSendDecision && (
        <form onSubmit={handleSubmit} className="flex items-center gap-2 rounded-xl border border-border bg-card p-3">
          <Input
            value={decisionText}
            onChange={(e) => setDecisionText(e.target.value)}
            placeholder="向任务负责人拍板选定候选方案（如：采用 run_xxx 的实现并补充边界测试）…"
            className="h-8 text-xs"
          />
          <Button type="submit" size="sm" disabled={!decisionText.trim() || sending}>
            <Send className="h-3.5 w-3.5" /> 拍板发送
          </Button>
        </form>
      )}
    </div>
  );
}
