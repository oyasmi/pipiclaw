import { ChevronRight, Plus, X } from "lucide-react";
import { useEffect, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { requestJson } from "@/lib/api-client";
import type { SaveResult } from "../../../../src/webapi/console/settings-types";

export type Section = "model" | "providers" | "web" | "mcp" | "ding" | "general";
export interface Location {
  section: Section;
  id?: string;
  adding?: "choose" | "official" | "custom" | "server";
}
export type Editor = {
  go: (target: Location) => void;
  dirty: (value: boolean) => void;
  cancel: () => void;
  save: (operation: () => Promise<SaveResult>, message: string, reload?: boolean, target?: Location) => void;
};
export function write(path: string, revision: string, body: object, method = "PUT") {
  return requestJson<SaveResult>("/v1/console/" + path, {
    method,
    headers: method === "DELETE" ? { "if-match": revision } : {},
    body: method === "DELETE" ? undefined : JSON.stringify({ ...body, revision }),
  });
}
export function changed<T extends object>(old: T, next: T) {
  return Object.fromEntries(
    Object.entries(next).filter(([key, value]) => JSON.stringify(old[key as keyof T]) !== JSON.stringify(value)),
  );
}
export function Row({ label, hint, children }: { label: string; hint?: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-5 gap-y-2 border-b py-4 last:border-none">
      <div className="min-w-36 flex-1">
        <div className="text-sm font-medium">{label}</div>
        {hint && <p className="mt-1 text-ui text-muted-foreground break-words">{hint}</p>}
      </div>
      {children}
    </div>
  );
}
export function Group({ children }: { children: ReactNode }) {
  return <h3 className="mt-6 mb-1 text-ui font-medium text-muted-foreground first:mt-0">{children}</h3>;
}
export function Text({
  label,
  value,
  set,
  placeholder,
  disabled,
  type = "text",
}: {
  label: string;
  value: string;
  set: (v: string) => void;
  placeholder?: string;
  disabled?: boolean;
  type?: string;
}) {
  return (
    <label className="my-3 block space-y-1.5 text-ui font-medium">
      {label}
      <Input
        type={type}
        autoComplete={type === "password" ? "new-password" : "off"}
        disabled={disabled}
        value={value}
        placeholder={placeholder}
        onChange={(e) => set(e.target.value)}
      />
    </label>
  );
}
export function Choice({
  label,
  value,
  set,
  options,
}: {
  label: string;
  value: string;
  set: (v: string) => void;
  options: Record<string, string>;
}) {
  return (
    <select
      aria-label={label}
      className="h-9 min-w-32 max-w-full rounded-md border border-input bg-card px-2.5 text-ui text-foreground"
      value={value}
      onChange={(e) => set(e.target.value)}
    >
      {Object.entries(options).map(([key, title]) => (
        <option key={key} value={key}>
          {title}
        </option>
      ))}
    </select>
  );
}
export function Toggle({
  label,
  hint,
  value,
  set,
}: {
  label: string;
  hint?: ReactNode;
  value: boolean;
  set: (value: boolean) => void;
}) {
  return (
    <Row label={label} hint={hint}>
      <Switch aria-label={label} checked={value} onCheckedChange={set} />
    </Row>
  );
}
export function Secret({
  label = "API Key",
  exists,
  value,
  set,
  canClear = true,
}: {
  label?: string;
  exists: boolean;
  value?: string | null;
  set: (v: string | null | undefined) => void;
  canClear?: boolean;
}) {
  return (
    <div className="my-3 flex items-end gap-2">
      <div className="flex-1 min-w-0">
        <Text
          type="password"
          label={label}
          value={value ?? ""}
          set={(v) => set(v || undefined)}
          disabled={value === null}
          placeholder={value === null ? "保存后清除" : exists ? "已配置 · 输入新值以更换" : "输入密钥或 $环境变量名"}
        />
      </div>
      {exists && canClear && (
        <Button
          className="mb-3"
          size="sm"
          variant="outline"
          onClick={() => {
            if (value === null) set(undefined);
            else if (window.confirm("保存后将清除已存凭据，恢复时需要重新输入。")) set(null);
          }}
        >
          {value === null ? "撤销" : "清除"}
        </Button>
      )}
    </div>
  );
}
export function ListLink({
  title,
  detail,
  action,
  icon,
}: {
  title: string;
  detail?: ReactNode;
  action: () => void;
  icon?: ReactNode;
}) {
  return (
    <button
      type="button"
      className="group flex w-full cursor-pointer items-center gap-3 rounded-md px-2 py-3 text-left transition-colors hover:bg-accent"
      onClick={action}
    >
      {icon}
      <div className="min-w-0 flex-1">
        <div className="truncate font-medium">{title}</div>
        {detail && <div className="mt-1 break-words text-ui text-muted-foreground">{detail}</div>}
      </div>
      <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
    </button>
  );
}
export function Actions({ editor, dirty, save }: { editor: Editor; dirty: boolean; save: () => void }) {
  const mark = editor.dirty;
  useEffect(() => {
    mark(dirty);
    return () => mark(false);
  }, [dirty, mark]);
  return dirty ? (
    <div className="sticky bottom-0 z-10 -mx-1 mt-5 flex justify-end gap-2 border-t bg-popover py-3">
      <Button variant="ghost" onClick={editor.cancel}>
        取消
      </Button>
      <Button onClick={save}>保存</Button>
    </div>
  ) : null;
}
export function Lines({
  title,
  values,
  set,
  allowAll = false,
}: {
  title: string;
  values: string[];
  set: (values: string[]) => void;
  allowAll?: boolean;
}) {
  const all = values.includes("*");
  return (
    <div className="my-4 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <span className="text-ui font-medium">{title}</span>
        <div className="flex items-center gap-2">
          {allowAll && (
            <label className="inline-flex items-center gap-1 text-ui">
              <input type="checkbox" checked={all} onChange={(e) => set(e.target.checked ? ["*"] : [])} />
              {title.includes("群") ? "所有群聊" : "所有成员"}
            </label>
          )}
          <Button variant="ghost" size="sm" disabled={allowAll && all} onClick={() => set([...values, ""])}>
            <Plus className="size-4" />
            添加
          </Button>
        </div>
      </div>
      {!(all && allowAll) &&
        values.map((v, i) => (
          <div key={i} className="flex gap-1">
            <Input
              autoComplete="off"
              aria-label={title + (i + 1)}
              value={v}
              onChange={(e) => set(values.map((x, j) => (j === i ? e.target.value : x)))}
            />
            <Button
              aria-label={"移除" + title + (i + 1)}
              variant="ghost"
              size="icon"
              onClick={() => set(values.filter((_, j) => j !== i))}
            >
              <X className="size-4" />
            </Button>
          </div>
        ))}
    </div>
  );
}
export type Pair = { name: string; value: string; existing?: boolean };
export const pairs = (names: string[]) => names.map((name) => ({ name, value: "", existing: true }));
export function pairPatch(names: string[], rows: Pair[]) {
  const result: Record<string, string | null> = Object.create(null);
  for (const name of names) if (!rows.some((r) => r.name === name)) result[name] = null;
  for (const row of rows) {
    if (!row.name.trim() || rows.filter((r) => r.name === row.name).length > 1) throw new Error("请填写不重复的名称。");
    if (!row.existing || row.value) result[row.name] = row.value;
  }
  return Object.keys(result).length ? result : undefined;
}
export function Pairs({ title, rows, set }: { title: string; rows: Pair[]; set: (v: Pair[]) => void }) {
  return (
    <div className="space-y-2 my-4">
      <div className="flex justify-between items-center">
        <span className="text-ui font-medium">{title}</span>
        <Button size="sm" variant="ghost" onClick={() => set([...rows, { name: "", value: "" }])}>
          <Plus className="size-4" />
          添加
        </Button>
      </div>
      {rows.map((row, i) => {
        const update = (patch: Partial<Pair>) => set(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
        return (
          <div className="flex gap-2" key={i}>
            <Input
              placeholder="名称"
              aria-label={title + "名称" + (i + 1)}
              value={row.name}
              disabled={row.existing}
              onChange={(e) => update({ name: e.target.value })}
            />
            <Input
              placeholder={row.existing ? "已设置 · 留空保留" : "值或 $环境变量名"}
              aria-label={title + "值" + (i + 1)}
              type="password"
              autoComplete="new-password"
              value={row.value}
              onChange={(e) => update({ value: e.target.value })}
            />
            <Button
              aria-label={"移除" + title + (i + 1)}
              variant="ghost"
              size="icon"
              onClick={() => {
                if (!row.existing || confirm("保存后会移除此项，恢复时需要重新输入。"))
                  set(rows.filter((_, j) => j !== i));
              }}
            >
              <X className="size-4" />
            </Button>
          </div>
        );
      })}
    </div>
  );
}
