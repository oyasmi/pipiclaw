import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export interface ConfirmOptions {
  title: string;
  description: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  destructive?: boolean;
  codeBlock?: string;
}

export function ConfirmDialog({
  options,
  onResolve,
}: {
  options: ConfirmOptions | null;
  onResolve: (confirmed: boolean) => void;
}) {
  if (!options) return null;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onResolve(false);
      }}
    >
      <DialogContent className="max-w-md rounded-xl p-5" hideClose>
        <DialogHeader className="mb-2 gap-2">
          <DialogTitle className="text-base font-semibold leading-snug">{options.title}</DialogTitle>
          <DialogDescription className="text-ui leading-relaxed text-muted-foreground">
            {options.description}
          </DialogDescription>
        </DialogHeader>
        {options.codeBlock && (
          <pre className="mt-2 max-h-40 overflow-auto rounded-md border bg-muted p-3 font-mono text-xs whitespace-pre-wrap break-all text-foreground">
            {options.codeBlock}
          </pre>
        )}
        <DialogFooter className="mt-5 gap-2">
          <Button type="button" variant="outline" onClick={() => onResolve(false)}>
            {options.cancelLabel ?? "取消"}
          </Button>
          <Button
            type="button"
            variant={options.destructive ? "destructive" : "default"}
            onClick={() => onResolve(true)}
          >
            {options.confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
