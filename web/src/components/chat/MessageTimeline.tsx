import {
  AlertCircle,
  AlertTriangle,
  ExternalLink,
  FileText,
  Image as ImageIcon,
  Info,
  Loader2,
  PanelRightOpen,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { ActivityGroupCard, type ActivityStep, ReasoningBlock } from "@/components/chat/ActivityGroup";
import { AttachmentCard, isSafeImageUrl } from "@/components/chat/AttachmentCard";
import { MarkdownView } from "@/components/chat/MarkdownView";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { buildRawFileUrl } from "@/lib/api-client";
import type { PipiclawAttachmentInfo, WireConversationItem } from "@/lib/types";
import { cn, extractMarkdownPathCandidates } from "@/lib/utils";

interface MessageTimelineProps {
  desk: string;
  items: WireConversationItem[];
  loading: boolean;
  streaming: boolean;
  hasOlder?: boolean;
  loadingOlder?: boolean;
  onLoadOlder?: () => void;
  onPreviewDocument: (scope: "cwd" | "desk", path: string) => void;
}

type RenderBlock =
  | { kind: "user"; item: WireConversationItem }
  | { kind: "reasoning"; item: WireConversationItem }
  | { kind: "activity"; steps: ActivityStep[] }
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

export function MessageTimeline({
  desk,
  items,
  loading,
  streaming,
  hasOlder,
  loadingOlder,
  onLoadOlder,
  onPreviewDocument,
}: MessageTimelineProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const prevScrollHeightRef = useRef<number | null>(null);
  const [lightbox, setLightbox] = useState<{ url: string; title: string } | null>(null);

  const blocks = useMemo(() => groupItems(items), [items]);

  const handleLoadOlderClick = () => {
    const el = scrollRef.current;
    if (el) {
      prevScrollHeightRef.current = el.scrollHeight;
      stickToBottomRef.current = false;
    }
    onLoadOlder?.();
  };

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || loadingOlder || prevScrollHeightRef.current === null) return;
    const delta = el.scrollHeight - prevScrollHeightRef.current;
    if (delta > 0) el.scrollTop += delta;
    prevScrollHeightRef.current = null;
  }, [items, loadingOlder]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = distance < 80;
  };

  // Docking a document reflows earlier messages. Keep the latest reply visible
  // only if the reader hasn't scrolled back into history.
  const hasTimeline = !loading && (blocks.length > 0 || streaming);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (stickToBottomRef.current && el.clientHeight) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasTimeline]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !stickToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [blocks, streaming, loading]);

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
          {blocks.map((block) => {
            if (block.kind === "user") {
              const parts = block.item.content ?? [];
              const textParts = parts
                .filter((p) => p.type === "input_text" && p.text)
                .map((p) => p.text!)
                .join("\n");
              const allImageParts = parts.filter((p) => p.type === "input_image");
              const imageParts = allImageParts.filter((p) => Boolean(p.image_url));
              const missingImageCount = allImageParts.length - imageParts.length;
              const fileParts = parts.filter((p) => p.type === "input_file" && p.filename);

              return (
                <div key={block.item.id} className="flex justify-end pb-2 pt-4 first:pt-0 @[650px]:pb-4 @[650px]:pt-7">
                  <div className="max-w-[90%] @[650px]:max-w-[86%] space-y-2 rounded-xl bg-secondary px-4 py-2.5 text-foreground">
                    {imageParts.filter((img) => isSafeImageUrl(img.image_url)).length > 0 && (
                      <div className="flex flex-wrap gap-2">
                        {imageParts
                          .filter((img) => isSafeImageUrl(img.image_url))
                          .map((img, idx) => (
                            <button
                              key={idx}
                              type="button"
                              onClick={() => setLightbox({ url: img.image_url!, title: "上传图片" })}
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
                </div>
              );
            }

            if (block.kind === "reasoning") {
              return <ReasoningBlock key={block.item.id} item={block.item} />;
            }

            if (block.kind === "activity") {
              const firstKey = block.steps[0]?.reasoning?.id ?? block.steps[0]?.tools[0]?.id ?? "activity";
              return <ActivityGroupCard key={firstKey} steps={block.steps} />;
            }

            if (block.kind === "attachment") {
              return (
                <AttachmentCard
                  key={block.item.id}
                  attachment={block.attachment}
                  desk={desk}
                  onZoomImage={(url, title) => setLightbox({ url, title })}
                  onPreviewDocument={onPreviewDocument}
                />
              );
            }

            const text = (block.item.content ?? [])
              .filter((p) => p.type === "output_text" && p.text)
              .map((p) => p.text!)
              .join("\n");
            if (!text.trim()) return null;

            const level = block.item.pipiclaw_level;
            const mdLinks = block.item.phase === "final_answer" ? extractMarkdownPathCandidates(text) : [];

            if (level) {
              const Icon = level === "error" ? AlertCircle : level === "warning" ? AlertTriangle : Info;
              return (
                <div
                  key={block.item.id}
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
                      className="text-xs"
                      onOpenMarkdownPath={(path) => onPreviewDocument("cwd", path)}
                    />
                  </div>
                </div>
              );
            }

            return (
              <div key={block.item.id} className="space-y-2 py-0.5">
                <MarkdownView content={text} onOpenMarkdownPath={(path) => onPreviewDocument("cwd", path)} />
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
              </div>
            );
          })}

          {streaming && (
            <div className="flex items-center gap-2 py-1 text-xs text-muted-foreground">
              <span className="h-2 w-2 animate-pulse rounded-full bg-info" />
              <span>助手正在处理…</span>
            </div>
          )}
        </div>
      </div>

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
