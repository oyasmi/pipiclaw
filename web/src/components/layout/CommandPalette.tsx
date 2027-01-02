import { Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { actionGroupLabel, type ConsolePaletteAction, filterPaletteActions } from "@/lib/console-actions";
import { cn } from "@/lib/utils";

interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  actions: ConsolePaletteAction[];
}

export function CommandPalette({ open, onOpenChange, actions }: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  const filtered = useMemo(() => filterPaletteActions(actions, query), [actions, query]);

  useEffect(() => {
    if (!open) {
      setQuery("");
      setSelectedIndex(0);
    }
  }, [open]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    listRef.current
      ?.querySelector<HTMLElement>('[data-palette-selected="true"]')
      ?.scrollIntoView?.({ block: "nearest" });
  }, [selectedIndex, open]);

  const execute = (action: ConsolePaletteAction | undefined) => {
    if (!action || action.disabledReason) return;
    onOpenChange(false);
    action.run();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent hideClose className="max-w-lg gap-0 overflow-hidden p-0">
        <DialogTitle className="sr-only">全局命令面板</DialogTitle>
        <DialogDescription className="sr-only">快速搜索并执行对话、视图、工位和面板命令。</DialogDescription>
        <div className="flex items-center gap-2 border-b border-border px-3.5 py-2.5">
          <Search className="h-4 w-4 shrink-0 text-muted-foreground" />
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setSelectedIndex((i) => (filtered.length > 0 ? (i + 1) % filtered.length : 0));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setSelectedIndex((i) => (filtered.length > 0 ? (i - 1 + filtered.length) % filtered.length : 0));
              } else if (e.key === "Enter") {
                e.preventDefault();
                execute(filtered[selectedIndex]);
              }
            }}
            placeholder="输入命令、视图、工位或对话标题…"
            aria-label="搜索命令"
            className="w-full bg-transparent text-sm text-foreground placeholder:text-muted-foreground focus:outline-none"
          />
          <kbd className="shrink-0 rounded border border-border bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
            ESC
          </kbd>
        </div>

        <div ref={listRef} className="max-h-80 overflow-y-auto p-1.5">
          {filtered.length === 0 ? (
            <div className="py-8 text-center text-xs text-muted-foreground">未找到匹配的命令。</div>
          ) : (
            filtered.map((action, idx) => {
              const prevGroup = idx > 0 ? filtered[idx - 1]?.group : undefined;
              const showGroup = !query.trim() && prevGroup !== action.group;
              const disabled = Boolean(action.disabledReason);
              return (
                <div key={action.id}>
                  {showGroup && (
                    <div className="px-2.5 pb-1 pt-2 text-[11px] font-medium text-muted-foreground">
                      {actionGroupLabel(action.group)}
                    </div>
                  )}
                  <button
                    type="button"
                    disabled={disabled}
                    data-palette-selected={idx === selectedIndex ? "true" : undefined}
                    onMouseEnter={() => setSelectedIndex(idx)}
                    onClick={() => execute(action)}
                    className={cn(
                      "flex w-full items-center justify-between gap-3 rounded-md px-2.5 py-2 text-left text-xs transition-colors",
                      disabled
                        ? "cursor-not-allowed opacity-50"
                        : idx === selectedIndex
                          ? "bg-accent text-foreground cursor-pointer"
                          : "text-foreground/90 hover:bg-accent/50 cursor-pointer",
                    )}
                  >
                    <div className="min-w-0">
                      <div className="truncate font-medium">{action.title}</div>
                      {(action.disabledReason || action.subtitle) && (
                        <div className="truncate text-[11px] text-muted-foreground">
                          {action.disabledReason ?? action.subtitle}
                        </div>
                      )}
                    </div>
                    {action.shortcut && (
                      <kbd className="shrink-0 rounded border border-border bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                        {action.shortcut}
                      </kbd>
                    )}
                  </button>
                </div>
              );
            })
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
