import { Clock, X } from "lucide-react";
import type { QueuedResponseSummary } from "@/lib/review-types";

interface QueuedResponsesStripProps {
  items: QueuedResponseSummary[];
  onCancel: (responseId: string) => void;
}

export function QueuedResponsesStrip({ items, onCancel }: QueuedResponsesStripProps) {
  if (items.length === 0) return null;
  return (
    <div className="shrink-0 px-4 pt-1 @[650px]:px-7">
      <div className="mx-auto max-w-thread rounded-lg border border-border/80 bg-secondary/50 px-3 py-2 text-xs">
        <div className="mb-1 flex items-center gap-1.5 font-medium text-muted-foreground">
          <Clock className="h-3.5 w-3.5" />
          <span>排队中（{items.length} 条）</span>
        </div>
        <div className="space-y-1">
          {items.map((item) => (
            <div key={item.id} className="flex items-center justify-between gap-2 rounded bg-card/80 px-2 py-1">
              <span className="truncate text-foreground/90">{item.preview}</span>
              <button
                type="button"
                aria-label={`撤回排队消息 ${item.preview}`}
                onClick={() => onCancel(item.id)}
                className="inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-secondary hover:text-destructive cursor-pointer"
              >
                <X className="h-3 w-3" /> 撤回
              </button>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
