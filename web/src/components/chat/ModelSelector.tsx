import { Check, ChevronDown } from "lucide-react";
import { useState } from "react";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import type { ModelsCatalog, RuntimeSnapshot } from "@/lib/types";
import { cn, formatTokensCompact } from "@/lib/utils";

const thinkingLabels: Record<string, string> = {
  off: "关闭",
  minimal: "最低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "很高",
  max: "最高",
};

interface ModelSelectorProps {
  runtime: RuntimeSnapshot;
  modelsCatalog: ModelsCatalog | null;
  isBusy: boolean;
  onUpdateRuntime: (patch: { model?: string; thinking?: string; setDefault?: boolean }) => Promise<void>;
}

export function ModelSelector({ runtime, modelsCatalog, isBusy, onUpdateRuntime }: ModelSelectorProps) {
  const [modelPopoverOpen, setModelPopoverOpen] = useState(false);
  const [modelSearch, setModelSearch] = useState("");
  const [saveAsDefault, setSaveAsDefault] = useState(false);
  const [updatingRuntime, setUpdatingRuntime] = useState(false);

  const currentModel = modelsCatalog?.models.find((m) => m.ref === runtime.model);
  const modelName = currentModel?.name || runtime.model.split("/").at(-1);
  const filteredModels = (modelsCatalog?.models ?? []).filter((m) => {
    if (!modelSearch.trim()) return true;
    const q = modelSearch.trim().toLowerCase();
    return m.ref.toLowerCase().includes(q) || m.name.toLowerCase().includes(q);
  });

  const applyModelOrThinking = async (patch: { model?: string; thinking?: string }) => {
    setUpdatingRuntime(true);
    try {
      await onUpdateRuntime({ ...patch, setDefault: saveAsDefault });
      if (patch.model) setModelPopoverOpen(false);
    } finally {
      setUpdatingRuntime(false);
    }
  };

  return (
    <Popover open={modelPopoverOpen} onOpenChange={setModelPopoverOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={isBusy}
          title={isBusy ? "回合进行中不可切换模型" : `切换模型与思考档位 · ${runtime.model}`}
          aria-label={isBusy ? "回合进行中不可切换模型" : "切换模型与思考档位"}
          className="inline-flex h-9 min-w-0 max-w-full items-center gap-1.5 rounded-md px-2 text-ui text-secondary-foreground hover:bg-accent disabled:opacity-60"
        >
          <span className="truncate">{modelName}</span>
          <span className="shrink-0 text-muted-foreground">
            · {thinkingLabels[runtime.thinkingLevel] ?? runtime.thinkingLevel}
          </span>
          <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" collisionPadding={8} className="w-[350px] space-y-3 p-3">
        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-sm font-medium text-foreground">思考档位</span>
            <span className="text-xs text-muted-foreground">当前：{runtime.thinkingLevel}</span>
          </div>
          <div className="flex flex-wrap gap-1">
            {(runtime.availableThinkingLevels.length > 0
              ? runtime.availableThinkingLevels
              : ["off", "low", "medium", "high"]
            ).map((level) => (
              <button
                key={level}
                type="button"
                disabled={updatingRuntime || isBusy}
                title={level}
                aria-pressed={level === runtime.thinkingLevel}
                onClick={() => void applyModelOrThinking({ thinking: level })}
                className={cn(
                  "rounded-md border px-2 py-1 text-xs font-medium transition-colors cursor-pointer",
                  runtime.thinkingLevel === level
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border bg-secondary/60 text-foreground hover:bg-accent",
                )}
              >
                {thinkingLabels[level] ?? level}
              </button>
            ))}
          </div>
        </div>

        <div className="border-t border-border pt-2.5 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-sm font-medium text-foreground">模型</span>
            <label className="flex items-center gap-1.5 text-xs text-muted-foreground cursor-pointer">
              <Switch checked={saveAsDefault} onCheckedChange={setSaveAsDefault} />
              设为全局默认
            </label>
          </div>
          <Input
            value={modelSearch}
            onChange={(e) => setModelSearch(e.target.value)}
            placeholder="搜索模型（provider / id）…"
            className="h-9 text-sm"
          />
          <div className="max-h-56 overflow-y-auto space-y-0.5 pr-0.5">
            {filteredModels.length === 0 ? (
              <div className="py-4 text-center text-xs text-muted-foreground">暂无匹配模型</div>
            ) : (
              filteredModels.map((m) => {
                const selected = m.ref === runtime.model;
                return (
                  <button
                    key={m.ref}
                    type="button"
                    disabled={updatingRuntime || isBusy}
                    onClick={() => void applyModelOrThinking({ model: m.ref })}
                    className={cn(
                      "flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left transition-colors cursor-pointer",
                      selected ? "bg-accent text-foreground" : "hover:bg-accent/60",
                    )}
                  >
                    <div className="min-w-0">
                      <div className="truncate font-mono text-xs font-medium">{m.ref}</div>
                      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                        <span>{formatTokensCompact(m.contextWindow)} ctx</span>
                        {m.reasoning && <span>· 推理</span>}
                        {m.vision && <span>· 看图</span>}
                      </div>
                    </div>
                    {selected && <Check className="h-3.5 w-3.5 shrink-0 text-primary" />}
                  </button>
                );
              })
            )}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}
