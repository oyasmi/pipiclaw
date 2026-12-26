import { Check, ChevronDown, Plus, Waypoints } from "lucide-react";
import { useState } from "react";
import { ModelOptions } from "@/components/chat/ModelSelector";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { ModelsCatalog } from "@/lib/types";
import { cn } from "@/lib/utils";
import type { SettingsSnapshot } from "../../../../src/webapi/console/settings-types";
import { Actions, changed, type Editor, ListLink, Row, write } from "./fields";

function Picker({
  label,
  value,
  models,
  empty,
  set,
}: {
  label: string;
  value: string | null;
  models: ModelsCatalog | null;
  empty: string;
  set: (v: string | null) => void;
}) {
  const [open, show] = useState(false);
  function select(v: string | null) {
    set(v);
    show(false);
  }
  return (
    <Popover open={open} onOpenChange={show} modal>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          aria-label={label}
          title={value ?? empty}
          className="h-9 w-full justify-between gap-2 font-normal sm:w-auto sm:max-w-[54%]"
        >
          <span className="truncate">{value ?? empty}</span>
          <ChevronDown className="size-4 shrink-0 text-muted-foreground" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[410px] max-w-[90vw] space-y-2">
        <button
          type="button"
          onClick={() => select(null)}
          className={cn(
            "flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-2 text-left text-ui transition-colors",
            value === null
              ? "bg-primary/10 font-medium text-primary-text dark:bg-primary/18"
              : "text-foreground hover:bg-accent/60",
          )}
        >
          <span>{empty}</span>
          {value === null && <Check className="h-3.5 w-3.5 shrink-0 text-primary-text" />}
        </button>
        <div className="my-1 border-t border-border" />
        <ModelOptions modelsCatalog={models} current={value} onSelect={select} />
      </PopoverContent>
    </Popover>
  );
}

export function ModelPage({
  editor,
  data,
  models,
}: {
  editor: Editor;
  data: SettingsSnapshot;
  models: ModelsCatalog | null;
}) {
  const [model, set] = useState(data.model);
  const patch = changed(data.model, model);
  const selected =
    models?.models.find((m) => m.ref === model.default) ?? models?.models.find((m) => m.ref === models.automaticModel);
  const levels =
    models?.availableThinkingLevels && models.availableThinkingLevels.length > 0
      ? models.availableThinkingLevels
      : ["off", "minimal", "low", "medium", "high", "xhigh"];
  const thinkingOptions = levels.includes(model.thinking) ? levels : [...levels, model.thinking];
  function updateModel(next: typeof model) {
    editor.clearError();
    set(next);
  }
  function picker(key: "default" | "fallback" | "subagent", label: string, hint: string, empty: string) {
    const ref = model[key];
    const unavailable = ref && models && !models.models.some((m) => m.ref === ref);
    return (
      <Row
        label={label}
        hint={
          <>
            {hint}
            {unavailable && <span className="mt-0.5 block text-warning">已选模型不可用，请检查供应商。</span>}
            {key === "default" && (!ref || unavailable) && models?.automaticModel && (
              <span className="mt-0.5 block break-all">自动选择将使用 {models.automaticModel}</span>
            )}
          </>
        }
      >
        <Picker
          label={label}
          models={models}
          value={ref}
          empty={empty}
          set={(v) => updateModel({ ...model, [key]: v })}
        />
      </Row>
    );
  }
  const empty = models?.models.length === 0;
  return (
    <>
      {empty && (
        <div className="mb-3 rounded-lg border bg-muted/60 p-4">
          <p className="mb-3 text-ui">暂无可用模型。接入供应商后即可开始对话。</p>
          <Button type="button" onClick={() => editor.go({ section: "providers", adding: "choose" })}>
            <Plus className="size-4" />
            添加模型供应商
          </Button>
        </div>
      )}
      {picker("default", "默认模型", "用于新会话，当前会话保持原选择。", "自动选择")}
      <Row
        label="默认思考档位"
        hint={
          selected && !selected.reasoning
            ? "此模型不支持推理，保留偏好供其他模型使用。"
            : "实际档位会按模型能力自动调整。"
        }
      >
        <div role="radiogroup" aria-label="默认思考档位" className="flex flex-wrap gap-1.5 sm:justify-end">
          {thinkingOptions.map((level) => {
            const active = level === model.thinking;
            return (
              <button
                key={level}
                type="button"
                role="radio"
                aria-checked={active}
                onClick={() => updateModel({ ...model, thinking: level })}
                className={cn(
                  "h-8 rounded-md border px-2.5 font-mono text-xs font-medium transition-colors",
                  active
                    ? "border-primary bg-primary text-primary-foreground shadow-xs"
                    : "border-border bg-secondary/70 text-foreground hover:bg-accent",
                )}
              >
                {level}
              </button>
            );
          })}
        </div>
      </Row>
      {picker("fallback", "备用模型", "主模型重试耗尽后尝试切换。", "不使用")}
      {picker("subagent", "子智能体模型", "用于未单独指定模型的内置角色。", "跟随主模型")}
      <div className="mt-4 pb-4">
        <div className="rounded-lg border border-border/80 bg-secondary/30 px-1.5">
          <ListLink
            icon={
              <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-primary/12 text-primary-text">
                <Waypoints className="size-4" />
              </span>
            }
            title="管理模型供应商"
            detail="接入官方服务或自定义网关"
            action={() => editor.go({ section: "providers" })}
          />
        </div>
      </div>
      <Actions
        editor={editor}
        dirty={!!Object.keys(patch).length}
        save={() =>
          editor.save(
            () => write("settings", data.revision, { changes: { model: patch } }, "PATCH"),
            "已保存。默认模型与思考档位用于新会话。",
          )
        }
      />
    </>
  );
}
