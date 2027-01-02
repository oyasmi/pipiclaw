import { AlertTriangle, FileCode2 } from "lucide-react";
import { formatDiffTruncatedReasonZh } from "@/lib/labels";
import type { DiffFilePatch, DiffHunk, DiffHunkLine } from "@/lib/review-types";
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
        <p className="text-muted-foreground">{formatDiffTruncatedReasonZh(patch.truncatedReason)}</p>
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
