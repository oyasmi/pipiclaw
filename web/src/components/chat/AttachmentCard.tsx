import { Download, ExternalLink, FileCode2, FileText, Maximize2 } from "lucide-react";
import { memo } from "react";
import { Button } from "@/components/ui/button";
import { buildRawFileUrl } from "@/lib/api-client";
import { resolveAppUrl } from "@/lib/app-url";
import type { PipiclawAttachmentInfo } from "@/lib/types";
import { formatBytes } from "@/lib/utils";

export function isSafeImageUrl(raw: string | undefined): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  return (
    /^data:image\//i.test(trimmed) ||
    /^blob:/i.test(trimmed) ||
    trimmed.startsWith("/v1/console/") ||
    trimmed.includes("/v1/console/media/") ||
    trimmed.includes("/v1/console/desks/")
  );
}

export const AttachmentCard = memo(function AttachmentCard({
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
  const attachmentUrl = resolveAppUrl(attachment.url);
  const rawOpenUrl = attachment.relativeSourcePath?.startsWith("desk/")
    ? buildRawFileUrl(desk, "desk", attachment.relativeSourcePath.slice(5))
    : attachment.relativeSourcePath?.startsWith("cwd/")
      ? buildRawFileUrl(desk, "cwd", attachment.relativeSourcePath.slice(4))
      : attachmentUrl;

  if (isImage && isSafeImageUrl(attachmentUrl)) {
    return (
      <div className="my-2 inline-block max-w-[min(100%,28rem)] overflow-hidden rounded-lg border border-border bg-card">
        <button
          type="button"
          onClick={() => onZoomImage(attachmentUrl, attachment.fileName)}
          className="group relative block cursor-zoom-in"
        >
          <img
            src={attachmentUrl}
            alt={attachment.fileName}
            className="max-h-80 w-auto object-contain bg-secondary/30"
          />
          <span className="absolute right-2 top-2 rounded-md bg-black/55 p-1 text-white opacity-0 transition-opacity group-hover:opacity-100">
            <Maximize2 className="h-3.5 w-3.5" />
          </span>
        </button>
        <div className="flex items-center justify-between gap-3 border-t border-border px-2.5 py-1.5 text-xs">
          <span className="truncate font-mono text-muted-foreground">{attachment.fileName}</span>
          <a
            href={`${attachmentUrl}?download=1`}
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
            <a href={rawOpenUrl} target="_blank" rel="noopener noreferrer" title="在新标签打开原文件">
              <ExternalLink className="size-4" />
            </a>
          </Button>
        )}
        <Button size="icon" variant="ghost" asChild>
          <a title="下载文件" href={`${attachmentUrl}?download=1`} download={attachment.fileName}>
            <Download className="h-3.5 w-3.5" />
          </a>
        </Button>
      </div>
    </div>
  );
});
