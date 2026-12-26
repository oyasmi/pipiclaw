import { AlertTriangle, Brain, Check, ChevronDown, ChevronRight, Loader2, Wrench, X } from "lucide-react";
import { useEffect, useState } from "react";
import { MarkdownView } from "@/components/chat/MarkdownView";
import { Badge } from "@/components/ui/badge";
import type { WireConversationItem } from "@/lib/types";
import { cn, summarizeToolCall } from "@/lib/utils";

export type ActivityStep = { reasoning?: WireConversationItem; tools: WireConversationItem[] };

function reasoningSummaryText(item?: WireConversationItem): string {
  return (item?.summary ?? [])
    .map((s) => s.text)
    .join("\n")
    .trim();
}

export function ReasoningBlock({ item }: { item: WireConversationItem }) {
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
          <MarkdownView content={text} className="pipi-md-compact text-muted-foreground" />
        </div>
      )}
    </div>
  );
}

export function ActivityGroupCard({ steps }: { steps: ActivityStep[] }) {
  const allTools = steps.flatMap((s) => s.tools);
  const hasReasoning = steps.some((s) => Boolean(reasoningSummaryText(s.reasoning)));
  const anyRunning = allTools.some((i) => i.status === "in_progress");
  const [expandedToolIds, setExpandedToolIds] = useState<Record<string, boolean>>({});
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

                  return (
                    <div key={tool.id} className="px-3 py-1 text-xs">
                      <button
                        type="button"
                        aria-expanded={open}
                        onClick={() => setExpandedToolIds((prev) => ({ ...prev, [tool.id]: !prev[tool.id] }))}
                        className="flex min-h-8 w-full items-center gap-2 py-1 text-left cursor-pointer"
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
                        {softFail && (
                          <Badge variant="outline" className="ml-1 text-xs">
                            自纠
                          </Badge>
                        )}
                        <span className="ml-auto text-muted-foreground">
                          {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                        </span>
                      </button>
                      {hardFail && tool.pipiclaw_failure && (
                        <p className="mb-1 pl-5 text-xs text-destructive">{tool.pipiclaw_failure}</p>
                      )}
                      {open && (
                        <div className="mb-1.5 mt-1 space-y-1.5 pl-5">
                          {tool.arguments && tool.arguments !== "{}" && (
                            <div>
                              <div className="mb-0.5 text-xs text-muted-foreground">参数</div>
                              <pre className="max-h-36 overflow-auto rounded-md border border-border bg-secondary/70 p-2 font-mono text-xs">
                                {tool.arguments}
                              </pre>
                            </div>
                          )}
                          {(tool.output || tool.error?.content) && (
                            <div>
                              <div className="mb-0.5 text-xs text-muted-foreground">输出</div>
                              <pre className="max-h-48 overflow-auto rounded-md border border-border bg-secondary/70 p-2 font-mono text-xs whitespace-pre-wrap">
                                {tool.output ?? tool.error?.content}
                              </pre>
                            </div>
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
}
