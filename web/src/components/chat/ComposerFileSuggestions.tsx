import { FileText, Loader2 } from "lucide-react";
import { useEffect, useRef } from "react";
import { Badge } from "@/components/ui/badge";
import type { FileSuggestion } from "@/lib/review-types";
import { cn } from "@/lib/utils";

interface ComposerFileSuggestionsProps {
  mode: "tracked" | "all";
  query: string;
  items: FileSuggestion[];
  loading: boolean;
  truncated: boolean;
  selectedIndex: number;
  aboveInput: boolean;
  onHoverIndex: (idx: number) => void;
  onSelect: (item: FileSuggestion) => void;
}

export function ComposerFileSuggestions({
  mode,
  query,
  items,
  loading,
  truncated,
  selectedIndex,
  aboveInput,
  onHoverIndex,
  onSelect,
}: ComposerFileSuggestionsProps) {
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>('[role="option"][aria-selected="true"]')
      ?.scrollIntoView?.({ block: "nearest" });
  }, [selectedIndex, items.length]);

  return (
    <div
      role="listbox"
      aria-label="文件引用补全"
      className={cn(
        "absolute inset-x-0 z-30 flex flex-col overflow-hidden rounded-xl border bg-popover shadow-xl",
        aboveInput ? "bottom-full mb-2 max-h-[min(48dvh,24rem)]" : "top-full mt-2 max-h-[min(42dvh,22rem)]",
      )}
    >
      <div className="flex shrink-0 items-center justify-between border-b border-border/60 px-3 py-1.5 text-xs text-muted-foreground">
        <span className="font-medium">
          引用文件（{mode === "all" ? "含忽略文件" : "仓库文件"} · ↑/↓ 选择，Tab / Enter 添加）
        </span>
        {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
      </div>
      <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto p-1">
        {items.length === 0 && !loading ? (
          <div className="px-3 py-3 text-xs text-muted-foreground">
            {query ? `未找到匹配「${query}」的文件。` : "暂无可引用的文件。"}
          </div>
        ) : (
          items.map((item, idx) => (
            <button
              key={item.path}
              type="button"
              role="option"
              aria-selected={idx === selectedIndex}
              onMouseEnter={() => onHoverIndex(idx)}
              onClick={() => onSelect(item)}
              className={cn(
                "flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors cursor-pointer",
                idx === selectedIndex ? "bg-accent text-foreground" : "text-popover-foreground hover:bg-accent/50",
              )}
            >
              <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <div className="min-w-0 flex-1">
                <div className="truncate font-mono font-medium text-foreground">{item.name}</div>
                {item.dir && <div className="truncate font-mono text-[11px] text-muted-foreground">{item.dir}</div>}
              </div>
              {!item.tracked && mode === "all" && (
                <Badge variant="outline" className="shrink-0 text-[10px]">
                  未追踪
                </Badge>
              )}
            </button>
          ))
        )}
      </div>
      {truncated && (
        <div className="shrink-0 border-t border-border/50 px-3 py-1 text-[11px] text-muted-foreground">
          匹配项较多，请输入更具体的路径关键词缩小范围。
        </div>
      )}
    </div>
  );
}
