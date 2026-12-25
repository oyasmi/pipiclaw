import {
  ArrowUp,
  ChevronDown,
  CornerDownRight,
  FileText,
  Paperclip,
  Square,
  X,
  Zap,
} from "lucide-react";
import { type ClipboardEvent, type DragEvent, type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { CommandSpec, CommandsCatalog } from "@/lib/types";
import { cn, formatBytes } from "@/lib/utils";

const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const DRAFT_PREFIX = "pipiclaw.draft.";

export interface PendingAttachment {
  id: string;
  file: File;
  kind: "image" | "file";
  dataUrl: string;
}

interface ComposerProps {
  conversationId: string | null;
  busy: boolean;
  commands: CommandsCatalog | null;
  prefill?: { id: number; text: string } | null;
  onSend: (payload: {
    text: string;
    attachments: PendingAttachment[];
    mode: "normal" | "steer" | "followup";
  }) => Promise<void>;
  onStop: () => void;
}

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(new Error(`读取文件 ${file.name} 失败`));
    reader.readAsDataURL(file);
  });
}

export function Composer({ conversationId, busy, commands, prefill, onSend, onStop }: ComposerProps) {
  const [text, setText] = useState("");
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [busyMode, setBusyMode] = useState<"steer" | "followup">("steer");
  const [dragging, setDragging] = useState(false);
  const [sending, setSending] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Restore per-conversation draft
  useEffect(() => {
    if (!conversationId) {
      setText("");
      return;
    }
    try {
      setText(localStorage.getItem(`${DRAFT_PREFIX}${conversationId}`) ?? "");
    } catch {
      setText("");
    }
    setAttachments([]);
  }, [conversationId]);

  // Apply external composer prefill (e.g. "带入对话继续跟进" from Runs/Jobs view)
  useEffect(() => {
    if (!prefill) return;
    setText(prefill.text);
    textareaRef.current?.focus();
  }, [prefill]);

  // Persist draft
  useEffect(() => {
    if (!conversationId) return;
    try {
      if (text) localStorage.setItem(`${DRAFT_PREFIX}${conversationId}`, text);
      else localStorage.removeItem(`${DRAFT_PREFIX}${conversationId}`);
    } catch {
      // Ignore storage error.
    }
  }, [conversationId, text]);

  // Auto-resize textarea
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(200, Math.max(44, el.scrollHeight))}px`;
  }, [text]);

  const allCommands = useMemo<CommandSpec[]>(() => {
    if (!commands) return [];
    return [...commands.builtIn, ...commands.session];
  }, [commands]);

  const slashQuery = useMemo(() => {
    if (!text.startsWith("/") || text.includes("\n")) return null;
    const spaceIdx = text.indexOf(" ");
    if (spaceIdx !== -1) return null;
    return text.slice(1).toLowerCase();
  }, [text]);

  const slashMatches = useMemo(() => {
    if (slashQuery === null) return [];
    const score = (cmd: CommandSpec): number => {
      const name = cmd.name.toLowerCase();
      if (name === slashQuery) return 0;
      if (name.startsWith(slashQuery)) return 1;
      if (name.includes(slashQuery)) return 2;
      if (cmd.description.toLowerCase().includes(slashQuery)) return 3;
      return 99;
    };
    return allCommands
      .map((cmd) => ({ cmd, s: score(cmd) }))
      .filter((entry) => entry.s < 99)
      .sort((a, b) => a.s - b.s)
      .slice(0, 8)
      .map((entry) => entry.cmd);
  }, [allCommands, slashQuery]);

  useEffect(() => {
    setSlashIndex(0);
  }, [slashQuery]);

  const addFiles = async (fileList: FileList | File[]) => {
    const incoming = Array.from(fileList);
    if (incoming.length === 0) return;
    const remaining = MAX_ATTACHMENTS - attachments.length;
    if (remaining <= 0) {
      toast.error(`单次最多附加 ${MAX_ATTACHMENTS} 个文件或图片`);
      return;
    }
    const nextItems: PendingAttachment[] = [];
    for (const file of incoming.slice(0, remaining)) {
      if (file.size > MAX_ATTACHMENT_BYTES) {
        toast.error(`${file.name} 超过 20 MB 限制，已跳过`);
        continue;
      }
      try {
        const dataUrl = await fileToDataUrl(file);
        nextItems.push({
          id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          file,
          kind: file.type.startsWith("image/") ? "image" : "file",
          dataUrl,
        });
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "读取附件失败");
      }
    }
    if (nextItems.length > 0) setAttachments((prev) => [...prev, ...nextItems]);
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(e.clipboardData.files ?? []);
    if (files.length > 0) {
      e.preventDefault();
      void addFiles(files);
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    if (e.dataTransfer.files?.length) {
      void addFiles(e.dataTransfer.files);
    }
  };

  const applySlashSelection = (cmd: CommandSpec) => {
    const needsArg = Boolean(cmd.argumentHint || cmd.subcommands?.length);
    setText(`/${cmd.name}${needsArg ? " " : ""}`);
    textareaRef.current?.focus();
  };

  const submit = async () => {
    const trimmed = text.trim();
    if ((!trimmed && attachments.length === 0) || sending) return;
    setSending(true);
    const snapshotText = trimmed;
    const snapshotAttachments = [...attachments];
    setText("");
    setAttachments([]);
    try {
      await onSend({
        text: snapshotText,
        attachments: snapshotAttachments,
        mode: busy ? busyMode : "normal",
      });
    } catch {
      // Restore draft if submission failed before leaving browser.
      setText(snapshotText);
      setAttachments(snapshotAttachments);
    } finally {
      setSending(false);
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (slashMatches.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSlashIndex((i) => (i + 1) % slashMatches.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSlashIndex((i) => (i - 1 + slashMatches.length) % slashMatches.length);
        return;
      }
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
        const picked = slashMatches[slashIndex];
        if (picked && text.trim() !== `/${picked.name}`) {
          e.preventDefault();
          applySlashSelection(picked);
          return;
        }
      }
      if (e.key === "Escape") {
        setText("");
        return;
      }
    }

    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submit();
    }
  };

  const canSend = (text.trim().length > 0 || attachments.length > 0) && !sending;

  return (
    <div
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={handleDrop}
      className="shrink-0 px-4 pb-4 pt-2"
    >
      <div className="relative mx-auto max-w-[820px]">
        {/* Slash Command Autocomplete Popover */}
        {slashMatches.length > 0 && (
          <div
            role="listbox"
            aria-label="斜杠命令补全"
            className="absolute bottom-full left-0 right-0 z-30 mb-2 overflow-hidden rounded-xl border border-border bg-popover p-1 shadow-xl"
          >
            <div className="px-2.5 py-1 text-[10.5px] font-medium text-muted-foreground">
              斜杠命令（↑/↓ 选择，Tab / Enter 补全）
            </div>
            {slashMatches.map((cmd, idx) => (
              <button
                key={cmd.name}
                type="button"
                role="option"
                aria-selected={idx === slashIndex}
                onMouseEnter={() => setSlashIndex(idx)}
                onClick={() => applySlashSelection(cmd)}
                className={cn(
                  "flex w-full items-center justify-between gap-3 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors cursor-pointer",
                  idx === slashIndex ? "bg-accent text-foreground" : "text-popover-foreground hover:bg-accent/50",
                )}
              >
                <div className="min-w-0">
                  <span className="font-mono font-medium text-foreground">/{cmd.name}</span>
                  {cmd.argumentHint && (
                    <span className="ml-1.5 font-mono text-[11px] text-muted-foreground">{cmd.argumentHint}</span>
                  )}
                  <p className="truncate text-[11px] text-muted-foreground">{cmd.description}</p>
                </div>
                {busy && !cmd.availableWhileBusy && (
                  <Badge variant="outline" className="shrink-0 text-[10px]">
                    空闲可用
                  </Badge>
                )}
              </button>
            ))}
          </div>
        )}

        {/* Composer Card */}
        <div
          className={cn(
            "rounded-2xl border bg-card transition-colors shadow-xs",
            dragging ? "border-ring ring-2 ring-ring/25" : "border-input focus-within:border-ring/60",
          )}
        >
          {/* Attachment preview strip */}
          {attachments.length > 0 && (
            <div className="flex flex-wrap gap-2 border-b border-border px-3 pt-2.5 pb-2">
              {attachments.map((item) => (
                <div
                  key={item.id}
                  className="group relative flex items-center gap-2 rounded-lg border border-border bg-secondary/70 p-1.5 pr-6 text-xs"
                >
                  {item.kind === "image" ? (
                    <img src={item.dataUrl} alt={item.file.name} className="h-9 w-9 rounded object-cover" />
                  ) : (
                    <div className="flex h-9 w-9 items-center justify-center rounded bg-card text-muted-foreground">
                      <FileText className="h-4 w-4" />
                    </div>
                  )}
                  <div className="max-w-[140px] min-w-0">
                    <div className="truncate text-[11.5px] font-medium">{item.file.name}</div>
                    <div className="text-[10px] text-muted-foreground">{formatBytes(item.file.size)}</div>
                  </div>
                  <button
                    type="button"
                    aria-label={`移除 ${item.file.name}`}
                    onClick={() => setAttachments((prev) => prev.filter((a) => a.id !== item.id))}
                    className="absolute right-1 top-1 rounded p-0.5 text-muted-foreground hover:bg-card hover:text-foreground cursor-pointer"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              ))}
            </div>
          )}

          <textarea
            ref={textareaRef}
            rows={1}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            placeholder={
              busy
                ? busyMode === "steer"
                  ? "回合进行中：输入即可中途插话引导（Steer），Enter 发送…"
                  : "回合进行中：输入将排入下一轮执行（Follow-up），Enter 发送…"
                : "输入消息、拖拽图片/文件，或输入 / 调出斜杠命令…"
            }
            className="block w-full resize-none bg-transparent px-3.5 pt-3 pb-2 text-[14px] leading-relaxed text-foreground placeholder:text-muted-foreground focus:outline-none"
          />

          <div className="flex items-center justify-between gap-2 px-2.5 pb-2.5 pt-1">
            <div className="flex items-center gap-1">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="hidden"
                onChange={(e) => {
                  if (e.target.files) void addFiles(e.target.files);
                  e.target.value = "";
                }}
              />
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => fileInputRef.current?.click()}
                title="添加图片或文件（最多 10 个，单个 ≤ 20 MB）"
                className="text-muted-foreground"
              >
                <Paperclip className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">附件</span>
              </Button>
              <span className="hidden md:inline text-[11px] text-muted-foreground">
                Enter 发送 · Shift+Enter 换行
              </span>
            </div>

            <div className="flex items-center gap-1.5">
              {busy ? (
                <>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button type="button" variant="destructive" size="sm" onClick={onStop}>
                        <Square className="h-3 w-3 fill-current" /> 停止
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>仅停止当前聊天回合，不终止后台任务或外部委派</TooltipContent>
                  </Tooltip>

                  <div className="inline-flex items-center overflow-hidden rounded-md border border-primary bg-primary text-primary-foreground">
                    <button
                      type="button"
                      disabled={!canSend}
                      onClick={() => void submit()}
                      className="inline-flex h-7 items-center gap-1.5 px-2.5 text-xs font-medium hover:opacity-90 disabled:opacity-45 cursor-pointer"
                    >
                      {busyMode === "steer" ? <Zap className="h-3 w-3" /> : <CornerDownRight className="h-3 w-3" />}
                      {busyMode === "steer" ? "插话引导" : "排入下一轮"}
                    </button>
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <button
                          type="button"
                          aria-label="切换忙时发送模式"
                          className="flex h-7 items-center border-l border-primary-foreground/20 px-1.5 hover:opacity-90 cursor-pointer"
                        >
                          <ChevronDown className="h-3 w-3" />
                        </button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem onSelect={() => setBusyMode("steer")}>
                          <Zap className="h-3.5 w-3.5" /> 插话引导（Steer：当前工具结束后生效）
                        </DropdownMenuItem>
                        <DropdownMenuItem onSelect={() => setBusyMode("followup")}>
                          <CornerDownRight className="h-3.5 w-3.5" /> 排入下一轮（Follow-up：本轮结束后执行）
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                </>
              ) : (
                <Button type="button" size="sm" disabled={!canSend} onClick={() => void submit()}>
                  <ArrowUp className="h-3.5 w-3.5" /> 发送
                </Button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
