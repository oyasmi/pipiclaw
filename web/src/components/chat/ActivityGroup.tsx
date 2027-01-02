import {
  AlertTriangle,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileText,
  Loader2,
  Wrench,
  X,
} from "lucide-react";
import { memo, useEffect, useState } from "react";
import { toast } from "sonner";
import { MarkdownView } from "@/components/chat/MarkdownView";
import { DiffPatchBody } from "@/components/diff/DiffPatchBody";
import { Badge } from "@/components/ui/badge";
import { isPreviewableRelativePath, resolveInlineEditPatch, slicePatchLines, stripAnsi } from "@/lib/diff-parse";
import type { WireConversationItem } from "@/lib/types";
import { cn, summarizeToolCall } from "@/lib/utils";

const INLINE_DIFF_COLLAPSE_LINES = 180;

function formatToolDurationCompact(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const min = Math.floor(ms / 60_000);
  const sec = Math.round((ms % 60_000) / 1000);
  return sec > 0 ? `${min}m${sec}s` : `${min}m`;
}

export type ActivityStep = { reasoning?: WireConversationItem; tools: WireConversationItem[] };

function reasoningSummaryText(item?: WireConversationItem): string {
  return (item?.summary ?? [])
    .map((s) => s.text)
    .join("\n")
    .trim();
}

export const ReasoningBlock = memo(function ReasoningBlock({
  item,
  streaming = false,
}: {
  item: WireConversationItem;
  streaming?: boolean;
}) {
  const inProgress = item.status === "in_progress";
  const [expanded, setExpanded] = useState(inProgress);
  const text = reasoningSummaryText(item);

  useEffect(() => {
    if (!inProgress) setExpanded(false);
  }, [inProgress]);

  if (!text && !inProgress) return null;

  return (
    <div className="mb-2">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className="flex min-h-8 items-center gap-2 py-1.5 text-left text-ui text-muted-foreground hover:text-foreground cursor-pointer"
      >
        {inProgress ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin text-info" />
        ) : (
          <Brain className="h-3.5 w-3.5 text-muted-foreground" />
        )}
        <span className="font-medium">{inProgress ? "正在思考…" : "已思考"}</span>
        <span className="ml-auto">
          {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        </span>
      </button>
      {expanded && text && (
        <div className="max-h-56 overflow-y-auto rounded-md bg-secondary px-3 py-2">
          <MarkdownView
            content={text}
            streaming={streaming && inProgress}
            className="pipi-md-compact text-muted-foreground"
          />
        </div>
      )}
    </div>
  );
});

function areActivityStepsEqual(a: ActivityStep[], b: ActivityStep[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const sa = a[i]!;
    const sb = b[i]!;
    if (sa.reasoning !== sb.reasoning) return false;
    if (sa.tools.length !== sb.tools.length) return false;
    for (let j = 0; j < sa.tools.length; j++) {
      if (sa.tools[j] !== sb.tools[j]) return false;
    }
  }
  return true;
}

export const ActivityGroupCard = memo(
  function ActivityGroupCard({
    steps,
    onPreviewDocument,
  }: {
    steps: ActivityStep[];
    onPreviewDocument?: (scope: "cwd" | "desk", path: string) => void;
  }) {
    const allTools = steps.flatMap((s) => s.tools);
    const hasReasoning = steps.some((s) => Boolean(reasoningSummaryText(s.reasoning)));
    const anyRunning = allTools.some((i) => i.status === "in_progress");
    const [expandedToolIds, setExpandedToolIds] = useState<Record<string, boolean>>({});
    const [expandedDiffIds, setExpandedDiffIds] = useState<Record<string, boolean>>({});
    const [manualOpen, setManualOpen] = useState<boolean>();

    const completedCount = allTools.filter((i) => i.status === "completed").length;
    const failedCount = allTools.filter((i) => i.status === "failed" && i.pipiclaw_failure).length;

    const groupOpen = manualOpen ?? (anyRunning || failedCount > 0);
    const summaryLabel = (() => {
      if (allTools.length === 0) return "已思考";
      if (anyRunning) return `${hasReasoning ? "已思考 · " : ""}正在执行工具（${completedCount}/${allTools.length}）`;
      return `${hasReasoning ? "已思考 · " : ""}工具调用（${allTools.length} 次${failedCount > 0 ? ` · ${failedCount} 项报错` : ""}）`;
    })();

    return (
      <div className="mb-2">
        <button
          type="button"
          aria-expanded={groupOpen}
          onClick={() => setManualOpen(!groupOpen)}
          className="flex min-h-8 items-center gap-2 py-1.5 text-left text-ui text-muted-foreground hover:text-foreground cursor-pointer"
        >
          {anyRunning ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-info" />
          ) : allTools.length > 0 ? (
            <Wrench className="h-3.5 w-3.5 text-muted-foreground" />
          ) : (
            <Brain className="h-3.5 w-3.5 text-muted-foreground" />
          )}
          <span className={failedCount ? "text-destructive" : undefined}>{summaryLabel}</span>
          <span className="ml-auto">
            {groupOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
          </span>
        </button>

        {groupOpen && (
          <div className="my-2 divide-y rounded-lg bg-secondary/60">
            {steps.map((step, stepIdx) => {
              const summaryText = reasoningSummaryText(step.reasoning);
              const stepKey = step.reasoning?.id ?? step.tools[0]?.id ?? `step-${stepIdx}`;
              return (
                <div key={stepKey} className="divide-y divide-border/50">
                  {summaryText && (
                    <div className="max-h-48 overflow-auto px-3 py-2">
                      <MarkdownView content={summaryText} className="pipi-md-compact text-muted-foreground" />
                    </div>
                  )}
                  {step.tools.map((tool) => {
                    const open = Boolean(expandedToolIds[tool.id]);
                    const running = tool.status === "in_progress";
                    const hardFail = tool.status === "failed" && Boolean(tool.pipiclaw_failure);
                    const softFail = tool.status === "failed" && !tool.pipiclaw_failure;
                    const summary = summarizeToolCall(tool.name ?? "tool", tool.arguments ?? "{}");
                    const inlineEdit = resolveInlineEditPatch(tool);
                    const stripOutputAnsi = tool.name === "bash" || tool.name === "job";
                    const rawOutput = tool.output ?? tool.error?.content;
                    const cleanOutput = rawOutput && stripOutputAnsi ? stripAnsi(rawOutput) : rawOutput;
                    const canPreview = Boolean(
                      onPreviewDocument && inlineEdit?.path && isPreviewableRelativePath(inlineEdit.path),
                    );
                    const diffExpanded = Boolean(expandedDiffIds[tool.id]);
                    const sliced = inlineEdit
                      ? diffExpanded
                        ? { patch: inlineEdit.patch, collapsed: false, totalLines: 0 }
                        : slicePatchLines(inlineEdit.patch, INLINE_DIFF_COLLAPSE_LINES)
                      : null;

                    return (
                      <div key={tool.id} className="px-3 py-1 text-xs">
                        <div className="flex min-h-8 w-full items-center gap-1.5">
                          <button
                            type="button"
                            aria-expanded={open}
                            onClick={() => setExpandedToolIds((prev) => ({ ...prev, [tool.id]: !prev[tool.id] }))}
                            className="flex min-w-0 flex-1 items-center gap-2 py-1 text-left cursor-pointer"
                          >
                            {running ? (
                              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-info" />
                            ) : hardFail ? (
                              <X className="h-3.5 w-3.5 shrink-0 text-destructive" />
                            ) : softFail ? (
                              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                            ) : (
                              <Check className="h-3.5 w-3.5 shrink-0 text-success" />
                            )}
                            <span
                              className={cn(
                                "truncate font-mono text-xs",
                                softFail ? "text-muted-foreground" : "text-foreground/90",
                              )}
                            >
                              {summary}
                            </span>
                            {inlineEdit && (
                              <span className="shrink-0 font-mono text-[11px] tabular-nums">
                                <span className="text-emerald-600 dark:text-emerald-400">
                                  +{inlineEdit.patch.additions}
                                </span>
                                <span className="mx-0.5 text-muted-foreground">/</span>
                                <span className="text-rose-600 dark:text-rose-400">-{inlineEdit.patch.deletions}</span>
                              </span>
                            )}
                            {softFail && (
                              <Badge variant="outline" className="ml-1 text-xs">
                                自纠
                              </Badge>
                            )}
                            <span className="ml-auto flex shrink-0 items-center gap-1.5 text-muted-foreground">
                              {!running &&
                                typeof tool.pipiclaw_duration_ms === "number" &&
                                tool.pipiclaw_duration_ms >= 0 && (
                                  <span className="font-mono text-[11px] tabular-nums text-muted-foreground/80">
                                    {formatToolDurationCompact(tool.pipiclaw_duration_ms)}
                                  </span>
                                )}
                              {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                            </span>
                          </button>
                          {canPreview && inlineEdit?.path && (
                            <button
                              type="button"
                              title="在右侧预览此文件"
                              aria-label="预览文件"
                              onClick={() => onPreviewDocument?.("cwd", inlineEdit.path!.replace(/^\.\//, ""))}
                              className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-background hover:text-foreground cursor-pointer"
                            >
                              <FileText className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                        {hardFail && tool.pipiclaw_failure && (
                          <p className="mb-1 pl-5 text-xs text-destructive">{tool.pipiclaw_failure}</p>
                        )}
                        {open && (
                          <div className="mb-1.5 mt-1 space-y-1.5 pl-5">
                            {inlineEdit && sliced ? (
                              <div className="space-y-1.5">
                                <div className="flex items-center justify-between text-xs text-muted-foreground">
                                  <span>
                                    变更对比（+{inlineEdit.patch.additions} / -{inlineEdit.patch.deletions}）
                                  </span>
                                  <div className="flex items-center gap-1">
                                    <button
                                      type="button"
                                      onClick={() => {
                                        void navigator.clipboard
                                          .writeText(inlineEdit.rawDiff)
                                          .then(() => toast.success("已复制差异补丁"))
                                          .catch(() => toast.error("复制失败，请检查剪贴板权限"));
                                      }}
                                      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] hover:bg-background hover:text-foreground cursor-pointer"
                                    >
                                      <Copy className="h-3 w-3" /> 复制补丁
                                    </button>
                                  </div>
                                </div>
                                <div className="overflow-x-auto">
                                  <DiffPatchBody
                                    patch={sliced.patch}
                                    viewMode="unified"
                                    wrapLines={false}
                                    hostDiffCmd={`git diff -- ${inlineEdit.path ?? ""}`.trim()}
                                  />
                                </div>
                                {sliced.collapsed && (
                                  <button
                                    type="button"
                                    onClick={() => setExpandedDiffIds((prev) => ({ ...prev, [tool.id]: true }))}
                                    className="text-xs text-info hover:underline cursor-pointer"
                                  >
                                    展开全部 {sliced.totalLines} 行差异
                                  </button>
                                )}
                              </div>
                            ) : (
                              <>
                                {tool.arguments && tool.arguments !== "{}" && (
                                  <div>
                                    <div className="mb-0.5 text-xs text-muted-foreground">参数</div>
                                    <pre className="max-h-36 overflow-auto rounded-md border border-border bg-secondary/70 p-2 font-mono text-xs">
                                      {tool.arguments}
                                    </pre>
                                  </div>
                                )}
                                {cleanOutput && (
                                  <div>
                                    <div className="mb-0.5 text-xs text-muted-foreground">输出</div>
                                    <pre className="max-h-48 overflow-auto rounded-md border border-border bg-secondary/70 p-2 font-mono text-xs whitespace-pre-wrap">
                                      {cleanOutput}
                                    </pre>
                                  </div>
                                )}
                              </>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  },
  (prev, next) => prev.onPreviewDocument === next.onPreviewDocument && areActivityStepsEqual(prev.steps, next.steps),
);
