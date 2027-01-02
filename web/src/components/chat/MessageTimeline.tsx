import {
  AlertCircle,
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  Copy,
  ExternalLink,
  FileText,
  GitBranch,
  Image as ImageIcon,
  Info,
  Loader2,
  PanelRightOpen,
  Undo2,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { ActivityGroupCard, type ActivityStep, ReasoningBlock } from "@/components/chat/ActivityGroup";
import { AttachmentCard, isSafeImageUrl } from "@/components/chat/AttachmentCard";
import { MarkdownView } from "@/components/chat/MarkdownView";
import { PrivateInputCard } from "@/components/chat/PrivateInputCard";
import { RelativeTime } from "@/components/chat/RelativeTime";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { buildRawFileUrl } from "@/lib/api-client";
import { formatTrialDurationZh } from "@/lib/labels";
import type { PipiclawAttachmentInfo, WireConversationItem } from "@/lib/types";
import { useChatScrollFlows } from "@/lib/use-chat-scroll-flows";
import { cn, extractMarkdownPathCandidates, formatTokensCompact, formatUsd } from "@/lib/utils";

interface MessageTimelineProps {
  desk: string;
  conversationId?: string | null;
  items: WireConversationItem[];
  loading: boolean;
  streaming: boolean;
  busy?: boolean;
  isCompacting?: boolean;
  hasOlder?: boolean;
  loadingOlder?: boolean;
  onLoadOlder?: () => void;
  onPreviewDocument: (scope: "cwd" | "desk", path: string) => void;
  onFork?: (responseId: string) => Promise<void>;
  onRewind?: (responseId: string) => Promise<void>;
}

interface PendingRewindTarget {
  responseId: string;
  previewText: string;
  affectedTurns: number;
  toolCallCount: number;
}

const ACTION_BTN_CLASS =
  "inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground/80 transition-colors hover:bg-secondary hover:text-foreground disabled:pointer-events-none disabled:opacity-40 cursor-pointer";

type RenderBlock =
  | { kind: "user"; item: WireConversationItem }
  | { kind: "reasoning"; item: WireConversationItem }
  | { kind: "activity"; steps: ActivityStep[] }
  | { kind: "private_input"; item: WireConversationItem }
  | { kind: "attachment"; item: WireConversationItem; attachment: PipiclawAttachmentInfo }
  | { kind: "assistant_text"; item: WireConversationItem };

function groupItems(items: WireConversationItem[]): RenderBlock[] {
  const blocks: RenderBlock[] = [];
  for (const item of items) {
    if (item.type === "message" && item.role === "user") {
      blocks.push({ kind: "user", item });
    } else if (item.type === "reasoning") {
      const prev = blocks.at(-1);
      if (item.status === "in_progress") {
        blocks.push({ kind: "reasoning", item });
      } else if (prev?.kind === "activity") {
        prev.steps.push({ reasoning: item, tools: [] });
      } else if (prev?.kind === "reasoning" && prev.item.status !== "in_progress") {
        blocks[blocks.length - 1] = {
          kind: "activity",
          steps: [
            { reasoning: prev.item, tools: [] },
            { reasoning: item, tools: [] },
          ],
        };
      } else {
        blocks.push({ kind: "reasoning", item });
      }
    } else if (item.type === "mcp_call" && item.pipiclaw_private_input) {
      blocks.push({ kind: "private_input", item });
    } else if (item.type === "mcp_call") {
      const prev = blocks.at(-1);
      if (prev?.kind === "activity") {
        const lastStep = prev.steps.at(-1);
        if (lastStep) {
          lastStep.tools.push(item);
        } else {
          prev.steps.push({ tools: [item] });
        }
      } else if (prev?.kind === "reasoning" && prev.item.status !== "in_progress") {
        blocks[blocks.length - 1] = { kind: "activity", steps: [{ reasoning: prev.item, tools: [item] }] };
      } else {
        blocks.push({ kind: "activity", steps: [{ tools: [item] }] });
      }
    } else if (item.type === "message" && item.pipiclaw_attachment) {
      blocks.push({ kind: "attachment", item, attachment: item.pipiclaw_attachment });
    } else if (item.type === "message") {
      blocks.push({ kind: "assistant_text", item });
    }
  }
  return blocks;
}

const UserMessageBlock = memo(function UserMessageBlock({
  item,
  canRewind,
  isCopied,
  disableActions,
  onZoomImage,
  onCopy,
  onRewind,
}: {
  item: WireConversationItem;
  canRewind: boolean;
  isCopied: boolean;
  disableActions: boolean;
  onZoomImage: (url: string, title: string) => void;
  onCopy: (id: string, content: string) => void;
  onRewind: (item: WireConversationItem, previewText: string) => void;
}) {
  const parts = item.content ?? [];
  const textParts = parts
    .filter((p) => p.type === "input_text" && p.text)
    .map((p) => p.text!)
    .join("\n");
  const allImageParts = parts.filter((p) => p.type === "input_image");
  const imageParts = allImageParts.filter((p) => Boolean(p.image_url));
  const safeImages = imageParts.filter((img) => isSafeImageUrl(img.image_url));
  const missingImageCount = allImageParts.length - imageParts.length;
  const fileParts = parts.filter((p) => p.type === "input_file" && p.filename);
  const createdAt = item.pipiclaw_created_at;

  return (
    <div
      data-scroll-anchor-id={item.id.startsWith("opt_user_") ? undefined : item.id}
      className="group/user flex flex-col items-end pb-2 pt-4 first:pt-0 @[650px]:pb-4 @[650px]:pt-7"
    >
      <div className="max-w-[90%] @[650px]:max-w-[86%] space-y-2 rounded-xl bg-secondary px-4 py-2.5 text-foreground">
        {safeImages.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {safeImages.map((img, idx) => (
              <button
                key={idx}
                type="button"
                onClick={() => onZoomImage(img.image_url!, "上传图片")}
                className="overflow-hidden rounded-lg border border-border cursor-zoom-in"
              >
                <img
                  src={img.image_url}
                  alt="上传图片"
                  className="max-h-48 max-w-full object-cover"
                  onError={(e) => {
                    e.currentTarget.style.display = "none";
                  }}
                />
              </button>
            ))}
          </div>
        )}
        {missingImageCount > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {Array.from({ length: missingImageCount }, (_, idx) => (
              <Badge key={`missing-img-${idx}`} variant="outline" className="bg-card">
                <ImageIcon className="h-3 w-3" /> 图片
              </Badge>
            ))}
          </div>
        )}
        {fileParts.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {fileParts.map((f, idx) => (
              <Badge key={idx} variant="outline" className="bg-card">
                <FileText className="h-3 w-3" /> {f.filename}
              </Badge>
            ))}
          </div>
        )}
        {textParts && (
          <div className="whitespace-pre-wrap [overflow-wrap:anywhere] text-reading @[650px]:text-base leading-relaxed">
            {textParts}
          </div>
        )}
      </div>
      {(createdAt !== undefined || textParts || canRewind) && (
        <div className="mt-1 flex items-center gap-0.5 text-muted-foreground/80">
          {createdAt !== undefined && <RelativeTime timestamp={createdAt} />}
          {textParts && (
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  aria-label="复制消息"
                  className={ACTION_BTN_CLASS}
                  onClick={() => onCopy(item.id, textParts)}
                >
                  {isCopied ? (
                    <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                </button>
              </TooltipTrigger>
              <TooltipContent side="bottom">{isCopied ? "已复制" : "复制消息"}</TooltipContent>
            </Tooltip>
          )}
          {canRewind && (
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  aria-label="回退到此对话点"
                  className={ACTION_BTN_CLASS}
                  disabled={disableActions}
                  onClick={() => onRewind(item, textParts)}
                >
                  <Undo2 className="h-3.5 w-3.5" />
                </button>
              </TooltipTrigger>
              <TooltipContent side="bottom">回退到此对话点</TooltipContent>
            </Tooltip>
          )}
        </div>
      )}
    </div>
  );
});

const AssistantMessageBlock = memo(function AssistantMessageBlock({
  item,
  desk,
  streaming,
  showFooter,
  canFork,
  isForking,
  isCopied,
  disableActions,
  onOpenCwdMarkdown,
  onPreviewDocument,
  onCopy,
  onFork,
}: {
  item: WireConversationItem;
  desk: string;
  streaming: boolean;
  showFooter: boolean;
  canFork: boolean;
  isForking: boolean;
  isCopied: boolean;
  disableActions: boolean;
  onOpenCwdMarkdown: (path: string) => void;
  onPreviewDocument: (scope: "cwd" | "desk", path: string) => void;
  onCopy: (id: string, content: string) => void;
  onFork: (responseId: string) => void;
}) {
  const text = (item.content ?? [])
    .filter((p) => p.type === "output_text" && p.text)
    .map((p) => p.text!)
    .join("\n");
  const mdLinks = useMemo(
    () => (item.phase === "final_answer" && text.trim() ? extractMarkdownPathCandidates(text) : []),
    [item.phase, text],
  );
  if (!text.trim()) return null;

  const level = item.pipiclaw_level;
  if (level) {
    const Icon = level === "error" ? AlertCircle : level === "warning" ? AlertTriangle : Info;
    return (
      <div
        className={cn(
          "flex items-start gap-2 rounded-lg border px-3 py-2 text-xs",
          level === "error"
            ? "border-destructive/30 bg-destructive/8 text-destructive"
            : level === "warning"
              ? "border-amber-500/30 bg-amber-500/8 text-amber-700 dark:text-amber-400"
              : "border-border bg-secondary/60 text-muted-foreground",
        )}
      >
        <Icon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <div className="min-w-0 flex-1">
          <MarkdownView
            content={text}
            streaming={streaming}
            className="text-xs"
            onOpenMarkdownPath={onOpenCwdMarkdown}
          />
        </div>
      </div>
    );
  }

  const responseId = item.pipiclaw_response_id;
  const createdAt = item.pipiclaw_created_at;
  const usage = item.pipiclaw_usage;
  const shortModel = usage?.model ? (usage.model.split("/").pop() ?? usage.model) : undefined;

  return (
    <div data-scroll-anchor-id={item.id} className="space-y-2 py-0.5">
      <MarkdownView content={text} streaming={streaming} onOpenMarkdownPath={onOpenCwdMarkdown} />
      {mdLinks.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 pt-1">
          {mdLinks.map((mdPath) => (
            <div
              key={mdPath}
              className="flex w-full max-w-[365px] items-center gap-2 rounded-lg border p-2.5 hover:bg-secondary/60"
            >
              <button
                type="button"
                onClick={() => onPreviewDocument("cwd", mdPath)}
                aria-label={mdPath}
                className="flex min-w-0 flex-1 items-center gap-3 text-left"
                title="在右侧预览此 Markdown 文档"
              >
                <span className="grid size-10 shrink-0 place-items-center rounded-md bg-secondary">
                  <FileText className="size-5" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">{mdPath.split("/").at(-1)}</span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {mdPath.includes("/") ? mdPath.slice(0, mdPath.lastIndexOf("/")) + " · " : ""}Markdown
                  </span>
                </span>
                <PanelRightOpen className="size-4 text-muted-foreground" />
              </button>
              <a
                href={buildRawFileUrl(desk, "cwd", mdPath)}
                target="_blank"
                rel="noopener noreferrer"
                title="在新标签打开原文件"
                className="rounded-md p-2 text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <ExternalLink className="h-3 w-3" />
              </a>
            </div>
          ))}
        </div>
      )}
      {showFooter && (
        <div className="flex items-center gap-0.5 pt-0.5 text-muted-foreground/80">
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-label="复制回复"
                className={ACTION_BTN_CLASS}
                onClick={() => onCopy(item.id, text)}
              >
                {isCopied ? (
                  <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
              </button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{isCopied ? "已复制" : "复制回复"}</TooltipContent>
          </Tooltip>
          {canFork && responseId && (
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  aria-label="从此处创建分支对话"
                  className={ACTION_BTN_CLASS}
                  disabled={disableActions}
                  onClick={() => onFork(responseId)}
                >
                  {isForking ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <GitBranch className="h-3.5 w-3.5" />}
                </button>
              </TooltipTrigger>
              <TooltipContent side="bottom">从此处创建分支对话</TooltipContent>
            </Tooltip>
          )}
          {createdAt !== undefined && <RelativeTime timestamp={createdAt} />}
          {usage && (
            <span className="ml-1 inline-flex flex-wrap items-center gap-1.5 px-1 font-mono text-[11px] tabular-nums text-muted-foreground/75 select-none">
              {shortModel && <span className="max-w-[140px] truncate">{shortModel}</span>}
              {usage.totalTokens > 0 && <span>{formatTokensCompact(usage.totalTokens)} tok</span>}
              {usage.costKnown && usage.costUsd !== undefined && <span>{formatUsd(usage.costUsd)}</span>}
              {usage.durationMs !== undefined && usage.durationMs > 0 && (
                <span>{formatTrialDurationZh(usage.durationMs)}</span>
              )}
            </span>
          )}
        </div>
      )}
    </div>
  );
});

export function MessageTimeline({
  desk,
  conversationId,
  items,
  loading,
  streaming,
  busy = false,
  isCompacting = false,
  hasOlder,
  loadingOlder,
  onLoadOlder,
  onPreviewDocument,
  onFork,
  onRewind,
}: MessageTimelineProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [lightbox, setLightbox] = useState<{ url: string; title: string } | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [forkingResponseId, setForkingResponseId] = useState<string | null>(null);
  const [pendingRewind, setPendingRewind] = useState<PendingRewindTarget | null>(null);
  const [rewinding, setRewinding] = useState(false);

  // Keep refs for event handlers so memoized historical message blocks never re-render on tail deltas.
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const forkingIdRef = useRef(forkingResponseId);
  forkingIdRef.current = forkingResponseId;
  const onForkRef = useRef(onFork);
  onForkRef.current = onFork;
  const onRewindRef = useRef(onRewind);
  onRewindRef.current = onRewind;

  const blocks = useMemo(() => groupItems(items), [items]);

  // Allow closing image lightbox via Escape key.
  useEffect(() => {
    if (!lightbox) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setLightbox(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lightbox]);

  // Identify the last non-level assistant text block per response so the footer bar appears once at the end of each turn.
  const lastAssistantBlockByResponse = useMemo(() => {
    const map = new Map<string, number>();
    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i]!;
      if (block.kind !== "assistant_text" || block.item.pipiclaw_level) continue;
      const text = (block.item.content ?? [])
        .filter((p) => p.type === "output_text" && p.text)
        .map((p) => p.text!)
        .join("\n");
      if (!text.trim()) continue;
      const key = block.item.pipiclaw_response_id ?? `anon:${i}`;
      map.set(key, i);
    }
    return map;
  }, [blocks]);

  const handleCopy = useCallback((id: string, content: string) => {
    void navigator.clipboard
      .writeText(content)
      .then(() => {
        setCopiedId(id);
        setTimeout(() => {
          setCopiedId((prev) => (prev === id ? null : prev));
        }, 1500);
      })
      .catch(() => {
        toast.error("复制失败，请检查浏览器剪贴板权限");
      });
  }, []);

  const handleForkClick = useCallback((responseId: string) => {
    const forkFn = onForkRef.current;
    if (!forkFn || forkingIdRef.current || busyRef.current) return;
    setForkingResponseId(responseId);
    void forkFn(responseId).finally(() => {
      setForkingResponseId(null);
    });
  }, []);

  const openRewindConfirm = useCallback((item: WireConversationItem, previewText: string) => {
    const responseId = item.pipiclaw_response_id;
    if (!responseId || busyRef.current || !onRewindRef.current) return;
    const currentItems = itemsRef.current;
    const itemIndex = currentItems.findIndex((entry) => entry.id === item.id);
    const tail = itemIndex >= 0 ? currentItems.slice(itemIndex) : [];
    const affectedResponseIds = new Set<string>([responseId]);
    let toolCallCount = 0;
    for (const entry of tail) {
      if (entry.pipiclaw_response_id) affectedResponseIds.add(entry.pipiclaw_response_id);
      if (entry.type === "mcp_call") toolCallCount += 1;
    }
    setPendingRewind({
      responseId,
      previewText: previewText.trim(),
      affectedTurns: affectedResponseIds.size,
      toolCallCount,
    });
  }, []);

  const handleZoomImage = useCallback((url: string, title: string) => {
    setLightbox({ url, title });
  }, []);

  const handleOpenCwdMarkdown = useCallback((path: string) => onPreviewDocument("cwd", path), [onPreviewDocument]);

  const confirmRewind = async () => {
    if (!pendingRewind || !onRewind || rewinding) return;
    setRewinding(true);
    try {
      await onRewind(pendingRewind.responseId);
      setPendingRewind(null);
    } finally {
      setRewinding(false);
    }
  };

  const hasTimeline = !loading && (blocks.length > 0 || streaming || isCompacting);
  const lastItem = items.at(-1);
  const tailFingerprint = lastItem
    ? `${lastItem.id}:${
        lastItem.type === "reasoning"
          ? (lastItem.summary ?? []).reduce((s, p) => s + (p.text?.length ?? 0), 0)
          : lastItem.type === "message"
            ? (lastItem.content ?? []).reduce((s, p) => s + (p.text?.length ?? 0), 0)
            : (lastItem.output?.length ?? 0) + (lastItem.arguments?.length ?? 0)
      }:${lastItem.status ?? ""}`
    : "";
  const { showJumpToBottom, handleScroll, markPrependStart, scrollToTop, scrollToBottom } = useChatScrollFlows({
    scrollRef,
    conversationId,
    hasTimeline,
    loading,
    streaming: streaming || isCompacting,
    itemCount: items.length,
    tailFingerprint,
    hasOlder,
    loadingOlder,
    onLoadOlder,
  });

  const handleLoadOlderClick = () => {
    markPrependStart();
    onLoadOlder?.();
  };

  if (loading) {
    return (
      <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" /> 正在加载对话历史…
      </div>
    );
  }

  if (!hasTimeline) return null;

  return (
    <>
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          className="min-h-0 flex-1 overflow-y-auto px-4 py-2 @[650px]:px-7 @[650px]:py-6"
        >
          <div className="mx-auto max-w-thread space-y-2">
            {hasOlder && onLoadOlder && (
              <div className="flex justify-center pb-2">
                <Button size="sm" variant="outline" disabled={loadingOlder} onClick={handleLoadOlderClick}>
                  {loadingOlder && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  {loadingOlder ? "正在加载…" : "加载更早消息"}
                </Button>
              </div>
            )}
            {blocks.map((block, blockIndex) => {
              const isTailBlock = blockIndex === blocks.length - 1;
              const disableActions = rewinding || Boolean(forkingResponseId);

              if (block.kind === "user") {
                const canRewind = Boolean(block.item.pipiclaw_response_id && onRewind && !busy && !streaming);
                return (
                  <UserMessageBlock
                    key={block.item.id}
                    item={block.item}
                    canRewind={canRewind}
                    isCopied={copiedId === block.item.id}
                    disableActions={disableActions}
                    onZoomImage={handleZoomImage}
                    onCopy={handleCopy}
                    onRewind={openRewindConfirm}
                  />
                );
              }

              if (block.kind === "reasoning") {
                return <ReasoningBlock key={block.item.id} item={block.item} streaming={streaming && isTailBlock} />;
              }

              if (block.kind === "activity") {
                const firstKey = block.steps[0]?.reasoning?.id ?? block.steps[0]?.tools[0]?.id ?? "activity";
                return <ActivityGroupCard key={firstKey} steps={block.steps} onPreviewDocument={onPreviewDocument} />;
              }

              if (block.kind === "private_input" && block.item.pipiclaw_private_input) {
                return <PrivateInputCard key={block.item.id} meta={block.item.pipiclaw_private_input} />;
              }

              if (block.kind === "attachment") {
                return (
                  <AttachmentCard
                    key={block.item.id}
                    attachment={block.attachment}
                    desk={desk}
                    onZoomImage={handleZoomImage}
                    onPreviewDocument={onPreviewDocument}
                  />
                );
              }

              const responseKey = block.item.pipiclaw_response_id ?? `anon:${blockIndex}`;
              const isLastOfTurn = lastAssistantBlockByResponse.get(responseKey) === blockIndex;
              const isStreamingTail = streaming && isTailBlock;
              const responseId = block.item.pipiclaw_response_id;
              const canFork = Boolean(block.item.pipiclaw_can_fork && responseId && onFork && !busy && !streaming);

              return (
                <AssistantMessageBlock
                  key={block.item.id}
                  item={block.item}
                  desk={desk}
                  streaming={isStreamingTail}
                  showFooter={isLastOfTurn && !isStreamingTail}
                  canFork={canFork}
                  isForking={Boolean(responseId && forkingResponseId === responseId)}
                  isCopied={copiedId === block.item.id}
                  disableActions={disableActions}
                  onOpenCwdMarkdown={handleOpenCwdMarkdown}
                  onPreviewDocument={onPreviewDocument}
                  onCopy={handleCopy}
                  onFork={handleForkClick}
                />
              );
            })}

            {(streaming || isCompacting) && (
              <div className="flex items-center gap-2 py-1 text-xs text-muted-foreground">
                <span className="h-2 w-2 animate-pulse rounded-full bg-info" />
                <span>{isCompacting ? "正在自动压缩历史上下文…" : "助手正在处理…"}</span>
              </div>
            )}
          </div>
        </div>
        {showJumpToBottom && (
          <div className="pointer-events-none absolute bottom-3 right-5 z-10 flex items-center gap-1">
            <button
              type="button"
              aria-label="回到顶部"
              onClick={scrollToTop}
              className="pointer-events-auto inline-flex h-8 w-8 items-center justify-center rounded-full border border-border bg-card/95 text-muted-foreground shadow-sm backdrop-blur-xs transition-colors hover:bg-accent hover:text-foreground cursor-pointer"
            >
              <ArrowUp className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              aria-label="回到底部"
              onClick={scrollToBottom}
              className="pointer-events-auto inline-flex h-8 w-8 items-center justify-center rounded-full border border-border bg-card/95 text-muted-foreground shadow-sm backdrop-blur-xs transition-colors hover:bg-accent hover:text-foreground cursor-pointer"
            >
              <ArrowDown className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
      </div>

      {/* Rewind confirmation dialog */}
      <Dialog
        open={Boolean(pendingRewind)}
        onOpenChange={(open) => {
          if (!open && !rewinding) setPendingRewind(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>回退到此对话点？</DialogTitle>
            <DialogDescription>
              将从当前对话中移除此消息及之后的 {pendingRewind?.affectedTurns ?? 1}{" "}
              轮记录与模型上下文，并将此条消息回填到输入框以便重新编辑发送。
            </DialogDescription>
          </DialogHeader>
          {pendingRewind?.previewText && (
            <div className="max-h-24 overflow-y-auto rounded-lg border border-border bg-secondary/50 px-3 py-2 text-xs text-foreground whitespace-pre-wrap [overflow-wrap:anywhere]">
              {pendingRewind.previewText}
            </div>
          )}
          <div
            className={cn(
              "mt-3 flex items-start gap-2 rounded-lg border px-3 py-2 text-xs",
              (pendingRewind?.toolCallCount ?? 0) > 0
                ? "border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-300"
                : "border-border bg-secondary/50 text-muted-foreground",
            )}
          >
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>
              {(pendingRewind?.toolCallCount ?? 0) > 0
                ? `该对话点及之后包含 ${pendingRewind!.toolCallCount} 次工具调用。此操作仅回退对话历史与模型上下文，不会撤销已修改的文件、已执行的命令或已派发的后台任务。`
                : "此操作仅回退对话历史与模型上下文，不会撤销已修改的文件、已执行的命令或已派发的后台任务。"}
            </span>
          </div>
          <DialogFooter>
            <Button variant="outline" size="sm" disabled={rewinding} onClick={() => setPendingRewind(null)}>
              取消
            </Button>
            <Button variant="destructive" size="sm" disabled={rewinding} onClick={() => void confirmRewind()}>
              {rewinding && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {rewinding ? "正在回退…" : "确认回退"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Image Lightbox */}
      {lightbox && isSafeImageUrl(lightbox.url) && (
        <div
          role="dialog"
          aria-modal="true"
          onClick={() => setLightbox(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-6 backdrop-blur-xs"
        >
          <div className="relative max-h-full max-w-5xl" onClick={(e) => e.stopPropagation()}>
            <img src={lightbox.url} alt={lightbox.title} className="max-h-[85vh] max-w-full rounded-lg shadow-2xl" />
            <div className="mt-2 flex items-center justify-between text-xs text-white/80">
              <span className="font-mono">{lightbox.title}</span>
              <button
                type="button"
                onClick={() => setLightbox(null)}
                className="rounded-md bg-white/15 px-2.5 py-1 text-white hover:bg-white/25 cursor-pointer"
              >
                关闭
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
