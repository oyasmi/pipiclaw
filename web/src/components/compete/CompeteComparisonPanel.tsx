import { CheckCircle2, ExternalLink, FileDiff, FileText, Send, ShieldAlert, XCircle } from "lucide-react";
import { type FormEvent, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatDurationZh, formatExecutionSummaryZh, runStatusLabelZh } from "@/lib/labels";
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
        <CheckCircle2 className="h-3 w-3" /> 验证通过
      </Badge>
    );
  }
  if (run.verificationVerdict === "fail") {
    return (
      <Badge variant="destructive" className="gap-1">
        <XCircle className="h-3 w-3" /> 验证未通过
      </Badge>
    );
  }
  if (run.verdictMissing) {
    return (
      <Badge variant="warning" className="gap-1">
        <ShieldAlert className="h-3 w-3" /> 缺少验证结论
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
    } catch {
      // Caller surfaces the error toast; preserve the draft text for retry.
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
                    <span className="truncate text-ui font-medium text-foreground">{run.agent}</span>
                    {run.item && <Badge variant="outline">{run.item}</Badge>}
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-xs text-muted-foreground">
                    <span className="whitespace-nowrap">{run.runId}</span>
                    {run.model && <span className="whitespace-nowrap">{run.model}</span>}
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
                  {runStatusLabelZh(run.status)}
                </Badge>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {verdictBadge(run)}
                {run.purpose === "verify" && <Badge variant="secondary">独立验证器</Badge>}
                {run.worktree && <Badge variant="outline">{run.worktree.changedFiles.length} 个文件变更</Badge>}
              </div>

              <div className="grid grid-cols-2 gap-2 rounded-md bg-secondary/45 px-2.5 py-2 text-xs tabular-nums">
                <div>
                  <div className="text-muted-foreground">耗时</div>
                  <div className="mt-0.5 whitespace-nowrap font-mono font-medium text-foreground">
                    {formatDurationZh(run.durationMs)}
                  </div>
                </div>
                <div>
                  <div className="text-muted-foreground">费用</div>
                  <div className="mt-0.5 whitespace-nowrap font-mono font-medium text-foreground">
                    {run.costKnown && run.usd !== undefined ? formatUsd(run.usd) : "未知"}
                  </div>
                </div>
              </div>

              {run.executionSummary &&
                (() => {
                  const formatted = formatExecutionSummaryZh(run.executionSummary);
                  const pipeIdx = formatted.indexOf("|");
                  if (pipeIdx === -1) {
                    return (
                      <p
                        title={run.executionSummary}
                        className="line-clamp-3 break-words text-xs leading-relaxed text-muted-foreground"
                      >
                        {formatted}
                      </p>
                    );
                  }
                  const head = formatted.slice(0, pipeIdx).trim();
                  const tail = formatted.slice(pipeIdx + 1).trim();
                  return (
                    <div title={run.executionSummary} className="space-y-0.5 text-xs text-muted-foreground">
                      <div className="truncate">{head}</div>
                      <div className="truncate font-mono text-xs text-muted-foreground/90">{tail}</div>
                    </div>
                  );
                })()}
              {run.failureReason && (
                <p className="rounded bg-destructive/10 px-2 py-1 text-xs text-destructive">{run.failureReason}</p>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-1.5 border-t border-border pt-2.5">
              <Button size="sm" variant="secondary" className="h-7 text-xs" onClick={() => onInspectRunLog(run.runId)}>
                <FileText className="h-3 w-3" /> 查看日志
              </Button>
              {run.worktree && (
                <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => onInspectRunDiff(run.runId)}>
                  <FileDiff className="h-3 w-3" /> 代码 Diff
                </Button>
              )}
              {run.outputRawUrl && (
                <Button size="sm" variant="ghost" className="h-7 text-xs" asChild>
                  <a href={run.outputRawUrl} target="_blank" rel="noopener noreferrer" title="在新标签打开原文件">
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
