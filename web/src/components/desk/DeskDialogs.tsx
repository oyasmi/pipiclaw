import { type FormEvent, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { formatApiErrorZh } from "@/lib/labels";
import type { DeskSummary } from "@/lib/types";

interface CreateDeskDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreate: (name: string, cwd?: string) => Promise<void>;
}

export function CreateDeskDialog({ open, onOpenChange, onCreate }: CreateDeskDialogProps) {
  const [name, setName] = useState("");
  const [cwd, setCwd] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setName("");
      setCwd("");
      setError(null);
    }
  }, [open]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError("请输入工位名称（如 project-a、research）。");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onCreate(trimmedName, cwd.trim() || undefined);
      onOpenChange(false);
    } catch (err) {
      setError(formatApiErrorZh(err, "创建工位失败"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>新建工位（Desk）</DialogTitle>
          <DialogDescription>
            工位独立保存长期记忆、后台任务与定时事件，可绑定到指定代码仓库目录。工位创建后仅可归档，不可删除。
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="space-y-3">
          <div className="space-y-1">
            <label htmlFor="desk-name" className="text-xs font-medium text-muted-foreground">
              工位名称
            </label>
            <Input
              id="desk-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如 research 或 backend"
              autoFocus
            />
            <p className="text-xs text-muted-foreground">1–32 位小写字母、数字或连字符 -</p>
          </div>
          <div className="space-y-1">
            <label htmlFor="desk-cwd" className="text-xs font-medium text-muted-foreground">
              工作目录绝对路径（可选）
            </label>
            <Input
              id="desk-cwd"
              value={cwd}
              onChange={(e) => setCwd(e.target.value)}
              placeholder="留空则默认使用工位目录"
              className="font-mono text-xs"
            />
          </div>
          {error && <p className="text-xs text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              取消
            </Button>
            <Button type="submit" disabled={busy || !name.trim()}>
              {busy ? "创建中…" : "创建工位"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

interface DeskCwdDialogProps {
  desk: DeskSummary | null;
  onOpenChange: (open: boolean) => void;
  onSave: (deskName: string, cwd: string | null) => Promise<void>;
}

export function DeskCwdDialog({ desk, onOpenChange, onSave }: DeskCwdDialogProps) {
  const [cwd, setCwd] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (desk) {
      setCwd(desk.customCwd ?? "");
      setError(null);
    }
  }, [desk]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!desk) return;
    setBusy(true);
    setError(null);
    try {
      await onSave(desk.name, cwd.trim() || null);
      onOpenChange(false);
    } catch (err) {
      setError(formatApiErrorZh(err, "修改工作目录失败"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={Boolean(desk)} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>配置工位工作目录 · {desk?.name}</DialogTitle>
          <DialogDescription>修改工作目录不会移动该工位的记忆、任务与会话状态；留空可恢复默认目录。</DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="space-y-3">
          <div className="space-y-1">
            <label htmlFor="edit-desk-cwd" className="text-xs font-medium text-muted-foreground">
              绝对目录路径
            </label>
            <Input
              id="edit-desk-cwd"
              value={cwd}
              onChange={(e) => setCwd(e.target.value)}
              placeholder={desk?.deskDir ?? "/path/to/repo"}
              className="font-mono text-xs"
              autoFocus
            />
            {desk && <p className="truncate font-mono text-xs text-muted-foreground">默认：{desk.deskDir}</p>}
          </div>
          {error && <p className="text-xs text-destructive">{error}</p>}
          <DialogFooter className="flex-wrap sm:justify-between">
            <Button
              type="button"
              variant="outline"
              disabled={busy || !desk?.customCwd}
              className="sm:mr-auto"
              onClick={async () => {
                if (!desk) return;
                setBusy(true);
                setError(null);
                try {
                  await onSave(desk.name, null);
                  onOpenChange(false);
                } catch (err) {
                  setError(formatApiErrorZh(err, "重置失败"));
                } finally {
                  setBusy(false);
                }
              }}
            >
              恢复默认
            </Button>
            <div className="flex items-center justify-end gap-2">
              <Button type="button" variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>
                取消
              </Button>
              <Button type="submit" disabled={busy}>
                {busy ? "保存中…" : "保存目录"}
              </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
