import {
  AlertCircle,
  AlertTriangle,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  ExternalLink,
  FileCode2,
  FileText,
  Image as ImageIcon,
  Info,
  Loader2,
  Maximize2,
  PanelRightOpen,
  Wrench,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { MarkdownView } from "@/components/chat/MarkdownView";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { buildRawFileUrl } from "@/lib/api-client";
import type { PipiclawAttachmentInfo, WireConversationItem } from "@/lib/types";
import { cn, extractMarkdownPathCandidates, formatBytes, summarizeToolCall } from "@/lib/utils";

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

type ActivityStep = { reasoning?: WireConversationItem; tools: WireConversationItem[] };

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
          steps: [{ reasoning: prev.item, tools: [] }, { reasoning: item, tools: [] }],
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

function reasoningSummaryText(item?: WireConversationItem): string {
  return (item?.summary ?? [])
    .map((s) => s.text)
    .join("\n")
    .trim();
}

function ReasoningBlock({ item }: { item: WireConversationItem }) {
  const inProgress = item.status === "in_progress";
  const [expanded, setExpanded] = useState(inProgress);
  const text = reasoningSummaryText(item);

  useEffect(() => {
    if (!inProgress) setExpanded(false);
  }, [inProgress]);

  if (!text && !inProgress) return null;

  return (
    <div className="mb-2">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className="flex min-h-8 items-center gap-2 py-1.5 text-left text-ui text-muted-foreground hover:text-foreground cursor-pointer"
      >
        {inProgress ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin text-info" />
        ) : (
          <Brain className="h-3.5 w-3.5 text-muted-foreground" />
        )}
        <span className="font-medium">{inProgress ? "正在思考…" : "已思考"}</span>
        <span className="ml-auto">
          {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        </span>
      </button>
      {expanded && text && (
        <div className="max-h-56 overflow-y-auto rounded-md bg-secondary px-3 py-2">
          <MarkdownView content={text} className="pipi-md-compact text-muted-foreground" />
        </div>
      )}
    </div>
  );
}

function ActivityGroupCard({ steps }: { steps: ActivityStep[] }) {
  const allTools = steps.flatMap((s) => s.tools);
  const hasReasoning = steps.some((s) => Boolean(reasoningSummaryText(s.reasoning)));
  const anyRunning = allTools.some((i) => i.status === "in_progress");
  const [expandedToolIds, setExpandedToolIds] = useState<Record<string, boolean>>({});
  const [manualOpen, setManualOpen] = useState<boolean>();

  const completedCount = allTools.filter((i) => i.status === "completed").length;
  const failedCount = allTools.filter((i) => i.status === "failed" && i.pipiclaw_failure).length;

  const groupOpen = manualOpen ?? (anyRunning || failedCount > 0);
  const summaryLabel = (() => {
    if (allTools.length === 0) return "已思考";
    if (anyRunning) return `${hasReasoning ? "已思考 · " : ""}正在执行工具（${completedCount}/${allTools.length}）`;
    return `${hasReasoning ? "已思考 · " : ""}工具调用（${allTools.length} 次${failedCount > 0 ? ` · ${failedCount} 项报错` : ""}）`;
  })();

  return (
    <div className="mb-2">
      <button
        type="button"
        aria-expanded={groupOpen}
        onClick={() => setManualOpen(!groupOpen)}
        className="flex min-h-8 items-center gap-2 py-1.5 text-left text-ui text-muted-foreground hover:text-foreground cursor-pointer"
      >
        {anyRunning ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin text-info" />
        ) : allTools.length > 0 ? (
          <Wrench className="h-3.5 w-3.5 text-muted-foreground" />
        ) : (
          <Brain className="h-3.5 w-3.5 text-muted-foreground" />
        )}
        <span className={failedCount ? "text-destructive" : undefined}>{summaryLabel}</span>
        <span className="ml-auto">
          {groupOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        </span>
      </button>

      {groupOpen && (
        <div className="my-2 divide-y rounded-lg bg-secondary/60">
          {steps.map((step, stepIdx) => {
            const summaryText = reasoningSummaryText(step.reasoning);
            const stepKey = step.reasoning?.id ?? step.tools[0]?.id ?? `step-${stepIdx}`;
            return (
              <div key={stepKey} className="divide-y divide-border/50">
                {summaryText && (
                  <div className="max-h-48 overflow-auto px-3 py-2">
                    <MarkdownView content={summaryText} className="pipi-md-compact text-muted-foreground" />
                  </div>
                )}
                {step.tools.map((tool) => {
                  const open = Boolean(expandedToolIds[tool.id]);
                  const running = tool.status === "in_progress";
                  const hardFail = tool.status === "failed" && Boolean(tool.pipiclaw_failure);
                  const softFail = tool.status === "failed" && !tool.pipiclaw_failure;
                  const summary = summarizeToolCall(tool.name ?? "tool", tool.arguments ?? "{}");

                  return (
                    <div key={tool.id} className="px-3 py-1 text-xs">
                      <button
                        type="button"
                        aria-expanded={open}
                        onClick={() => setExpandedToolIds((prev) => ({ ...prev, [tool.id]: !prev[tool.id] }))}
                        className="flex min-h-8 w-full items-center gap-2 py-1 text-left cursor-pointer"
                      >
                        {running ? (
                          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-info" />
                        ) : hardFail ? (
                          <X className="h-3.5 w-3.5 shrink-0 text-destructive" />
                        ) : softFail ? (
                          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        ) : (
                          <Check className="h-3.5 w-3.5 shrink-0 text-success" />
                        )}
                        <span
                          className={cn(
                            "truncate font-mono text-xs",
                            softFail ? "text-muted-foreground" : "text-foreground/90",
                          )}
                        >
                          {summary}
                        </span>
                        {softFail && (
                          <Badge variant="outline" className="ml-1 text-xs">
                            自纠
                          </Badge>
                        )}
                        <span className="ml-auto text-muted-foreground">
                          {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                        </span>
                      </button>
                      {hardFail && tool.pipiclaw_failure && (
                        <p className="mb-1 pl-5 text-xs text-destructive">{tool.pipiclaw_failure}</p>
                      )}
                      {open && (
                        <div className="mb-1.5 mt-1 space-y-1.5 pl-5">
                          {tool.arguments && tool.arguments !== "{}" && (
                            <div>
                              <div className="mb-0.5 text-xs text-muted-foreground">参数</div>
                              <pre className="max-h-36 overflow-auto rounded-md border border-border bg-secondary/70 p-2 font-mono text-xs">
                                {tool.arguments}
                              </pre>
                            </div>
                          )}
                          {(tool.output || tool.error?.content) && (
                            <div>
                              <div className="mb-0.5 text-xs text-muted-foreground">输出</div>
                              <pre className="max-h-48 overflow-auto rounded-md border border-border bg-secondary/70 p-2 font-mono text-xs whitespace-pre-wrap">
                                {tool.output ?? tool.error?.content}
                              </pre>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function isSafeImageUrl(raw: string | undefined): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  return /^data:image\//i.test(trimmed) || /^blob:/i.test(trimmed) || trimmed.startsWith("/v1/console/");
}

function AttachmentCard({
  attachment,
  desk,
  onZoomImage,
  onPreviewDocument,
}: {
  attachment: PipiclawAttachmentInfo;
  desk: string;
  onZoomImage: (url: string, title: string) => void;
  onPreviewDocument: (scope: "cwd" | "desk", path: string) => void;
}) {
  const isImage = attachment.kind === "image" && attachment.mimeType.startsWith("image/");
  const isMarkdown = /\.md$/i.test(attachment.fileName);
  const rawOpenUrl =
    attachment.relativeSourcePath && attachment.relativeSourcePath.startsWith("desk/")
      ? buildRawFileUrl(desk, "desk", attachment.relativeSourcePath.slice(5))
      : attachment.relativeSourcePath && attachment.relativeSourcePath.startsWith("cwd/")
        ? buildRawFileUrl(desk, "cwd", attachment.relativeSourcePath.slice(4))
        : attachment.url;

  if (isImage && isSafeImageUrl(attachment.url)) {
    return (
      <div className="my-2 inline-block max-w-[min(100%,28rem)] overflow-hidden rounded-lg border border-border bg-card">
        <button
          type="button"
          onClick={() => onZoomImage(attachment.url, attachment.fileName)}
          className="group relative block cursor-zoom-in"
        >
          <img src={attachment.url} alt={attachment.fileName} className="max-h-80 w-auto object-contain bg-secondary/30" />
          <span className="absolute right-2 top-2 rounded-md bg-black/55 p-1 text-white opacity-0 transition-opacity group-hover:opacity-100">
            <Maximize2 className="h-3.5 w-3.5" />
          </span>
        </button>
        <div className="flex items-center justify-between gap-3 border-t border-border px-2.5 py-1.5 text-xs">
          <span className="truncate font-mono text-muted-foreground">{attachment.fileName}</span>
          <a
            href={`${attachment.url}?download=1`}
            download={attachment.fileName}
            className="inline-flex shrink-0 items-center gap-1 text-muted-foreground hover:text-foreground"
          >
            <Download className="h-3 w-3" /> 下载
          </a>
        </div>
      </div>
    );
  }

  return (
    <div className="my-2 flex max-w-md items-center justify-between gap-2 rounded-lg border px-3 py-2.5">
      <div className="flex min-w-0 items-center gap-2.5">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-secondary text-muted-foreground">
          {isMarkdown ? <FileText className="h-4 w-4" /> : <FileCode2 className="h-4 w-4" />}
        </div>
        <div className="min-w-0">
          <div className="truncate text-ui font-medium text-foreground">{attachment.fileName}</div>
          <div className="text-xs text-muted-foreground">{formatBytes(attachment.bytes)}</div>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {isMarkdown && attachment.relativeSourcePath && (
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              const isDesk = attachment.relativeSourcePath!.startsWith("desk/");
              onPreviewDocument(isDesk ? "desk" : "cwd", attachment.relativeSourcePath!.slice(isDesk ? 5 : 4));
            }}
          >
            预览
          </Button>
        )}
        {isMarkdown && (
          <Button size="icon" variant="ghost" asChild>
            <a
              href={rawOpenUrl}
              target="_blank"
              rel="noopener noreferrer"
              title="在新标签打开原文件"
            >
              <ExternalLink className="size-4" />
            </a>
          </Button>
        )}
        <Button size="icon" variant="ghost" asChild>
          <a title="下载文件" href={`${attachment.url}?download=1`} download={attachment.fileName}>
            <Download className="h-3.5 w-3.5" />
          </a>
        </Button>
      </div>
    </div>
  );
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

            // Assistant text (final_answer or commentary)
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
