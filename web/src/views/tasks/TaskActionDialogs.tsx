import { Play } from "lucide-react";
import { toast } from "sonner";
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

export function TaskResumeDialog({
  open,
  onOpenChange,
  addSteps,
  setAddSteps,
  addUsd,
  setAddUsd,
  busyAction,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  addSteps: string;
  setAddSteps: (v: string) => void;
  addUsd: string;
  setAddUsd: (v: string) => void;
  busyAction: boolean;
  onConfirm: (grants: { addSteps?: number; addUsd?: number }) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>恢复任务并可选追加预算</DialogTitle>
          <DialogDescription>留空则保持当前预算上限直接恢复；填正数将在当前上限基础上追加。</DialogDescription>
        </DialogHeader>
        <div className="space-y-3 py-1">
          <div className="flex flex-wrap gap-1.5">
            <Button size="sm" variant="secondary" onClick={() => setAddSteps("10")}>
              +10 步
            </Button>
            <Button size="sm" variant="secondary" onClick={() => setAddSteps("25")}>
              +25 步
            </Button>
            <Button size="sm" variant="secondary" onClick={() => setAddUsd("2")}>
              +$2
            </Button>
            <Button size="sm" variant="secondary" onClick={() => setAddUsd("5")}>
              +$5
            </Button>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <label className="space-y-1 text-xs">
              <span className="text-muted-foreground">追加步数（addSteps）</span>
              <Input
                type="number"
                min={1}
                max={500}
                value={addSteps}
                onChange={(e) => setAddSteps(e.target.value)}
                placeholder="可选，如 10"
              />
            </label>
            <label className="space-y-1 text-xs">
              <span className="text-muted-foreground">追加美元（addUsd）</span>
              <Input
                type="number"
                min={0.1}
                max={500}
                step="0.5"
                value={addUsd}
                onChange={(e) => setAddUsd(e.target.value)}
                placeholder="可选，如 2"
              />
            </label>
          </div>
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button
            disabled={busyAction}
            onClick={() => {
              const grants: { addSteps?: number; addUsd?: number } = {};
              if (addSteps.trim()) {
                const s = Number(addSteps);
                if (!Number.isInteger(s) || s <= 0) {
                  toast.error("追加步数必须为正整数");
                  return;
                }
                grants.addSteps = s;
              }
              if (addUsd.trim()) {
                const u = Number(addUsd);
                if (!Number.isFinite(u) || u <= 0) {
                  toast.error("追加金额必须为正数");
                  return;
                }
                grants.addUsd = u;
              }
              onConfirm(grants);
            }}
          >
            <Play className="h-3.5 w-3.5" /> 确认恢复
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function TaskCancelDialog({
  open,
  onOpenChange,
  title,
  note,
  setNote,
  busyAction,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  note: string;
  setNote: (v: string) => void;
  busyAction: boolean;
  onConfirm: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>确认取消任务「{title}」？</DialogTitle>
          <DialogDescription>
            取消将停止当前步骤并中止绑定的飞行委派与作业，任务会移入归档；未合并的托管 Git Worktree
            将保留在磁盘供人工处置。
          </DialogDescription>
        </DialogHeader>
        <Input
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="可选：填写取消备注…"
          className="text-xs"
        />
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            返回
          </Button>
          <Button variant="destructive" disabled={busyAction} onClick={onConfirm}>
            确认取消并归档
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
