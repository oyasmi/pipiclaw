import {
  ArrowUp,
  Check,
  ChevronDown,
  CornerDownRight,
  FileText,
  FolderGit2,
  Gauge,
  ListChecks,
  Plus,
  X,
  Zap,
} from "lucide-react";
import { type ClipboardEvent, type DragEvent, type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { ComposerFileSuggestions } from "@/components/chat/ComposerFileSuggestions";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { api } from "@/lib/api-client";
import {
  addChipIfAbsent,
  consumeSubmittedChips,
  formatPromptWithFileChips,
  type PromptFileChip,
  removeChipById,
} from "@/lib/prompt-chips";
import { detectPromptCompletion, removeTriggerRange } from "@/lib/prompt-completions";
import type { FileSuggestion } from "@/lib/review-types";
import type { CommandSpec, CommandSubSpec, CommandsCatalog } from "@/lib/types";
import { cn, formatBytes } from "@/lib/utils";

const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const DRAFT_PREFIX = "pipiclaw.draft.";

export interface PendingAttachment {
  id: string;
  file: File;
  kind: "image" | "file";
  dataUrl: string;
}

const suggestions = [
  { icon: FolderGit2, label: "查看最近改动", prompt: "查看当前工位的代码目录结构和最近修改" },
  { icon: Gauge, label: "查看工位状态", prompt: "用 /status 查看当前模型、上下文和后台任务概览" },
  { icon: ListChecks, label: "检查测试与构建", prompt: "帮我检查一下当前仓库的测试和构建状态" },
];

const SUGGEST_DEBOUNCE_MS = 150;
const SUGGEST_CACHE_TTL_MS = 5_000;

interface ComposerProps {
  modelSelector?: React.ReactNode;
  welcomeDesk?: string;
  desk?: string;
  onQuickPrompt?: (text: string) => void;
  conversationId: string | null;
  busy: boolean;
  commands: CommandsCatalog | null;
  prefill?: { id: number; text: string } | null;
  pendingChip?: { id: number; path: string } | null;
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

export function Composer({
  modelSelector,
  welcomeDesk,
  desk,
  onQuickPrompt,
  conversationId,
  busy,
  commands,
  prefill,
  pendingChip,
  onSend,
  onStop,
}: ComposerProps) {
  const [text, setText] = useState("");
  const [caret, setCaret] = useState(0);
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [chipsByConv, setChipsByConv] = useState<Record<string, PromptFileChip[]>>({});
  const [busyMode, setBusyMode] = useState<"steer" | "followup">("steer");
  const [dragging, setDragging] = useState(false);
  const [sending, setSending] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  const [fileSuggestions, setFileSuggestions] = useState<FileSuggestion[]>([]);
  const [fileSuggestLoading, setFileSuggestLoading] = useState(false);
  const [fileSuggestTruncated, setFileSuggestTruncated] = useState(false);
  const [fileSuggestIndex, setFileSuggestIndex] = useState(0);
  const [dismissedTriggerKey, setDismissedTriggerKey] = useState<string | null>(null);
  const fileSuggestCacheRef = useRef(
    new Map<string, { expiresAt: number; items: FileSuggestion[]; truncated: boolean }>(),
  );
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const convKey = conversationId ?? "__draft__";
  const chips = chipsByConv[convKey] ?? [];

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
    setCaret(prefill.text.length);
    textareaRef.current?.focus();
  }, [prefill]);

  // Attach file chip triggered from right inspector file tree
  useEffect(() => {
    if (!pendingChip) return;
    setChipsByConv((prev) => ({
      ...prev,
      [convKey]: addChipIfAbsent(prev[convKey] ?? [], pendingChip.path),
    }));
    textareaRef.current?.focus();
  }, [pendingChip, convKey]);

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
    const autoResize = () => {
      el.style.height = "auto";
      el.style.height = `${Math.min(200, Math.max(44, el.scrollHeight))}px`;
    };
    autoResize();
    if (typeof ResizeObserver === "undefined") return;
    let width = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (width !== el.clientWidth) {
        width = el.clientWidth;
        autoResize();
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [text]);

  const allCommands = useMemo<CommandSpec[]>(() => {
    if (!commands) return [];
    // Web API rejects text control commands; use the Stop / 插话引导 / 排入下一轮 buttons instead.
    const hidden = new Set(["stop", "steer", "followup"]);
    return [...commands.builtIn, ...commands.session].filter((cmd) => !hidden.has(cmd.name));
  }, [commands]);

  type SlashSuggestionItem =
    | { kind: "command"; key: string; command: CommandSpec }
    | { kind: "subcommand"; key: string; command: CommandSpec; sub: CommandSubSpec };

  const slashContext = useMemo<
    { kind: "command"; query: string } | { kind: "subcommand"; command: CommandSpec; query: string } | null
  >(() => {
    if (!text.startsWith("/") || text.includes("\n")) return null;
    const body = text.slice(1);
    const spaceIdx = body.indexOf(" ");
    if (spaceIdx === -1) {
      return { kind: "command", query: body.toLowerCase() };
    }
    const cmdName = body.slice(0, spaceIdx).toLowerCase();
    const rest = body.slice(spaceIdx + 1);
    if (rest.includes(" ")) return null;
    const matchedCmd = allCommands.find((c) => c.name.toLowerCase() === cmdName);
    if (!matchedCmd?.subcommands?.length) return null;
    return { kind: "subcommand", command: matchedCmd, query: rest.toLowerCase() };
  }, [allCommands, text]);

  const slashMatches = useMemo<SlashSuggestionItem[]>(() => {
    if (!slashContext) return [];
    if (slashContext.kind === "subcommand") {
      const q = slashContext.query;
      const subs = slashContext.command.subcommands ?? [];
      const scoreSub = (sub: CommandSubSpec): number => {
        const name = sub.name.toLowerCase();
        if (!q) return 0;
        if (name === q) return 0;
        if (name.startsWith(q)) return 1;
        if (name.includes(q)) return 2;
        if (sub.description.toLowerCase().includes(q)) return 3;
        return 99;
      };
      return subs
        .map((sub) => ({ sub, s: scoreSub(sub) }))
        .filter((entry) => entry.s < 99)
        .sort((a, b) => a.s - b.s)
        .map((entry) => ({
          kind: "subcommand" as const,
          key: `${slashContext.command.name}:${entry.sub.name}`,
          command: slashContext.command,
          sub: entry.sub,
        }));
    }
    const q = slashContext.query;
    const score = (cmd: CommandSpec): number => {
      const name = cmd.name.toLowerCase();
      if (name === q) return 0;
      if (name.startsWith(q)) return 1;
      if (name.includes(q)) return 2;
      if (cmd.description.toLowerCase().includes(q)) return 3;
      return 99;
    };
    return allCommands
      .map((cmd) => ({ cmd, s: score(cmd) }))
      .filter((entry) => entry.s < 99)
      .sort((a, b) => a.s - b.s)
      .map((entry) => ({ kind: "command" as const, key: entry.cmd.name, command: entry.cmd }));
  }, [allCommands, slashContext]);

  const slashResetKey = slashContext
    ? `${slashContext.kind}:${slashContext.kind === "subcommand" ? slashContext.command.name : ""}:${slashContext.query}`
    : null;

  useEffect(() => {
    setSlashIndex(0);
  }, [slashResetKey]);

  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>('[role="option"][aria-selected="true"]')
      ?.scrollIntoView?.({ block: "nearest" });
  }, [slashIndex, slashResetKey]);

  const addFiles = async (fileList: FileList | File[]) => {
    const incoming = Array.from(fileList);
    if (incoming.length === 0) return;
    const remaining = MAX_ATTACHMENTS - attachments.length;
    if (remaining <= 0) {
      toast.error(`单次最多附加 ${MAX_ATTACHMENTS} 个文件或图片`);
      return;
    }
    let totalBytes = attachments.reduce((sum, item) => sum + item.file.size, 0);
    const nextItems: PendingAttachment[] = [];
    for (const file of incoming.slice(0, remaining)) {
      if (file.size > MAX_ATTACHMENT_BYTES) {
        toast.error(`${file.name} 超过 10 MB 单文件限制，已跳过`);
        continue;
      }
      if (totalBytes + file.size > MAX_TOTAL_ATTACHMENT_BYTES) {
        toast.error(`附件总大小不能超过 20 MB，已跳过 ${file.name}`);
        continue;
      }
      try {
        const dataUrl = await fileToDataUrl(file);
        totalBytes += file.size;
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

  const trigger = useMemo(() => detectPromptCompletion(text, caret), [text, caret]);
  const triggerKey = trigger
    ? `${trigger.kind}:${trigger.kind === "file" ? trigger.mode : ""}:${trigger.start}:${trigger.query}`
    : null;
  const activeFileTrigger =
    trigger && trigger.kind === "file" && desk && triggerKey !== dismissedTriggerKey ? trigger : null;

  useEffect(() => {
    if (!activeFileTrigger || !desk) {
      setFileSuggestions([]);
      setFileSuggestLoading(false);
      setFileSuggestTruncated(false);
      return;
    }
    const cacheKey = `${desk}\0${activeFileTrigger.mode}\0${activeFileTrigger.query}`;
    const cached = fileSuggestCacheRef.current.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      setFileSuggestions(cached.items);
      setFileSuggestTruncated(cached.truncated);
      setFileSuggestLoading(false);
      setFileSuggestIndex(0);
      return;
    }
    const controller = new AbortController();
    setFileSuggestLoading(true);
    const timer = setTimeout(() => {
      api
        .getFileSuggestions(desk, { scope: activeFileTrigger.mode, q: activeFileTrigger.query }, controller.signal)
        .then((res) => {
          fileSuggestCacheRef.current.set(cacheKey, {
            expiresAt: Date.now() + SUGGEST_CACHE_TTL_MS,
            items: res.suggestions,
            truncated: res.truncated,
          });
          setFileSuggestions(res.suggestions);
          setFileSuggestTruncated(res.truncated);
          setFileSuggestIndex(0);
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setFileSuggestions([]);
            setFileSuggestTruncated(false);
          }
        })
        .finally(() => {
          if (!controller.signal.aborted) setFileSuggestLoading(false);
        });
    }, SUGGEST_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [activeFileTrigger?.mode, activeFileTrigger?.query, desk]);

  const applyFileSuggestion = (suggestion: FileSuggestion) => {
    if (!activeFileTrigger) return;
    const removed = removeTriggerRange(text, activeFileTrigger);
    setChipsByConv((prev) => ({
      ...prev,
      [convKey]: addChipIfAbsent(prev[convKey] ?? [], suggestion.path),
    }));
    setText(removed.text);
    setCaret(removed.caret);
    setDismissedTriggerKey(null);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(removed.caret, removed.caret);
      }
    });
  };

  const applySlashSelection = (item: SlashSuggestionItem) => {
    if (item.kind === "subcommand") {
      const next = `/${item.command.name} ${item.sub.name}${item.sub.args ? " " : ""}`;
      setText(next);
      setCaret(next.length);
      textareaRef.current?.focus();
      return;
    }
    const needsArg = Boolean(item.command.argumentHint || item.command.subcommands?.length);
    const next = `/${item.command.name}${needsArg ? " " : ""}`;
    setText(next);
    setCaret(next.length);
    textareaRef.current?.focus();
  };

  const submit = async () => {
    const trimmed = text.trim();
    const snapshotChips = [...chips];
    if ((!trimmed && attachments.length === 0 && snapshotChips.length === 0) || sending) return;
    setSending(true);
    const snapshotText = trimmed;
    const snapshotAttachments = [...attachments];
    const outgoingText = formatPromptWithFileChips(snapshotText, snapshotChips);
    setText("");
    setCaret(0);
    setAttachments([]);
    try {
      await onSend({
        text: outgoingText,
        attachments: snapshotAttachments,
        mode: busy ? busyMode : "normal",
      });
      setChipsByConv((prev) => ({
        ...prev,
        [convKey]: consumeSubmittedChips(prev[convKey] ?? [], snapshotChips),
      }));
    } catch {
      // Restore draft if submission failed before leaving browser; chips stay untouched on failure.
      setText(snapshotText);
      setCaret(snapshotText.length);
      setAttachments(snapshotAttachments);
    } finally {
      setSending(false);
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (activeFileTrigger && fileSuggestions.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setFileSuggestIndex((i) => (i + 1) % fileSuggestions.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setFileSuggestIndex((i) => (i - 1 + fileSuggestions.length) % fileSuggestions.length);
        return;
      }
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
        const picked = fileSuggestions[fileSuggestIndex];
        if (picked) {
          e.preventDefault();
          applyFileSuggestion(picked);
          return;
        }
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setDismissedTriggerKey(triggerKey);
        return;
      }
    }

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
        const exactText =
          picked?.kind === "subcommand"
            ? `/${picked.command.name} ${picked.sub.name}`
            : picked
              ? `/${picked.command.name}`
              : "";
        if (picked && text.trim() !== exactText) {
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

  const canSend = (text.trim().length > 0 || attachments.length > 0 || chips.length > 0) && !sending;

  return (
    <div
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setDragging(false);
        }
      }}
      onDrop={handleDrop}
      className={cn(
        "px-4 @[650px]:px-7",
        welcomeDesk ? "flex min-h-0 flex-1 flex-col overflow-y-auto py-8" : "shrink-0 pb-3 pt-2 @[650px]:pb-6",
      )}
    >
      <div className={cn("relative mx-auto w-full max-w-thread", welcomeDesk && "my-auto pb-[8dvh]")}>
        {welcomeDesk && (
          <h1 className="mb-7 break-words text-center text-2xl font-medium tracking-tight @[650px]:text-[28px]">
            想在 {welcomeDesk} 做点什么？
          </h1>
        )}
        <div className="relative">
          {/* File reference autocomplete popover */}
          {activeFileTrigger && (
            <ComposerFileSuggestions
              mode={activeFileTrigger.mode}
              query={activeFileTrigger.query}
              items={fileSuggestions}
              loading={fileSuggestLoading}
              truncated={fileSuggestTruncated}
              selectedIndex={fileSuggestIndex}
              aboveInput={!welcomeDesk}
              onHoverIndex={setFileSuggestIndex}
              onSelect={applyFileSuggestion}
            />
          )}

          {/* Slash Command Autocomplete Popover */}
          {slashMatches.length > 0 && (
            <div
              role="listbox"
              aria-label="斜杠命令补全"
              className={cn(
                "absolute inset-x-0 z-30 flex flex-col overflow-hidden rounded-xl border bg-popover shadow-xl",
                welcomeDesk ? "top-full mt-2 max-h-[min(42dvh,22rem)]" : "bottom-full mb-2 max-h-[min(48dvh,26rem)]",
              )}
            >
              <div className="shrink-0 border-b border-border/60 px-3 py-1.5 text-xs font-medium text-muted-foreground">
                {slashContext?.kind === "subcommand"
                  ? `/${slashContext.command.name} 子命令（${slashMatches.length} 项 · ↑/↓ 选择，Tab / Enter 补全）`
                  : `斜杠命令（${slashMatches.length} 项 · ↑/↓ 选择，Tab / Enter 补全）`}
              </div>
              <div ref={listRef} className="relative min-h-0 flex-1 overflow-y-auto p-1 pb-2">
                {slashMatches.map((entry, idx) => (
                  <button
                    key={entry.key}
                    type="button"
                    role="option"
                    aria-selected={idx === slashIndex}
                    onMouseEnter={() => setSlashIndex(idx)}
                    onClick={() => applySlashSelection(entry)}
                    className={cn(
                      "flex w-full items-center justify-between gap-3 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors cursor-pointer",
                      idx === slashIndex ? "bg-accent text-foreground" : "text-popover-foreground hover:bg-accent/50",
                    )}
                  >
                    <div className="min-w-0">
                      {entry.kind === "subcommand" ? (
                        <>
                          <span className="font-mono font-medium text-foreground">
                            /{entry.command.name} {entry.sub.name}
                          </span>
                          {entry.sub.args && (
                            <span className="ml-1.5 font-mono text-xs text-muted-foreground">{entry.sub.args}</span>
                          )}
                          <p className="truncate text-xs text-muted-foreground">{entry.sub.description}</p>
                        </>
                      ) : (
                        <>
                          <span className="font-mono font-medium text-foreground">/{entry.command.name}</span>
                          {entry.command.argumentHint && (
                            <span className="ml-1.5 font-mono text-xs text-muted-foreground">
                              {entry.command.argumentHint}
                            </span>
                          )}
                          <p className="truncate text-xs text-muted-foreground">{entry.command.description}</p>
                        </>
                      )}
                    </div>
                    {entry.kind === "command" && busy && !entry.command.availableWhileBusy && (
                      <Badge variant="outline" className="shrink-0 text-xs">
                        空闲可用
                      </Badge>
                    )}
                  </button>
                ))}
              </div>
              {slashMatches.length > 5 && (
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-x-0 bottom-0 h-5 bg-gradient-to-t from-popover to-transparent"
                />
              )}
            </div>
          )}

          {/* Composer Card */}
          <div
            className={cn(
              "rounded-panel border bg-field transition-colors shadow-composer",
              dragging ? "border-ring ring-2 ring-ring/25" : "border-input focus-within:border-muted-foreground/60",
            )}
          >
            {/* Attachment preview strip */}
            {attachments.length > 0 && (
              <div className="flex max-h-[22dvh] flex-wrap gap-2 overflow-y-auto border-b px-3 pt-3 pb-2">
                {attachments.map((item) => (
                  <div
                    key={item.id}
                    className="group relative flex items-center gap-2 rounded-lg border border-border bg-secondary/70 p-1.5 pr-7 text-xs"
                  >
                    {item.kind === "image" ? (
                      <img src={item.dataUrl} alt={item.file.name} className="h-9 w-9 rounded object-cover" />
                    ) : (
                      <div className="flex h-9 w-9 items-center justify-center rounded bg-card text-muted-foreground">
                        <FileText className="h-4 w-4" />
                      </div>
                    )}
                    <div className="max-w-[140px] min-w-0">
                      <div className="truncate text-xs font-medium">{item.file.name}</div>
                      <div className="text-xs text-muted-foreground">{formatBytes(item.file.size)}</div>
                    </div>
                    <button
                      type="button"
                      aria-label={`移除 ${item.file.name}`}
                      onClick={() => setAttachments((prev) => prev.filter((a) => a.id !== item.id))}
                      className="absolute right-1.5 top-1.5 rounded p-0.5 text-muted-foreground hover:bg-card hover:text-foreground cursor-pointer"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                ))}
              </div>
            )}

            {/* File reference chip strip */}
            {chips.length > 0 && (
              <div className="flex flex-wrap gap-1.5 border-b border-border/60 px-3 pt-2.5 pb-2">
                {chips.map((chip) => (
                  <span
                    key={chip.id}
                    title={chip.path}
                    className="inline-flex max-w-[260px] items-center gap-1 rounded-md border border-border bg-secondary/70 px-2 py-0.5 font-mono text-xs text-foreground"
                  >
                    <FileText className="h-3 w-3 shrink-0 text-muted-foreground" />
                    <span className="truncate">@{chip.path}</span>
                    <button
                      type="button"
                      aria-label={`移除引用 ${chip.path}`}
                      onClick={() =>
                        setChipsByConv((prev) => ({
                          ...prev,
                          [convKey]: removeChipById(prev[convKey] ?? [], chip.id),
                        }))
                      }
                      className="rounded p-0.5 text-muted-foreground hover:bg-card hover:text-foreground cursor-pointer"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}

            <textarea
              ref={textareaRef}
              rows={1}
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                setCaret(e.target.selectionStart ?? e.target.value.length);
                setDismissedTriggerKey(null);
              }}
              onClick={(e) => setCaret(e.currentTarget.selectionStart ?? text.length)}
              onKeyUp={(e) => setCaret(e.currentTarget.selectionStart ?? text.length)}
              onKeyDown={handleKeyDown}
              onPaste={handlePaste}
              aria-label="输入消息"
              placeholder={
                busy
                  ? busyMode === "steer"
                    ? "输入消息，随时插话引导…"
                    : "输入消息，排入下一轮…"
                  : "输入消息，按 / 命令，@ 引用文件"
              }
              className="block w-full resize-none bg-transparent px-5 pt-3 pb-2 text-base leading-relaxed text-foreground placeholder:text-muted-foreground focus:outline-none @[650px]:pt-4"
            />

            <div className="flex items-center justify-between gap-1 px-2.5 pb-2.5 pt-1 @[650px]:px-3 @[650px]:pt-2">
              <div className="flex min-w-0 flex-1 items-center gap-1">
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
                  size="icon"
                  aria-label="添加图片或文件"
                  onClick={() => fileInputRef.current?.click()}
                  title="添加图片或文件（最多 10 个，单文件 ≤ 10 MB，单次总计 ≤ 20 MB）"
                  className="size-9 rounded-full"
                >
                  <Plus className="size-5" />
                </Button>
                {modelSelector && (
                  <div className={cn("flex min-w-0 max-w-[70%]", busy && canSend && "hidden @[530px]:flex")}>
                    {modelSelector}
                  </div>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                {busy ? (
                  <>
                    {canSend && (
                      <>
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <button
                              type="button"
                              aria-label="切换忙时发送模式"
                              className="inline-flex h-8 cursor-pointer items-center gap-1 rounded-full px-2.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                            >
                              {busyMode === "steer" ? (
                                <Zap className="h-3.5 w-3.5 shrink-0" />
                              ) : (
                                <CornerDownRight className="h-3.5 w-3.5 shrink-0" />
                              )}
                              <span>{busyMode === "steer" ? "插话" : "下一轮"}</span>
                              <ChevronDown className="h-3 w-3 shrink-0 opacity-70" />
                            </button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            <DropdownMenuItem onSelect={() => setBusyMode("steer")} className="justify-between gap-3">
                              <span className="inline-flex items-center gap-1.5">
                                <Zap className="h-3.5 w-3.5" /> 插话引导（当前步骤后生效）
                              </span>
                              {busyMode === "steer" && <Check className="h-3.5 w-3.5 shrink-0" />}
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              onSelect={() => setBusyMode("followup")}
                              className="justify-between gap-3"
                            >
                              <span className="inline-flex items-center gap-1.5">
                                <CornerDownRight className="h-3.5 w-3.5" /> 排入下一轮（本轮结束后执行）
                              </span>
                              {busyMode === "followup" && <Check className="h-3.5 w-3.5 shrink-0" />}
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>

                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              type="button"
                              size="icon"
                              className="size-9 rounded-full"
                              aria-label={busyMode === "steer" ? "插话引导发送" : "排入下一轮发送"}
                              onClick={() => void submit()}
                            >
                              <ArrowUp className="size-5" />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>
                            {busyMode === "steer" ? "插话引导发送（Enter）" : "排入下一轮（Enter）"}
                          </TooltipContent>
                        </Tooltip>
                      </>
                    )}

                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          aria-label="停止当前回合"
                          onClick={onStop}
                          className="inline-flex size-9 cursor-pointer items-center justify-center rounded-full border border-border/70 bg-secondary transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          <span className="size-3 rounded-[2.5px] bg-destructive/90" />
                        </button>
                      </TooltipTrigger>
                      <TooltipContent>停止当前回合（不终止后台任务或外部委派）</TooltipContent>
                    </Tooltip>
                  </>
                ) : (
                  <>
                    <span className="mr-2 hidden text-xs text-muted-foreground @[760px]:block">Shift + Enter 换行</span>
                    <Button
                      type="button"
                      size="icon"
                      className="size-9 rounded-full disabled:bg-accent disabled:text-muted-foreground disabled:opacity-100"
                      aria-label="发送"
                      title="发送（Enter）"
                      disabled={!canSend}
                      onClick={() => void submit()}
                    >
                      <ArrowUp className="size-5" />
                    </Button>
                  </>
                )}
              </div>
            </div>
          </div>
        </div>
        {welcomeDesk && onQuickPrompt && (
          <div
            className={cn(
              "mt-5 flex flex-wrap justify-center gap-x-2 text-muted-foreground transition-opacity",
              slashMatches.length > 0 && "pointer-events-none opacity-0",
            )}
          >
            {suggestions.map(({ icon: Icon, label, prompt }) => (
              <Button key={label} variant="ghost" size="sm" title={prompt} onClick={() => onQuickPrompt(prompt)}>
                <Icon className="size-4" />
                {label}
              </Button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
