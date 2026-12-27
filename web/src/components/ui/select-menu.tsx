import { Check, ChevronDown } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

export interface SelectMenuOption<T extends string = string> {
  value: T;
  label: string;
}

interface SelectMenuProps<T extends string> {
  value: T;
  options: readonly SelectMenuOption<T>[];
  onValueChange: (value: T) => void;
  ariaLabel: string;
  align?: "start" | "center" | "end";
  className?: string;
}

/**
 * Lightweight custom select built on the shared Radix DropdownMenu so dark/light
 * themes stay visually consistent instead of falling back to native `<select>` popups.
 */
export function SelectMenu<T extends string>({
  value,
  options,
  onValueChange,
  ariaLabel,
  align = "start",
  className,
}: SelectMenuProps<T>) {
  const current = options.find((opt) => opt.value === value) ?? options[0];
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={ariaLabel}
          className={cn(
            "inline-flex h-8 max-w-full cursor-pointer items-center justify-between gap-1.5 rounded-md border border-input bg-card px-2.5 text-xs text-foreground transition-colors hover:bg-accent/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            className,
          )}
        >
          <span className="truncate">{current?.label ?? value}</span>
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align={align} className="min-w-[8rem]">
        {options.map((opt) => (
          <DropdownMenuItem
            key={opt.value}
            onSelect={() => {
              if (opt.value !== value) onValueChange(opt.value);
            }}
            className="justify-between gap-3"
          >
            <span className="truncate">{opt.label}</span>
            {opt.value === value && <Check className="h-3.5 w-3.5 shrink-0" />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
