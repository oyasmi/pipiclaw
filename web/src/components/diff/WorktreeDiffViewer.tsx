import {
  AlertTriangle,
  Check,
  Columns2,
  Copy,
  FileCode2,
  GitBranch,
  Loader2,
  RefreshCw,
  Rows3,
  Search,
  Terminal,
  WrapText,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api-client";
import type {
  DiffFilePatch,
  DiffFileStatus,
  DiffHunk,
  DiffHunkLine,
  DiffResultResponse,
  TaskWorktreeRef,
} from "@/lib/review-types";
import { cn, formatBytes } from "@/lib/utils";

export interface SideBySideRow {
  left?: DiffHunkLine;
  right?: DiffHunkLine;
}

/** Pair consecutive deletions and additions in a hunk for clean Side-by-Side rendering. */
export function buildSideBySideRows(hunk: DiffHunk): SideBySideRow[] {
  const rows: SideBySideRow[] = [];
  let i = 0;
  while (i < hunk.lines.length) {
    const line = hunk.lines[i]!;
    if (line.type === "context") {
      rows.push({ left: line, right: line });
      i++;
      continue;
    }
    const dels: DiffHunkLine[] = [];
    const adds: DiffHunkLine[] = [];
    while (i < hunk.lines.length && hunk.lines[i]!.type === "del") {
      dels.push(hunk.lines[i]!);
      i++;
    }
    while (i < hunk.lines.length && hunk.lines[i]!.type === "add") {
      adds.push(hunk.lines[i]!);
      i++;
    }
    const maxLen = Math.max(dels.length, adds.length);
    for (let k = 0; k < maxLen; k++) {
      rows.push({ left: dels[k], right: adds[k] });
    }
  }
  return rows;
}

function statusBadgeMeta(status: DiffFileStatus): { label: string; cls: string } {
  switch (status) {
    case "A":
      return { label: "A", cls: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300" };
    case "D":
      return { label: "D", cls: "bg-rose-500/15 text-rose-700 dark:text-rose-300" };
    case "R":
    case "C":
      return { label: status, cls: "bg-blue-500/15 text-blue-700 dark:text-blue-300" };
    case "?":
      return { label: "?", cls: "bg-amber-500/15 text-amber-700 dark:text-amber-300" };
    default:
      return { label: "M", cls: "bg-sky-500/15 text-sky-700 dark:text-sky-300" };
  }
}

interface DiffPatchBodyProps {
  patch: DiffFilePatch;
  viewMode: "unified" | "split";
  wrapLines: boolean;
  hostDiffCmd: string;
}

export function DiffPatchBody({ patch, viewMode, wrapLines, hostDiffCmd }: DiffPatchBodyProps) {
  if (patch.binary) {
    return (
      <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border bg-secondary/25 px-6 py-12 text-center text-xs text-muted-foreground">
        <FileCode2 className="h-6 w-6 opacity-60" />
        <p className="font-medium text-foreground">二进制文件，不支持文本差异预览</p>
        {patch.byteLength > 0 && <p>文件大小：{formatBytes(patch.byteLength)}</p>}
        <code className="mt-1 rounded bg-secondary px-2 py-1 font-mono text-xs">{hostDiffCmd}</code>
      </div>
    );
  }

  if (patch.truncated) {
    return (
      <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-amber-500/35 bg-amber-500/8 px-6 py-10 text-center text-xs">
        <AlertTriangle className="h-5 w-5 text-amber-600 dark:text-amber-400" />
        <p className="font-medium text-foreground">差异内容过大，已触发浏览器保护截断</p>
        <p className="text-muted-foreground">
          {patch.truncatedReason ?? "超过 5,000 行或 1 MiB 预览上限，请在宿主机终端查看完整差异。"}
        </p>
        <code className="mt-1 max-w-full overflow-x-auto rounded bg-card px-2.5 py-1.5 font-mono text-xs border border-border">
          {hostDiffCmd}
        </code>
      </div>
    );
  }

  if (patch.hunks.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-border py-10 text-center text-xs text-muted-foreground">
        该文件没有文本行差异（仅权限变更或空文件）。
      </div>
    );
  }

  const wrapCls = wrapLines ? "whitespace-pre-wrap break-all" : "whitespace-pre";

  if (viewMode === "split") {
    return (
      <div className="overflow-hidden rounded-lg border border-border bg-background font-mono text-ui leading-5">
        {patch.hunks.map((hunk, hunkIdx) => {
          const rows = buildSideBySideRows(hunk);
          return (
            <div key={`${hunk.header}-${hunkIdx}`} className="border-b border-border last:border-b-0">
              <div className="border-b border-border bg-secondary/55 px-3 py-1 text-xs text-muted-foreground">
                {hunk.header}
              </div>
              {wrapLines ? (
                <table className="w-full table-fixed border-collapse">
                  <tbody>
                    {rows.map((row, rowIdx) => (
                      <tr key={rowIdx} className="border-b border-border/35 last:border-b-0">
                        <td
                          className={cn(
                            "w-10 select-none border-r border-border/60 px-1.5 text-right text-xs tabular-nums text-muted-foreground",
                            row.left?.type === "del" && "bg-rose-500/12",
                          )}
                        >
                          {row.left?.oldLine ?? ""}
                        </td>
                        <td
                          className={cn(
                            "w-[calc(50%-2.5rem)] overflow-hidden border-r border-border px-2 align-top",
                            wrapCls,
                            row.left?.type === "del"
                              ? "bg-rose-500/12 text-rose-900 dark:text-rose-200"
                              : "text-foreground",
                          )}
                        >
                          {row.left ? (
                            <>
                              <span className="mr-1.5 select-none opacity-70">
                                {row.left.type === "del" ? "-" : " "}
                              </span>
                              {row.left.content}
                            </>
                          ) : (
                            "\u00a0"
                          )}
                        </td>
                        <td
                          className={cn(
                            "w-10 select-none border-r border-border/60 px-1.5 text-right text-xs tabular-nums text-muted-foreground",
                            row.right?.type === "add" && "bg-emerald-500/12",
                          )}
                        >
                          {row.right?.newLine ?? ""}
                        </td>
                        <td
                          className={cn(
                            "w-[calc(50%-2.5rem)] overflow-hidden px-2 align-top",
                            wrapCls,
                            row.right?.type === "add"
                              ? "bg-emerald-500/12 text-emerald-900 dark:text-emerald-200"
                              : "text-foreground",
                          )}
                        >
                          {row.right ? (
                            <>
                              <span className="mr-1.5 select-none opacity-70">
                                {row.right.type === "add" ? "+" : " "}
                              </span>
                              {row.right.content}
                            </>
                          ) : (
                            "\u00a0"
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <div className="grid grid-cols-2 divide-x divide-border">
                  <div className="min-w-0 overflow-x-auto">
                    <table className="w-full border-collapse">
                      <tbody>
                        {rows.map((row, rowIdx) => (
                          <tr key={rowIdx} className="border-b border-border/35 last:border-b-0">
                            <td
                              className={cn(
                                "w-10 min-w-10 select-none border-r border-border/60 px-1.5 text-right text-xs tabular-nums text-muted-foreground",
                                row.left?.type === "del" && "bg-rose-500/12",
                              )}
                            >
                              {row.left?.oldLine ?? "\u00a0"}
                            </td>
                            <td
                              className={cn(
                                "px-2 align-top whitespace-pre",
                                row.left?.type === "del"
                                  ? "bg-rose-500/12 text-rose-900 dark:text-rose-200"
                                  : "text-foreground",
                              )}
                            >
                              {row.left ? (
                                <>
                                  <span className="mr-1.5 select-none opacity-70">
                                    {row.left.type === "del" ? "-" : " "}
                                  </span>
                                  {row.left.content}
                                </>
                              ) : (
                                "\u00a0"
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <div className="min-w-0 overflow-x-auto">
                    <table className="w-full border-collapse">
                      <tbody>
                        {rows.map((row, rowIdx) => (
                          <tr key={rowIdx} className="border-b border-border/35 last:border-b-0">
                            <td
                              className={cn(
                                "w-10 min-w-10 select-none border-r border-border/60 px-1.5 text-right text-xs tabular-nums text-muted-foreground",
                                row.right?.type === "add" && "bg-emerald-500/12",
                              )}
                            >
                              {row.right?.newLine ?? "\u00a0"}
                            </td>
                            <td
                              className={cn(
                                "px-2 align-top whitespace-pre",
                                row.right?.type === "add"
                                  ? "bg-emerald-500/12 text-emerald-900 dark:text-emerald-200"
                                  : "text-foreground",
                              )}
                            >
                              {row.right ? (
                                <>
                                  <span className="mr-1.5 select-none opacity-70">
                                    {row.right.type === "add" ? "+" : " "}
                                  </span>
                                  {row.right.content}
                                </>
                              ) : (
                                "\u00a0"
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <div className="overflow-x-auto rounded-lg border border-border bg-background font-mono text-ui leading-5">
      {patch.hunks.map((hunk, hunkIdx) => (
        <div key={`${hunk.header}-${hunkIdx}`} className="border-b border-border last:border-b-0">
          <div className="border-b border-border bg-secondary/55 px-3 py-1 text-xs text-muted-foreground">
            {hunk.header}
          </div>
          <table className="w-full border-collapse">
            <tbody>
              {hunk.lines.map((line, lineIdx) => (
                <tr
                  key={lineIdx}
                  className={cn(
                    line.type === "add" && "bg-emerald-500/12 text-emerald-900 dark:text-emerald-200",
                    line.type === "del" && "bg-rose-500/12 text-rose-900 dark:text-rose-200",
                  )}
                >
                  <td className="w-11 select-none border-r border-border/50 px-1.5 text-right text-xs tabular-nums text-muted-foreground">
                    {line.oldLine ?? ""}
                  </td>
                  <td className="w-11 select-none border-r border-border/60 px-1.5 text-right text-xs tabular-nums text-muted-foreground">
                    {line.newLine ?? ""}
                  </td>
                  <td className={cn("px-2.5", wrapCls)}>
                    <span className="mr-1.5 select-none opacity-70">
                      {line.type === "add" ? "+" : line.type === "del" ? "-" : " "}
                    </span>
                    {line.content}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}
    </div>
  );
}

interface WorktreeDiffViewerProps {
  desk: string;
  taskId: string;
  worktrees?: TaskWorktreeRef[];
  source?: string;
  rev?: string;
  onSourceChange?: (source: string) => void;
  onClearRev?: () => void;
  compact?: boolean;
}

export function WorktreeDiffViewer({
  desk,
  taskId,
  worktrees = [],
  source,
  rev,
  onSourceChange,
  onClearRev,
  compact = false,
}: WorktreeDiffViewerProps) {
  const [selectedSource, setSelectedSource] = useState<string>(source ?? worktrees[0]?.source ?? "optimize");
  const [diffSummary, setDiffSummary] = useState<DiffResultResponse | null>(null);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [activePatch, setActivePatch] = useState<DiffFilePatch | null>(null);
  const [loadingList, setLoadingList] = useState(false);
  const [loadingPatch, setLoadingPatch] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fileQuery, setFileQuery] = useState("");
  const [viewMode, setViewMode] = useState<"unified" | "split">("unified");
  const [wrapLines, setWrapLines] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState<string | null>(null);

  useEffect(() => {
    if (source) setSelectedSource(source);
    else if (worktrees.length > 0 && !worktrees.some((w) => w.source === selectedSource)) {
      setSelectedSource(worktrees[0]!.source);
    }
  }, [source, worktrees]);

  const summaryAbortRef = useRef<AbortController | null>(null);

  const loadSummary = useCallback(async () => {
    summaryAbortRef.current?.abort();
    const controller = new AbortController();
    summaryAbortRef.current = controller;
    setLoadingList(true);
    setError(null);
    try {
      const res = await api.getTaskDiff(
        desk,
        taskId,
        {
          source: selectedSource,
          ...(rev ? { rev } : {}),
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setDiffSummary(res);
      setSelectedFile((prev) => {
        if (prev && res.files.some((f) => f.path === prev)) return prev;
        return res.files[0]?.path ?? null;
      });
    } catch (err) {
      if (controller.signal.aborted) return;
      setError(err instanceof Error ? err.message : "读取 Worktree Diff 失败");
      setDiffSummary(null);
      setSelectedFile(null);
      setActivePatch(null);
    } finally {
      if (!controller.signal.aborted) setLoadingList(false);
    }
  }, [desk, taskId, selectedSource, rev]);

  useEffect(() => () => summaryAbortRef.current?.abort(), []);

  useEffect(() => {
    void loadSummary();
  }, [loadSummary]);

  useEffect(() => {
    if (!selectedFile) {
      setActivePatch(null);
      return;
    }
    let cancelled = false;
    setLoadingPatch(true);
    api
      .getTaskDiff(desk, taskId, {
        source: selectedSource,
        ...(rev ? { rev } : {}),
        file: selectedFile,
      })
      .then((res) => {
        if (!cancelled) setActivePatch(res.patch ?? null);
      })
      .catch((err) => {
        if (!cancelled) toast.error(err instanceof Error ? err.message : "加载文件 Diff 失败");
      })
      .finally(() => {
        if (!cancelled) setLoadingPatch(false);
      });
    return () => {
      cancelled = true;
    };
  }, [desk, taskId, selectedSource, rev, selectedFile]);

  const filteredFiles = useMemo(() => {
    const files = diffSummary?.files ?? [];
    if (!fileQuery.trim()) return files;
    const q = fileQuery.trim().toLowerCase();
    return files.filter((f) => f.path.toLowerCase().includes(q) || f.oldPath?.toLowerCase().includes(q));
  }, [diffSummary, fileQuery]);

  const copyCommand = (label: string, cmd: string) => {
    void navigator.clipboard.writeText(cmd).then(() => {
      setCopiedCmd(label);
      toast.success(`已复制宿主机命令（${label}）`);
      setTimeout(() => setCopiedCmd(null), 1500);
    });
  };

  return (
    <div className="flex flex-col gap-3">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-secondary/40 px-3 py-2">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          {worktrees.length > 1 && (
            <select
              aria-label="选择隔离工作区来源"
              value={selectedSource}
              onChange={(e) => {
                setSelectedSource(e.target.value);
                onSourceChange?.(e.target.value);
              }}
              className="h-7 rounded-md border border-input bg-card px-2 text-xs text-foreground"
            >
              {worktrees.map((w) => (
                <option key={w.source} value={w.source}>
                  {w.label}
                </option>
              ))}
            </select>
          )}

          {diffSummary && (
            <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              <GitBranch className="h-3.5 w-3.5 shrink-0" />
              <span className="font-mono text-foreground">{diffSummary.branch ?? "detached"}</span>
              <span className="font-mono">
                {diffSummary.baseHead.slice(0, 7)}..{(diffSummary.rev ?? diffSummary.headSha ?? "HEAD").slice(0, 7)}
              </span>
              {diffSummary.dirty && <Badge variant="warning">工作区未提交</Badge>}
              {diffSummary.cleanedFallback && <Badge variant="outline">历史提交对比</Badge>}
              {rev && (
                <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 text-xs text-emerald-700 dark:text-emerald-300">
                  单轮提交 {rev.slice(0, 7)}
                  {onClearRev && (
                    <button
                      type="button"
                      onClick={onClearRev}
                      className="ml-0.5 underline hover:opacity-80 cursor-pointer"
                    >
                      返回全量
                    </button>
                  )}
                </span>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center gap-1">
          <div className="inline-flex rounded-md border border-border bg-card p-0.5">
            <button
              type="button"
              onClick={() => setViewMode("unified")}
              aria-pressed={viewMode === "unified"}
              className={cn(
                "inline-flex items-center gap-1 rounded-sm px-2 py-0.5 text-xs cursor-pointer",
                viewMode === "unified" ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground",
              )}
            >
              <Rows3 className="h-3 w-3" /> 统一视图
            </button>
            <button
              type="button"
              onClick={() => setViewMode("split")}
              aria-pressed={viewMode === "split"}
              className={cn(
                "inline-flex items-center gap-1 rounded-sm px-2 py-0.5 text-xs cursor-pointer",
                viewMode === "split" ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground",
              )}
            >
              <Columns2 className="h-3 w-3" /> 分栏对比
            </button>
          </div>
          <Button
            size="sm"
            variant={wrapLines ? "secondary" : "ghost"}
            onClick={() => setWrapLines((v) => !v)}
            title="切换代码自动换行"
            className="gap-1 text-xs"
          >
            <WrapText className="h-3.5 w-3.5" />
            <span>换行</span>
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void loadSummary()}
            disabled={loadingList}
            aria-label="刷新代码差异"
            title="刷新代码差异"
          >
            <RefreshCw className={cn("h-3.5 w-3.5", loadingList && "animate-spin")} />
          </Button>
        </div>
      </div>

      {/* Main split: file list + patch */}
      {loadingList && !diffSummary ? (
        <div className="flex items-center justify-center py-12 text-xs text-muted-foreground">
          <Loader2 className="mr-2 h-4 w-4 animate-spin" /> 正在计算只读 Git Diff…
        </div>
      ) : error ? (
        <div className="rounded-lg border border-destructive/30 bg-destructive/8 p-4 text-xs text-destructive space-y-2">
          <div>{error}</div>
          <Button size="sm" variant="outline" onClick={() => void loadSummary()}>
            重试
          </Button>
        </div>
      ) : diffSummary && diffSummary.files.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border py-12 text-center text-xs text-muted-foreground">
          当前隔离工作区相对基线 <code className="font-mono">{diffSummary.baseHead.slice(0, 7)}</code> 暂无代码变更。
        </div>
      ) : diffSummary ? (
        <div className="@container">
          <div className={cn("grid gap-3", compact ? "grid-cols-1" : "grid-cols-1 @[760px]:grid-cols-[230px_1fr]")}>
            {/* File tree */}
            <div className="flex flex-col rounded-lg border border-border bg-card overflow-hidden max-h-[220px] @[760px]:max-h-[520px]">
            <div className="border-b border-border p-2 space-y-1.5">
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>变更文件（{diffSummary.totalFiles}）</span>
                {diffSummary.filesTruncated && <Badge variant="warning">前 500</Badge>}
              </div>
              <div className="relative">
                <Search className="pointer-events-none absolute left-2 top-2 h-3 w-3 text-muted-foreground" />
                <Input
                  value={fileQuery}
                  onChange={(e) => setFileQuery(e.target.value)}
                  placeholder="筛选路径…"
                  className="h-7 pl-7 text-xs"
                />
              </div>
            </div>
            <div className="flex-1 overflow-y-auto p-1 space-y-0.5">
              {filteredFiles.map((file) => {
                const meta = statusBadgeMeta(file.status);
                const active = file.path === selectedFile;
                return (
                  <button
                    key={file.path}
                    type="button"
                    onClick={() => setSelectedFile(file.path)}
                    className={cn(
                      "flex w-full items-center justify-between gap-1.5 rounded-md px-2 py-1.5 text-left text-xs transition-colors cursor-pointer",
                      active ? "bg-accent text-foreground font-medium" : "text-muted-foreground hover:bg-accent/55 hover:text-foreground",
                    )}
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span
                        className={cn(
                          "inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-xs font-mono font-medium",
                          meta.cls,
                        )}
                      >
                        {meta.label}
                      </span>
                      <span className="truncate font-mono text-xs" title={file.path}>
                        {file.path}
                      </span>
                    </div>
                    <span className="shrink-0 font-mono text-xs tabular-nums">
                      {file.binary ? (
                        <span className="text-muted-foreground">bin</span>
                      ) : (
                        <>
                          {file.additions > 0 && <span className="text-success">+{file.additions}</span>}
                          {file.deletions > 0 && (
                            <span className="ml-1 text-rose-600 dark:text-rose-400">-{file.deletions}</span>
                          )}
                        </>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Diff viewport */}
          <div className="min-w-0 space-y-2">
            {selectedFile && (
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="truncate font-mono font-medium text-foreground">{selectedFile}</span>
                {activePatch && (
                  <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
                    +{activePatch.additions} / -{activePatch.deletions}
                  </span>
                )}
              </div>
            )}

            {loadingPatch ? (
              <div className="flex items-center justify-center py-12 text-xs text-muted-foreground">
                <Loader2 className="mr-2 h-4 w-4 animate-spin" /> 正在加载文件差异…
              </div>
            ) : activePatch ? (
              <DiffPatchBody
                patch={activePatch}
                viewMode={viewMode}
                wrapLines={wrapLines}
                hostDiffCmd={diffSummary.commands.diff}
              />
            ) : null}
          </div>
        </div>
        </div>
      ) : null}

      {/* Read-only host Git command bar */}
      {diffSummary && (
        <div className="shrink-0 rounded-lg border border-border bg-secondary/30 px-3 py-2 text-xs space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-muted-foreground">
              <Terminal className="h-3.5 w-3.5" />
              <span>只读审阅：最终合并与推送请在宿主机终端确认执行</span>
            </div>
            {diffSummary.files.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  size="sm"
                  variant="outline"
                  className="h-6 text-xs"
                  onClick={() => copyCommand("diff", diffSummary.commands.diff)}
                >
                  {copiedCmd === "diff" ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
                  复制 git diff
                </Button>
                {diffSummary.commands.merge && (
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-6 text-xs"
                    onClick={() => copyCommand("merge", diffSummary.commands.merge!)}
                  >
                    {copiedCmd === "merge" ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
                    复制 git merge
                  </Button>
                )}
                {diffSummary.commands.cherryPick && (
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-6 text-xs"
                    onClick={() => copyCommand("cherry-pick", diffSummary.commands.cherryPick!)}
                  >
                    {copiedCmd === "cherry-pick" ? (
                      <Check className="h-3 w-3 text-emerald-600" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                    复制 cherry-pick
                  </Button>
                )}
              </div>
            )}
          </div>
          {diffSummary.worktreePath && (
            <div className="truncate font-mono text-xs text-muted-foreground">
              {diffSummary.cleanedFallback ? "原隔离工作区目录（已清理）：" : "隔离工作区目录："}
              {diffSummary.worktreePath}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
