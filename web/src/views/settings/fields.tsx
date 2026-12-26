import { Check, ChevronDown, ChevronRight, Copy, Eye, EyeOff } from "lucide-react";
import { type ReactNode, type Ref, useEffect, useId, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { requestJson } from "@/lib/api-client";
import { cn } from "@/lib/utils";
import type { SaveResult } from "../../../../src/webapi/console/settings-types";
import type { ConfirmOptions } from "./ConfirmDialog";

export type Section = "status" | "model" | "providers" | "web" | "mcp" | "ding" | "general";
export interface Location {
  section: Section;
  id?: string;
  adding?: "choose" | "official" | "custom" | "server";
  credentials?: boolean;
}
export type SaveOptions = { reload?: boolean; target?: Location; copyCommand?: string };
export type Editor = {
  go: (target: Location) => void;
  dirty: (value: boolean) => void;
  cancel: () => void;
  saving: boolean;
  errorField?: string | null;
  clearError: () => void;
  setValidationError: (message: string, field?: string) => void;
  confirm: (options: ConfirmOptions) => Promise<boolean>;
  save: (operation: () => Promise<SaveResult>, message: string, options?: SaveOptions) => void;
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
export function Row({
  label,
  htmlFor,
  hint,
  layout = "stack",
  bordered = true,
  className,
  children,
}: {
  label: string;
  htmlFor?: string;
  hint?: ReactNode;
  layout?: "stack" | "inline";
  bordered?: boolean;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <div
      className={cn(
        layout === "inline"
          ? "flex items-center justify-between gap-4"
          : "flex flex-col items-stretch gap-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-x-5",
        bordered ? "border-b py-4 last:border-none" : "py-2.5",
        className,
      )}
    >
      <div className={cn("min-w-0 flex-1", layout === "stack" && "sm:min-w-36")}>
        {htmlFor ? (
          <label htmlFor={htmlFor} className="block cursor-pointer text-sm font-medium">
            {label}
          </label>
        ) : (
          <div className="text-sm font-medium">{label}</div>
        )}
        {hint && <p className="mt-1 break-words text-ui text-muted-foreground">{hint}</p>}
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
  hint,
  error,
  revealable,
  inputRef,
  className,
}: {
  label: string;
  value: string;
  set: (v: string) => void;
  placeholder?: string;
  disabled?: boolean;
  type?: string;
  hint?: string;
  error?: boolean | string;
  revealable?: boolean;
  inputRef?: Ref<HTMLInputElement>;
  className?: string;
}) {
  const inputId = useId();
  const [shown, setShown] = useState(false);
  const canReveal = !!revealable && type === "password" && value.length > 0 && !disabled;
  return (
    <div className={cn("my-3 space-y-1.5", className)}>
      <label htmlFor={inputId} className="block text-ui font-medium">
        {label}
      </label>
      <div className="relative">
        <Input
          ref={inputRef}
          id={inputId}
          type={canReveal && shown ? "text" : type}
          autoComplete={type === "password" ? "new-password" : "off"}
          disabled={disabled}
          value={value}
          placeholder={placeholder}
          aria-invalid={!!error || undefined}
          className={cn(
            canReveal && "pr-9",
            error && "border-destructive focus-visible:border-destructive focus-visible:ring-destructive/30",
          )}
          onChange={(e) => set(e.target.value)}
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
      {hint && <p className="text-xs font-normal text-muted-foreground">{hint}</p>}
      {typeof error === "string" && error && <p className="text-xs font-normal text-destructive">{error}</p>}
    </div>
  );
}
export function Choice({
  id,
  label,
  value,
  set,
  options,
  disabled,
  className,
}: {
  id?: string;
  label: string;
  value: string;
  set: (v: string) => void;
  options: Record<string, string>;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          id={id}
          type="button"
          variant="outline"
          role="combobox"
          aria-label={label}
          disabled={disabled}
          className={cn("h-9 w-full min-w-28 justify-between gap-2 font-normal sm:w-auto", className)}
        >
          <span className="truncate">{options[value] ?? value}</span>
          <ChevronDown className="size-4 shrink-0 text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[160px]">
        {Object.entries(options).map(([key, title]) => (
          <DropdownMenuItem
            key={key}
            onSelect={() => set(key)}
            className={cn(
              "justify-between gap-3",
              key === value && "bg-primary/10 font-medium text-primary-text focus:bg-primary/14",
            )}
          >
            <span className="truncate">{title}</span>
            <Check className={cn("size-3.5 shrink-0 text-primary-text", key === value ? "opacity-100" : "opacity-0")} />
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
export interface SegmentOption {
  value: string;
  label: string;
  icon?: ReactNode;
}
export function Segmented({
  label,
  value,
  set,
  options,
  disabled,
  className,
}: {
  label: string;
  value: string;
  set: (v: string) => void;
  options: SegmentOption[];
  disabled?: boolean;
  className?: string;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className={cn(
        "inline-flex w-full items-center rounded-lg border border-border/80 bg-secondary/90 p-0.5 sm:w-auto dark:bg-secondary/75",
        disabled && "opacity-50",
        className,
      )}
    >
      {options.map((opt) => {
        const selected = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={selected}
            disabled={disabled}
            onClick={() => set(opt.value)}
            className={cn(
              "inline-flex h-8 flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-[6px] px-2.5 text-ui transition-all sm:flex-initial sm:px-3",
              selected
                ? "bg-primary font-medium text-primary-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {opt.icon}
            <span>{opt.label}</span>
          </button>
        );
      })}
    </div>
  );
}
export function Toggle({
  label,
  hint,
  value,
  set,
  bordered = true,
  className,
}: {
  label: string;
  hint?: ReactNode;
  value: boolean;
  set: (value: boolean) => void;
  bordered?: boolean;
  className?: string;
}) {
  const id = useId();
  return (
    <Row label={label} htmlFor={id} hint={hint} layout="inline" bordered={bordered} className={className}>
      <Switch id={id} aria-label={label} checked={value} onCheckedChange={set} />
    </Row>
  );
}
export function Secret({
  label = "API Key",
  exists,
  value,
  set,
  canClear = true,
  hint,
  error,
  onConfirmClear,
}: {
  label?: string;
  exists: boolean;
  value?: string | null;
  set: (v: string | null | undefined) => void;
  canClear?: boolean;
  hint?: string;
  error?: boolean | string;
  onConfirmClear?: () => Promise<boolean>;
}) {
  return (
    <div className="my-3 flex items-start gap-2">
      <div className="min-w-0 flex-1">
        <Text
          className="my-0"
          type="password"
          revealable
          label={label}
          hint={hint}
          value={value ?? ""}
          set={(v) => set(v || undefined)}
          disabled={value === null}
          error={error}
          placeholder={value === null ? "保存后清除" : exists ? "已配置 · 输入新值以更换" : "输入密钥或 $环境变量名"}
        />
      </div>
      {exists && canClear && (
        <Button
          type="button"
          className="mt-[25px] h-9 shrink-0"
          size="sm"
          variant="outline"
          onClick={async () => {
            if (value === null) set(undefined);
            else if (!onConfirmClear || (await onConfirmClear())) set(null);
          }}
        >
          {value === null ? "撤销" : "清除"}
        </Button>
      )}
    </div>
  );
}
export function Disclosure({
  title,
  badge,
  defaultOpen = false,
  bordered = true,
  compact = false,
  children,
}: {
  title: string;
  badge?: string;
  defaultOpen?: boolean;
  bordered?: boolean;
  compact?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className={cn(bordered && "border-b", compact ? "py-1.5" : "py-3")}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className={cn(
          "flex w-full items-center gap-2 rounded-md py-1 text-left transition-colors hover:text-foreground",
          compact ? "text-ui text-muted-foreground" : "text-sm font-medium text-foreground",
        )}
      >
        <ChevronRight
          className={cn("size-4 shrink-0 text-muted-foreground transition-transform duration-150", open && "rotate-90")}
        />
        <span className="flex-1 truncate">{title}</span>
        {badge && <Badge variant="info">{badge}</Badge>}
      </button>
      {open && <div className={cn(compact ? "pt-1" : "pt-2 pb-1")}>{children}</div>}
    </div>
  );
}
export function CommandBox({ command, className }: { command: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard may be unavailable in restricted contexts; the command remains selectable.
    }
  }
  return (
    <div
      className={cn(
        "flex items-center justify-between gap-2 rounded-md border border-border bg-muted/70 px-3 py-2",
        className,
      )}
    >
      <code className="min-w-0 select-all break-all font-mono text-xs text-foreground">{command}</code>
      <Button
        type="button"
        size="icon"
        variant="ghost"
        aria-label={copied ? "已复制命令" : "复制命令"}
        title={copied ? "已复制" : "复制命令"}
        onClick={() => void copy()}
        className="size-7 shrink-0 text-muted-foreground hover:text-foreground"
      >
        {copied ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
      </Button>
    </div>
  );
}
export function ListLink({
  title,
  detail,
  action,
  icon,
  trailing,
}: {
  title: string;
  detail?: ReactNode;
  action: () => void;
  icon?: ReactNode;
  trailing?: ReactNode;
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
        {detail && <div className="mt-0.5 break-words text-ui text-muted-foreground">{detail}</div>}
      </div>
      {trailing && <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">{trailing}</div>}
      <ChevronRight className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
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
    <div className="sticky bottom-0 z-10 mt-auto -mx-5 flex justify-end gap-2 border-t bg-popover/95 px-5 py-3 backdrop-blur-xs sm:-mx-8 sm:px-8">
      <Button type="button" variant="ghost" disabled={editor.saving} onClick={editor.cancel}>
        取消
      </Button>
      <Button type="button" disabled={editor.saving} onClick={save}>
        保存
      </Button>
    </div>
  ) : null;
}
