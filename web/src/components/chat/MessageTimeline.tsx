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
  Info,
  Loader2,
  Maximize2,
  Terminal,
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
  onPreviewDocument: (scope: "cwd" | "desk", path: string) => void;
  onQuickPrompt?: (text: string) => void;
}

type RenderBlock =
  | { kind: "user"; item: WireConversationItem }
  | { kind: "reasoning"; item: WireConversationItem }
  | { kind: "tools"; items: WireConversationItem[] }
  | { kind: "attachment"; item: WireConversationItem; attachment: PipiclawAttachmentInfo }
  | { kind: "assistant_text"; item: WireConversationItem };

function groupItems(items: WireConversationItem[]): RenderBlock[] {
  const blocks: RenderBlock[] = [];
  for (const item of items) {
    if (item.type === "message" && item.role === "user") {
      blocks.push({ kind: "user", item });
    } else if (item.type === "reasoning") {
      blocks.push({ kind: "reasoning", item });
    } else if (item.type === "mcp_call") {
      const prev = blocks.at(-1);
      if (prev && prev.kind === "tools") {
        prev.items.push(item);
      } else {
        blocks.push({ kind: "tools", items: [item] });
      }
    } else if (item.type === "message" && item.pipiclaw_attachment) {
      blocks.push({ kind: "attachment", item, attachment: item.pipiclaw_attachment });
    } else if (item.type === "message") {
      blocks.push({ kind: "assistant_text", item });
    }
  }
  return blocks;
}

function ReasoningBlock({ item }: { item: WireConversationItem }) {
  const inProgress = item.status === "in_progress";
  const [expanded, setExpanded] = useState(inProgress);
  const text = (item.summary ?? []).map((s) => s.text).join("\n").trim();

  useEffect(() => {
    if (!inProgress) setExpanded(false);
  }, [inProgress]);

  if (!text && !inProgress) return null;

  return (
    <div className="my-1.5 rounded-lg border border-border bg-secondary/45">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-muted-foreground hover:text-foreground cursor-pointer"
      >
        {inProgress ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-500" />
        ) : (
          <Brain className="h-3.5 w-3.5 text-muted-foreground" />
        )}
        <span className="font-medium">{inProgress ? "正在思考…" : "已思考过程"}</span>
        <span className="ml-auto">
          {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        </span>
      </button>
      {expanded && text && (
        <div className="max-h-48 overflow-y-auto border-t border-border px-3 py-2 text-xs leading-relaxed text-muted-foreground whitespace-pre-wrap">
          {text}
        </div>
      )}
    </div>
  );
}

function ToolCallGroupCard({ items }: { items: WireConversationItem[] }) {
  const anyRunning = items.some((i) => i.status === "in_progress");
  const [groupOpen, setGroupOpen] = useState(anyRunning || items.length <= 2);
  const [expandedToolIds, setExpandedToolIds] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (anyRunning) setGroupOpen(true);
  }, [anyRunning]);

  const completedCount = items.filter((i) => i.status === "completed").length;
  const failedCount = items.filter((i) => i.status === "failed" && i.pipiclaw_failure).length;

  return (
    <div className="my-2 rounded-lg border border-border bg-card/75">
      <button
        type="button"
        onClick={() => setGroupOpen((v) => !v)}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-muted-foreground hover:text-foreground cursor-pointer"
      >
        {anyRunning ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-500" />
        ) : (
          <Wrench className="h-3.5 w-3.5 text-muted-foreground" />
        )}
        <span className="font-medium text-foreground/90">
          {anyRunning
            ? `正在执行工具（${completedCount}/${items.length}）`
            : `工具调用（${items.length} 次${failedCount > 0 ? ` · ${failedCount} 项报错` : ""}）`}
        </span>
        <span className="ml-auto">
          {groupOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        </span>
      </button>

      {groupOpen && (
        <div className="divide-y divide-border border-t border-border">
          {items.map((tool) => {
            const open = Boolean(expandedToolIds[tool.id]);
            const running = tool.status === "in_progress";
            const hardFail = tool.status === "failed" && Boolean(tool.pipiclaw_failure);
            const softFail = tool.status === "failed" && !tool.pipiclaw_failure;
            const summary = summarizeToolCall(tool.name ?? "tool", tool.arguments ?? "{}");

            return (
              <div key={tool.id} className="px-3 py-1.5 text-xs">
                <button
                  type="button"
                  onClick={() => setExpandedToolIds((prev) => ({ ...prev, [tool.id]: !prev[tool.id] }))}
                  className="flex w-full items-center gap-2 text-left cursor-pointer"
                >
                  {running ? (
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-blue-500" />
                  ) : hardFail ? (
                    <X className="h-3.5 w-3.5 shrink-0 text-destructive" />
                  ) : softFail ? (
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  ) : (
                    <Check className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                  )}
                  <span className={cn("truncate font-mono text-[12px]", softFail ? "text-muted-foreground" : "text-foreground/90")}>
                    {summary}
                  </span>
                  {softFail && <Badge variant="outline" className="ml-1 text-[10px]">自纠</Badge>}
                  <span className="ml-auto text-muted-foreground">
                    {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                  </span>
                </button>
                {hardFail && tool.pipiclaw_failure && (
                  <p className="mt-1 pl-5 text-[11.5px] text-destructive">{tool.pipiclaw_failure}</p>
                )}
                {open && (
                  <div className="mt-2 space-y-1.5 pl-5">
                    {tool.arguments && tool.arguments !== "{}" && (
                      <div>
                        <div className="mb-0.5 text-[10.5px] text-muted-foreground">参数</div>
                        <pre className="max-h-36 overflow-auto rounded-md border border-border bg-secondary/70 p-2 font-mono text-[11px]">
                          {tool.arguments}
                        </pre>
                      </div>
                    )}
                    {(tool.output || tool.error?.content) && (
                      <div>
                        <div className="mb-0.5 text-[10.5px] text-muted-foreground">输出</div>
                        <pre className="max-h-48 overflow-auto rounded-md border border-border bg-secondary/70 p-2 font-mono text-[11px] whitespace-pre-wrap">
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
      )}
    </div>
  );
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

  if (isImage) {
    return (
      <div className="my-2 inline-block max-w-md overflow-hidden rounded-lg border border-border bg-card">
        <button
          type="button"
          onClick={() => onZoomImage(attachment.url, attachment.fileName)}
          className="group relative block cursor-zoom-in"
        >
          <img
            src={attachment.url}
            alt={attachment.fileName}
            className="max-h-80 w-auto object-contain bg-secondary/30"
          />
          <span className="absolute right-2 top-2 rounded-md bg-black/55 p-1 text-white opacity-0 transition-opacity group-hover:opacity-100">
            <Maximize2 className="h-3.5 w-3.5" />
          </span>
        </button>
        <div className="flex items-center justify-between gap-3 border-t border-border px-2.5 py-1.5 text-[11.5px]">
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
    <div className="my-2 flex items-center justify-between gap-3 rounded-lg border border-border bg-card px-3 py-2.5">
      <div className="flex min-w-0 items-center gap-2.5">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-secondary text-muted-foreground">
          {isMarkdown ? <FileText className="h-4 w-4" /> : <FileCode2 className="h-4 w-4" />}
        </div>
        <div className="min-w-0">
          <div className="truncate text-[13px] font-medium text-foreground">{attachment.fileName}</div>
          <div className="text-[11px] text-muted-foreground">{formatBytes(attachment.bytes)}</div>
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
          <Button size="sm" variant="outline" asChild>
            <a href={rawOpenUrl} target="_blank" rel="noopener noreferrer" title="在新标签打开原文件（供 PipiView 接管排版）">
              <ExternalLink className="h-3 w-3" /> PipiView / 原文件
            </a>
          </Button>
        )}
        <Button size="sm" variant="ghost" asChild>
          <a href={`${attachment.url}?download=1`} download={attachment.fileName}>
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
  onPreviewDocument,
  onQuickPrompt,
}: MessageTimelineProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const [lightbox, setLightbox] = useState<{ url: string; title: string } | null>(null);

  const blocks = useMemo(() => groupItems(items), [items]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = distance < 80;
  };

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !stickToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [blocks, streaming]);

  if (loading) {
    return (
      <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" /> 正在加载对话历史…
      </div>
    );
  }

  if (blocks.length === 0) {
    const prompts = [
      "查看当前工位的代码目录结构和最近修改",
      "用 /status 查看当前模型、上下文和后台任务概览",
      "帮我检查一下当前仓库的测试和构建状态",
    ];
    return (
      <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
        <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-xl border border-border bg-card shadow-xs">
          <Terminal className="h-5 w-5 text-foreground" />
        </div>
        <h2 className="text-[16px] font-medium text-foreground">在工位「{desk}」开始对话</h2>
        <p className="mt-1 max-w-md text-xs text-muted-foreground">
          支持多模态拖拽发图、实时工具过程流、忙时随时插话引导（Steer），以及 `/` 斜杠命令面板。
        </p>
        {onQuickPrompt && (
          <div className="mt-5 flex flex-wrap justify-center gap-2 max-w-xl">
            {prompts.map((sample) => (
              <button
                key={sample}
                type="button"
                onClick={() => onQuickPrompt(sample)}
                className="rounded-lg border border-border bg-card px-3 py-2 text-xs text-foreground transition-colors hover:bg-accent cursor-pointer"
              >
                {sample}
              </button>
            ))}
          </div>
        )}
      </div>
    );
  }

  return (
    <>
      <div ref={scrollRef} onScroll={handleScroll} className="flex-1 overflow-y-auto px-4 py-5">
        <div className="mx-auto max-w-[820px] space-y-4">
          {blocks.map((block) => {
            if (block.kind === "user") {
              const parts = block.item.content ?? [];
              const textParts = parts
                .filter((p) => p.type === "input_text" && p.text)
                .map((p) => p.text!)
                .join("\n");
              const imageParts = parts.filter((p) => p.type === "input_image" && p.image_url);
              const fileParts = parts.filter((p) => p.type === "input_file" && p.filename);

              return (
                <div key={block.item.id} className="flex justify-end">
                  <div className="max-w-[82%] space-y-2 rounded-2xl border border-border bg-secondary/90 px-4 py-2.5 text-foreground">
                    {imageParts.length > 0 && (
                      <div className="flex flex-wrap gap-2">
                        {imageParts.map((img, idx) => (
                          <button
                            key={idx}
                            type="button"
                            onClick={() => setLightbox({ url: img.image_url!, title: "上传图片" })}
                            className="overflow-hidden rounded-lg border border-border cursor-zoom-in"
                          >
                            <img src={img.image_url} alt="上传图片" className="max-h-48 max-w-xs object-cover" />
                          </button>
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
                    {textParts && <div className="whitespace-pre-wrap text-[14px] leading-relaxed">{textParts}</div>}
                  </div>
                </div>
              );
            }

            if (block.kind === "reasoning") {
              return <ReasoningBlock key={block.item.id} item={block.item} />;
            }

            if (block.kind === "tools") {
              return <ToolCallGroupCard key={block.items[0]!.id} items={block.items} />;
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
                        className="inline-flex items-center overflow-hidden rounded-md border border-border bg-card text-[11.5px]"
                      >
                        <button
                          type="button"
                          onClick={() => onPreviewDocument("cwd", mdPath)}
                          className="inline-flex items-center gap-1.5 px-2 py-1 text-foreground hover:bg-accent cursor-pointer"
                          title="在右侧预览此 Markdown 文档"
                        >
                          <FileText className="h-3 w-3 text-muted-foreground" />
                          <span className="max-w-[220px] truncate font-mono">{mdPath}</span>
                        </button>
                        <a
                          href={buildRawFileUrl(desk, "cwd", mdPath)}
                          target="_blank"
                          rel="noopener noreferrer"
                          title="在新标签打开原文件（PipiView）"
                          className="border-l border-border px-1.5 py-1 text-muted-foreground hover:bg-accent hover:text-foreground"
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
              <span className="h-2 w-2 animate-pulse rounded-full bg-blue-500" />
              <span>助手正在处理…</span>
            </div>
          )}
        </div>
      </div>

      {/* Image Lightbox */}
      {lightbox && (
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
