import { Check, Eye, EyeOff, Plus, X } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

export function Lines({
  title,
  values,
  set,
  allowAll = false,
  error,
}: {
  title: string;
  values: string[];
  set: (values: string[]) => void;
  allowAll?: boolean;
  error?: boolean;
}) {
  const all = values.includes("*");
  return (
    <div className={cn("my-4 space-y-2", error && "rounded-lg border border-destructive/40 bg-destructive/5 p-3")}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-ui font-medium">{title}</span>
        <div className="flex items-center gap-3">
          {allowAll && (
            <button
              type="button"
              role="checkbox"
              aria-checked={all}
              onClick={() => set(all ? [] : ["*"])}
              className="inline-flex cursor-pointer select-none items-center gap-2 text-ui text-foreground"
            >
              <span
                className={cn(
                  "flex size-4 shrink-0 items-center justify-center rounded-[4px] border transition-colors",
                  all ? "border-primary bg-primary text-primary-foreground shadow-xs" : "border-input bg-card",
                )}
              >
                {all && <Check className="size-3 stroke-[2.5]" />}
              </span>
              {title.includes("群") ? "所有群聊" : "所有成员"}
            </button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={allowAll && all}
            onClick={() => set([...values, ""])}
          >
            <Plus className="size-4" />
            添加
          </Button>
        </div>
      </div>
      {!(all && allowAll) &&
        values.map((v, i) => (
          <div key={i} className="flex gap-1.5">
            <Input
              autoComplete="off"
              aria-label={title + (i + 1)}
              value={v}
              onChange={(e) => set(values.map((x, j) => (j === i ? e.target.value : x)))}
            />
            <Button
              type="button"
              aria-label={"移除" + title + (i + 1)}
              variant="ghost"
              size="icon"
              className="size-9 shrink-0"
              onClick={() => set(values.filter((_, j) => j !== i))}
            >
              <X className="size-4" />
            </Button>
          </div>
        ))}
    </div>
  );
}

let nextPairSeq = 0;
function nextPairUid(): string {
  nextPairSeq += 1;
  return `pair_${nextPairSeq}`;
}

export type Pair = { uid?: string; name: string; value: string; existing?: boolean };
export const pairs = (names: string[]): Pair[] =>
  names.map((name) => ({ uid: nextPairUid(), name, value: "", existing: true }));

export function pairPatch(names: string[], rows: Pair[]) {
  const result: Record<string, string | null> = Object.create(null);
  for (const name of names) if (!rows.some((r) => r.name === name)) result[name] = null;
  for (const row of rows) {
    if (!row.name.trim() || rows.filter((r) => r.name === row.name).length > 1) throw new Error("请填写不重复的名称。");
    if (!row.existing || row.value) result[row.name] = row.value;
  }
  return Object.keys(result).length ? result : undefined;
}

function PairRow({
  title,
  index,
  row,
  onChange,
  onRemove,
}: {
  title: string;
  index: number;
  row: Pair;
  onChange: (patch: Partial<Pair>) => void;
  onRemove: () => void;
}) {
  const [shown, setShown] = useState(false);
  const canReveal = row.value.length > 0;
  return (
    <div className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto] items-center gap-2">
      <Input
        placeholder="名称"
        aria-label={title + "名称" + (index + 1)}
        value={row.name}
        disabled={row.existing}
        onChange={(e) => onChange({ name: e.target.value })}
      />
      <div className="relative min-w-0">
        <Input
          placeholder={row.existing ? "已设置 · 留空保留" : "值或 $环境变量名"}
          aria-label={title + "值" + (index + 1)}
          type={canReveal && shown ? "text" : "password"}
          autoComplete="new-password"
          value={row.value}
          className={cn(canReveal && "pr-9")}
          onChange={(e) => onChange({ value: e.target.value })}
        />
        {canReveal && (
          <button
            type="button"
            tabIndex={-1}
            aria-label={shown ? "隐藏输入内容" : "显示输入内容"}
            onClick={() => setShown((prev) => !prev)}
            className="absolute right-1 top-1/2 flex size-7 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            {shown ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
          </button>
        )}
      </div>
      <Button
        type="button"
        aria-label={"移除" + title + (index + 1)}
        variant="ghost"
        size="icon"
        className="size-9 shrink-0"
        onClick={onRemove}
      >
        <X className="size-4" />
      </Button>
    </div>
  );
}

export function Pairs({
  title,
  rows,
  set,
  onConfirmRemove,
  hint,
}: {
  title: string;
  rows: Pair[];
  set: (v: Pair[]) => void;
  onConfirmRemove?: (name: string) => Promise<boolean>;
  hint?: ReactNode;
}) {
  return (
    <div className="my-4 space-y-2">
      <div className="flex items-center justify-between">
        <span className="text-ui font-medium">{title}</span>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={() => set([...rows, { uid: nextPairUid(), name: "", value: "" }])}
        >
          <Plus className="size-4" />
          添加
        </Button>
      </div>
      {rows.map((row, i) => (
        <PairRow
          key={row.uid ?? i}
          title={title}
          index={i}
          row={row}
          onChange={(patch) => set(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)))}
          onRemove={async () => {
            if (!row.existing || !onConfirmRemove || (await onConfirmRemove(row.name)))
              set(rows.filter((_, j) => j !== i));
          }}
        />
      ))}
      {hint}
    </div>
  );
}
