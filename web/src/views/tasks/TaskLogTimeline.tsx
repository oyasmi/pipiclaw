import { CheckCircle2, Loader2, RefreshCw, ShieldAlert, XCircle } from "lucide-react";
import { MarkdownView } from "@/components/chat/MarkdownView";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { collapseToolNames, taskStepReasonLabelZh, taskTimelineKindLabelZh } from "@/lib/labels";
import type { TaskLogPageResponse } from "@/lib/review-types";
import { cn, formatLocalTimestampShort } from "@/lib/utils";

export function TaskLogTimeline({
  logPage,
  logLoading,
  onLoadLog,
  onInspectRunLog,
  onInspectJobLog,
  onOpenMarkdownPreview,
}: {
  logPage: TaskLogPageResponse | null;
  logLoading: boolean;
  onLoadLog: (beforeSeq?: number) => void;
  onInspectRunLog: (runId: string) => void;
  onInspectJobLog: (jobId: string) => void;
  onOpenMarkdownPreview: (scope: "cwd" | "desk", path: string) => void;
}) {
  const visibleLogEntries = (logPage?.entries ?? []).filter(
    (e) =>
      e.record.kind !== "checkpoint" &&
      e.record.kind !== "input_ack" &&
      e.record.kind !== "report_delivered" &&
      e.record.kind !== "ask_delivered",
  );

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <span className="text-xs text-muted-foreground">
          共 {visibleLogEntries.length} 条关键记录
          {logPage && logPage.total > visibleLogEntries.length ? `（含系统检查点共 ${logPage.total} 条）` : ""}
          （最新在底部）
        </span>
        <div className="flex items-center gap-1.5">
          {logPage?.hasMore && logPage.nextBeforeSeq !== undefined && (
            <Button size="sm" variant="outline" disabled={logLoading} onClick={() => onLoadLog(logPage.nextBeforeSeq)}>
              加载更早记录
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={() => onLoadLog()} disabled={logLoading}>
            <RefreshCw className={cn("h-3.5 w-3.5", logLoading && "animate-spin")} /> 刷新
          </Button>
        </div>
      </div>

      {logLoading && !logPage ? (
        <div className="flex items-center justify-center py-10 text-xs text-muted-foreground">
          <Loader2 className="mr-2 h-4 w-4 animate-spin" /> 正在读取任务记录…
        </div>
      ) : visibleLogEntries.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border py-10 text-center text-xs text-muted-foreground">
          暂无执行日志记录。
        </div>
      ) : (
        <div className="space-y-2">
          {visibleLogEntries.map(({ index, record }) => {
            const rawBody = record.question ?? record.text ?? record.note ?? record.reason ?? "";
            const trimmedBody = rawBody.trim();
            const cleanedBody =
              trimmedBody === "(无)" || trimmedBody === "（无）" || trimmedBody === "无"
                ? ""
                : record.kind === "step"
                  ? taskStepReasonLabelZh(trimmedBody)
                  : trimmedBody;
            const fullBody = [cleanedBody, record.error ? `错误：${record.error}` : ""].filter(Boolean).join("\n");
            const groupedTools = record.tools ? collapseToolNames(record.tools) : [];

            const isJobRecord =
              (record.kind === "dispatch" || record.kind === "settle") &&
              (record.agent === "job" || Boolean(record.ref && !/^run_/i.test(record.ref)));
            const kindLabel =
              isJobRecord && record.kind === "dispatch"
                ? "启动作业"
                : isJobRecord && record.kind === "settle"
                  ? "作业结束"
                  : taskTimelineKindLabelZh(record.kind);

            return (
              <div
                key={`${index}-${record.id ?? record.ts}`}
                className="rounded-lg border border-border bg-card p-3 text-xs space-y-1.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant="outline" className="text-xs">
                      {kindLabel}
                      {record.seq !== undefined ? ` #${record.seq}` : ""}
                    </Badge>
                    {record.ref && (
                      <button
                        type="button"
                        onClick={() =>
                          /^run_/i.test(record.ref!) ? onInspectRunLog(record.ref!) : onInspectJobLog(record.ref!)
                        }
                        className="font-mono text-xs text-info hover:underline cursor-pointer"
                      >
                        {record.ref}
                      </button>
                    )}
                    {record.agent && record.agent !== "job" && (
                      <span className="text-muted-foreground">{record.agent}</span>
                    )}
                    {record.item && <Badge variant="secondary">{record.item}</Badge>}
                    {record.verdict === "pass" && (
                      <Badge variant="success" className="gap-1">
                        <CheckCircle2 className="h-3 w-3" /> 验证通过
                      </Badge>
                    )}
                    {record.verdict === "fail" && (
                      <Badge variant="destructive" className="gap-1">
                        <XCircle className="h-3 w-3" /> 验证未通过
                      </Badge>
                    )}
                    {record.verdictMissing && (
                      <Badge variant="warning" className="gap-1">
                        <ShieldAlert className="h-3 w-3" /> 缺少验证结论
                      </Badge>
                    )}
                    {record.kind === "stall" && (
                      <Badge variant="destructive">静默 {record.silentMinutes} 分钟</Badge>
                    )}
                  </div>
                  <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground" title={record.ts}>
                    {formatLocalTimestampShort(record.ts)}
                  </span>
                </div>

                {fullBody && (
                  <MarkdownView
                    content={fullBody}
                    className="pipi-md-compact"
                    onOpenMarkdownPath={(p) => onOpenMarkdownPreview("cwd", p)}
                  />
                )}
                {groupedTools.length > 0 && (
                  <div className="flex flex-wrap gap-1 pt-0.5">
                    {groupedTools.map(({ name, count }) => (
                      <span
                        key={name}
                        className="rounded bg-secondary px-1.5 py-0.5 font-mono text-xs text-muted-foreground"
                      >
                        {count > 1 ? `${name} ×${count}` : name}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
