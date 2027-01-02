import { type FormEvent, useEffect, useState } from "react";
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
import { api } from "@/lib/api-client";
import { formatApiErrorZh } from "@/lib/labels";
import type { MemoryDetailResponse, MemoryType } from "@/lib/review-types";
import { cn } from "@/lib/utils";

const TYPE_OPTIONS: Array<{ value: MemoryType; label: string }> = [
  { value: "user", label: "用户偏好" },
  { value: "feedback", label: "行为反馈" },
  { value: "project", label: "项目事实" },
  { value: "reference", label: "参考指针" },
];

interface MemoryEditorDialogProps {
  open: boolean;
  desk: string;
  editing: MemoryDetailResponse | null;
  onOpenChange: (open: boolean) => void;
  onSaved: (name: string) => void;
}

export function MemoryEditorDialog({ open, desk, editing, onOpenChange, onSaved }: MemoryEditorDialogProps) {
  const [name, setName] = useState("");
  const [type, setType] = useState<MemoryType>("project");
  const [description, setDescription] = useState("");
  const [details, setDetails] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    if (editing) {
      setName(editing.name);
      setType(editing.type);
      setDescription(editing.description);
      setDetails(editing.body ?? "");
    } else {
      setName("");
      setType("project");
      setDescription("");
      setDetails("");
    }
    setError(null);
  }, [open, editing]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const targetName = (editing ? editing.name : name).trim();
    const trimmedDesc = description.trim();
    if (!targetName) {
      setError("请输入记忆名称（例如 build-command 或 code-style）。");
      return;
    }
    if (!trimmedDesc) {
      setError("请输入简明摘要描述。");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await api.saveMemoryEntry(desk, targetName, {
        type,
        description: trimmedDesc,
        details: details.trim() || undefined,
      });
      toast.success(editing ? `已更新记忆「${targetName}」` : `已新建记忆「${targetName}」`);
      onOpenChange(false);
      onSaved(targetName);
    } catch (err) {
      setError(formatApiErrorZh(err, "保存记忆失败"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{editing ? `编辑记忆 · ${editing.name}` : "新建长期记忆"}</DialogTitle>
          <DialogDescription>
            {editing
              ? "修改将立即写入工位记忆文件并更新索引。"
              : "记录一条稳定的偏好、规范或项目事实，供后续对话自动召回。"}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-3">
          {!editing && (
            <div className="space-y-1">
              <label htmlFor="memory-name" className="text-xs font-medium text-muted-foreground">
                名称（唯一标识）
              </label>
              <Input
                id="memory-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如 deploy-steps 或 user-code-style"
                className="font-mono text-xs"
                autoFocus
              />
            </div>
          )}

          <div className="space-y-1">
            <div className="text-xs font-medium text-muted-foreground">类型</div>
            <div className="flex flex-wrap gap-1.5">
              {TYPE_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setType(opt.value)}
                  className={cn(
                    "rounded-md px-2.5 py-1 text-xs cursor-pointer transition-colors",
                    type === opt.value
                      ? "bg-primary text-primary-foreground"
                      : "bg-secondary text-muted-foreground hover:text-foreground",
                  )}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-1">
            <label htmlFor="memory-desc" className="text-xs font-medium text-muted-foreground">
              摘要描述（写入索引，简明扼要）
            </label>
            <Input
              id="memory-desc"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="一句话说明这条事实或约定"
              autoFocus={Boolean(editing)}
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="memory-details" className="text-xs font-medium text-muted-foreground">
              补充正文（可选，支持 Markdown）
            </label>
            <textarea
              id="memory-details"
              rows={5}
              value={details}
              onChange={(e) => setDetails(e.target.value)}
              placeholder="详细背景、命令示例或适用条件…"
              className="w-full rounded-md border border-input bg-background px-3 py-2 text-xs leading-relaxed text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
            />
          </div>

          {error && <p className="text-xs text-destructive">{error}</p>}

          <DialogFooter>
            <Button type="button" variant="ghost" disabled={saving} onClick={() => onOpenChange(false)}>
              取消
            </Button>
            <Button type="submit" disabled={saving || (!editing && !name.trim()) || !description.trim()}>
              {saving ? "保存中…" : editing ? "保存修改" : "创建记忆"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
