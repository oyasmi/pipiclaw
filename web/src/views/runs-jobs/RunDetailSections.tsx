import {
  Activity,
  Check,
  Copy,
  Download,
  ExternalLink,
  FileCode2,
  FolderOpen,
  GitBranch,
  Terminal,
  Wrench,
} from "lucide-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { MarkdownView } from "@/components/chat/MarkdownView";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatDurationZh } from "@/lib/labels";
import type { RunDetailResponse, RunTextPreview } from "@/lib/review-types";
import { cn, formatBytes, formatRelativeTimeZh } from "@/lib/utils";

const ARTIFACT_LABELS_ZH: Record<string, string> = {
  "prompt.txt": "任务输入",
  "system-prompt.txt": "角色指令",
  "output.md": "最终产出",
  "stderr.log": "错误日志",
  "events.jsonl": "事件流轨迹",
  "session.jsonl": "内部会话记录",
};

function canPreviewArtifactInDock(name: string, bytes: number): boolean {
  if (bytes > 512 * 1024) return false;
  return /\.(?:md|txt|log|json)$/i.test(name);
}

export function TextPreviewSection({
  title,
  fileLabel,
  preview,
  defaultRenderMode = "rendered",
  allowRendered = true,
  emptyText,
  extraAction,
  testId,
}: {
  title: string;
  fileLabel?: string;
  preview?: RunTextPreview;
  defaultRenderMode?: "rendered" | "raw";
  allowRendered?: boolean;
  emptyText: string;
  extraAction?: React.ReactNode;
  testId?: string;
}) {
  const [renderMode, setRenderMode] = useState<"rendered" | "raw">(allowRendered ? defaultRenderMode : "raw");
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    if (!preview?.text) return;
    void navigator.clipboard.writeText(preview.text).then(() => {
      setCopied(true);
      toast.success(`已复制${title}`);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <section data-testid={testId} className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <h3 className="text-xs font-medium text-foreground">{title}</h3>
          {fileLabel && (
            <Badge variant="outline" className="font-mono text-[11px]">
              {fileLabel}
            </Badge>
          )}
          {preview && (
            <span className="font-mono text-xs text-muted-foreground tabular-nums">
              {formatBytes(preview.totalBytes)}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {allowRendered && preview?.text && (
            <div className="inline-flex rounded-md border border-border bg-secondary/50 p-0.5 text-xs">
              <button
                type="button"
                onClick={() => setRenderMode("rendered")}
                className={cn(
                  "rounded-sm px-2 py-0.5 cursor-pointer",
                  renderMode === "rendered" ? "bg-card text-foreground font-medium" : "text-muted-foreground",
                )}
              >
                渲染
              </button>
              <button
                type="button"
                onClick={() => setRenderMode("raw")}
                className={cn(
                  "rounded-sm px-2 py-0.5 cursor-pointer",
                  renderMode === "raw" ? "bg-card text-foreground font-medium" : "text-muted-foreground",
                )}
              >
                原文
              </button>
            </div>
          )}
          {preview?.text && (
            <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={handleCopy} title={`复制${title}`}>
              {copied ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
            </Button>
          )}
          {preview?.rawUrl && (
            <Button size="sm" variant="outline" className="h-7 text-xs" asChild>
              <a href={preview.rawUrl} target="_blank" rel="noopener noreferrer">
                <ExternalLink className="h-3 w-3" /> 原文件
              </a>
            </Button>
          )}
          {extraAction}
        </div>
      </div>

      {preview?.truncated && (
        <div className="rounded-md border border-border bg-secondary/40 px-2.5 py-1.5 text-xs text-muted-foreground">
          内容较大（共 {formatBytes(preview.totalBytes)}），当前仅预览{preview.fromTail ? "末尾" : "前"}{" "}
          {formatBytes(new TextEncoder().encode(preview.text).length)}。
          {preview.rawUrl && "可点击「原文件」查看完整内容。"}
        </div>
      )}

      {!preview?.text ? (
        <div className="rounded-lg border border-dashed border-border px-3 py-5 text-center text-xs text-muted-foreground">
          {emptyText}
        </div>
      ) : allowRendered && renderMode === "rendered" ? (
        <div className="max-h-[520px] overflow-auto rounded-lg border border-border/70 bg-secondary/30 p-3.5">
          <MarkdownView content={preview.text} className="pipi-md-compact" />
        </div>
      ) : (
        <pre className="max-h-[520px] overflow-auto rounded-lg border border-border/70 bg-secondary/45 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words">
          {preview.text}
        </pre>
      )}
    </section>
  );
}

export function RunLiveProgressSection({ detail }: { detail: RunDetailResponse }) {
  return (
    <section
      data-testid="run-live-progress"
      className="rounded-lg border border-border bg-secondary/30 p-3.5 space-y-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
          <Activity className="h-3.5 w-3.5 text-sky-500 animate-pulse" />
          <span>正在执行中（最终产出将在完成后写入 output.md）</span>
        </div>
        {detail.lastOutputAt && (
          <span className="text-xs text-muted-foreground tabular-nums">
            最近输出：{formatRelativeTimeZh(Math.floor(detail.lastOutputAt / 1000))}
          </span>
        )}
      </div>

      {detail.run.latestProgressNote && (
        <div className="rounded-md bg-card px-2.5 py-2 text-xs text-foreground">
          <span className="text-muted-foreground">阶段汇报：</span>
          {detail.run.latestProgressNote.summary}
        </div>
      )}

      {detail.recentActivity && detail.recentActivity.length > 0 ? (
        <div className="space-y-1.5">
          <div className="text-xs text-muted-foreground">近期活动步骤</div>
          <ol className="space-y-1 text-xs font-mono">
            {detail.recentActivity.map((step, idx) => {
              const isLatest = idx === detail.recentActivity!.length - 1;
              return (
                <li
                  key={`${idx}-${step}`}
                  className={cn(
                    "flex items-start gap-2 rounded px-2 py-1",
                    isLatest ? "bg-card text-foreground font-medium" : "text-muted-foreground",
                  )}
                >
                  <span className="shrink-0 tabular-nums opacity-60">{idx + 1}.</span>
                  <span className="break-all">{step}</span>
                </li>
              );
            })}
          </ol>
        </div>
      ) : (
        <div className="text-xs text-muted-foreground">
          暂未解析到新的工具步骤，页面将自动刷新；也可以点击「右侧日志」查看底层流输出。
        </div>
      )}
    </section>
  );
}

export function RunArtifactsSection({
  detail,
  onPreviewArtifact,
  canOpenDockPreview,
}: {
  detail: RunDetailResponse;
  onPreviewArtifact: (name: string) => void;
  canOpenDockPreview: boolean;
}) {
  const hasWorkspaceChanges = Boolean(detail.workspaceSummary || detail.run.worktree);
  return (
    <div className="space-y-5">
      {hasWorkspaceChanges && (
        <section className="space-y-2.5">
          <h3 className="text-xs font-medium text-foreground">工作区与代码变更</h3>
          {detail.run.worktree && (
            <div className="rounded-lg border border-border bg-secondary/30 p-3 text-xs space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <GitBranch className="h-3.5 w-3.5 text-muted-foreground" />
                <span className="font-mono font-medium text-foreground">
                  {detail.run.worktree.branch ?? "detached HEAD"}
                </span>
                <Badge variant="outline" className="font-mono text-[11px]">
                  {detail.run.worktree.baseHead.slice(0, 8)} → {detail.run.worktree.headSha.slice(0, 8)}
                </Badge>
                {detail.run.worktree.dirty && <Badge variant="warning">含未提交改动</Badge>}
                {detail.run.worktree.cleaned && <Badge variant="secondary">已回收</Badge>}
              </div>
              <div className="font-mono text-[11px] text-muted-foreground break-all">
                路径：{detail.run.worktree.path}
              </div>
              {detail.run.worktree.changedFiles.length > 0 && (
                <div className="space-y-1 pt-1">
                  <div className="text-muted-foreground">变更文件（{detail.run.worktree.changedFiles.length}）</div>
                  <ul className="max-h-48 overflow-auto rounded bg-card p-2 font-mono text-[11px] space-y-0.5">
                    {detail.run.worktree.changedFiles.map((file) => (
                      <li key={file} className="break-all text-foreground">
                        {file}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}

          {detail.workspaceSummary && (
            <div className="space-y-1">
              <div className="text-xs text-muted-foreground">写操作变更摘要</div>
              <pre className="max-h-60 overflow-auto rounded-lg border border-border/70 bg-secondary/45 p-3 font-mono text-xs whitespace-pre-wrap break-words">
                {detail.workspaceSummary}
              </pre>
            </div>
          )}
        </section>
      )}

      <section className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-medium text-foreground">产物文件清单</h3>
          <span className="text-xs text-muted-foreground">{detail.artifacts.length} 个文件</span>
        </div>
        {detail.artifacts.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border py-6 text-center text-xs text-muted-foreground">
            暂无落盘产物文件（可能尚未生成或已自动清理）。
          </div>
        ) : (
          <div className="divide-y divide-border rounded-lg border border-border bg-card">
            {detail.artifacts.map((art) => {
              const zhLabel = ARTIFACT_LABELS_ZH[art.name];
              const previewable =
                canPreviewArtifactInDock(art.name, art.bytes) &&
                (canOpenDockPreview || art.name === "output.md" || art.name === "stderr.log");
              return (
                <div key={art.name} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
                  <div className="flex min-w-0 items-center gap-2">
                    <FileCode2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    <span className="font-mono font-medium text-foreground truncate">{art.name}</span>
                    {zhLabel && <Badge variant="secondary">{zhLabel}</Badge>}
                    <span className="font-mono text-muted-foreground tabular-nums">{formatBytes(art.bytes)}</span>
                  </div>
                  <div className="flex items-center gap-1">
                    {previewable && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-7 px-2 text-xs"
                        onClick={() => onPreviewArtifact(art.name)}
                      >
                        预览
                      </Button>
                    )}
                    {art.rawUrl && (
                      <>
                        <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" asChild>
                          <a href={art.rawUrl} target="_blank" rel="noopener noreferrer">
                            <ExternalLink className="h-3 w-3" /> 打开
                          </a>
                        </Button>
                        <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" asChild>
                          <a href={`${art.rawUrl}?download=1`} download={art.name} aria-label={`下载 ${art.name}`}>
                            <Download className="h-3 w-3" />
                          </a>
                        </Button>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}

export function RunEnvironmentSection({ detail }: { detail: RunDetailResponse }) {
  const [copiedArgv, setCopiedArgv] = useState(false);

  const argvText = useMemo(() => {
    if (!detail.argv || detail.argv.length === 0) return "";
    return detail.argv.map((token) => (/[\s"'\\$`]/.test(token) ? JSON.stringify(token) : token)).join(" ");
  }, [detail.argv]);

  return (
    <div className="space-y-5">
      <section className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 text-xs">
        <div className="rounded-lg border border-border/70 bg-secondary/25 p-2.5 space-y-0.5">
          <div className="text-muted-foreground">运行方式</div>
          <div className="font-medium text-foreground">
            {detail.run.runtime === "internal" ? "内部子代理" : `外部 CLI（${detail.run.harness ?? "未知"}）`} ·{" "}
            {detail.run.source === "predefined" ? "预定义角色" : "内联角色"}
          </div>
        </div>
        <div className="rounded-lg border border-border/70 bg-secondary/25 p-2.5 space-y-0.5">
          <div className="text-muted-foreground">用途与读写权限</div>
          <div className="font-medium text-foreground">
            {detail.run.purpose === "verify" ? "验证（verify）" : "执行（work）"} ·{" "}
            {detail.mutates === "write" ? "可写（write）" : detail.mutates === "read" ? "只读（read）" : "默认"}
          </div>
        </div>
        <div className="rounded-lg border border-border/70 bg-secondary/25 p-2.5 space-y-0.5">
          <div className="text-muted-foreground">模型与超时预算</div>
          <div className="font-mono text-foreground">
            {detail.run.model ?? "由 CLI 决定"}
            {detail.maxWallTimeSec !== undefined ? ` · 上限 ${formatDurationZh(detail.maxWallTimeSec * 1000)}` : ""}
          </div>
        </div>
        <div className="rounded-lg border border-border/70 bg-secondary/25 p-2.5 space-y-0.5">
          <div className="text-muted-foreground">会话与续接</div>
          <div className="font-mono text-foreground break-all">
            {detail.sessionId ?? "无独立会话 ID"}
            {detail.resumable !== undefined ? `（${detail.resumable ? "可续接" : "不可续接"}）` : ""}
          </div>
        </div>
        {(detail.cliVersion || detail.parserVersion !== undefined) && (
          <div className="rounded-lg border border-border/70 bg-secondary/25 p-2.5 space-y-0.5">
            <div className="text-muted-foreground">CLI 与适配器版本</div>
            <div className="font-mono text-foreground">
              {detail.cliVersion ?? "未知 CLI 版本"}
              {detail.parserVersion !== undefined ? ` · parser v${detail.parserVersion}` : ""}
            </div>
          </div>
        )}
        <div className="rounded-lg border border-border/70 bg-secondary/25 p-2.5 space-y-0.5">
          <div className="text-muted-foreground">发起频道</div>
          <div className="font-mono text-foreground break-all">{detail.run.channelId}</div>
        </div>
        <div className="rounded-lg border border-border/70 bg-secondary/25 p-2.5 space-y-0.5 sm:col-span-2">
          <div className="inline-flex items-center gap-1 text-muted-foreground">
            <FolderOpen className="h-3 w-3" /> 工作目录
          </div>
          <div className="font-mono text-foreground break-all">{detail.workingDirectory}</div>
        </div>
        <div className="rounded-lg border border-border/70 bg-secondary/25 p-2.5 space-y-0.5 sm:col-span-2">
          <div className="inline-flex items-center gap-1 text-muted-foreground">
            <FolderOpen className="h-3 w-3" /> 产物目录
          </div>
          <div className="font-mono text-foreground break-all">{detail.artifactDir}</div>
        </div>
      </section>

      {detail.tools.length > 0 && (
        <section className="space-y-2">
          <div className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
            <Wrench className="h-3.5 w-3.5 text-muted-foreground" />
            <span>授权工具（{detail.tools.length}）</span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {detail.tools.map((tool) => (
              <Badge key={tool} variant="outline" className="font-mono text-xs">
                {tool}
              </Badge>
            ))}
          </div>
        </section>
      )}

      {argvText && (
        <section className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
              <Terminal className="h-3.5 w-3.5 text-muted-foreground" />
              <span>实际启动命令</span>
            </div>
            <Button
              size="sm"
              variant="ghost"
              className="h-7 px-2 text-xs"
              onClick={() => {
                void navigator.clipboard.writeText(argvText).then(() => {
                  setCopiedArgv(true);
                  toast.success("已复制启动命令");
                  setTimeout(() => setCopiedArgv(false), 1200);
                });
              }}
            >
              {copiedArgv ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
            </Button>
          </div>
          <pre className="overflow-auto rounded-lg border border-border/70 bg-secondary/45 p-3 font-mono text-xs whitespace-pre-wrap break-all">
            {argvText}
          </pre>
        </section>
      )}
    </div>
  );
}
