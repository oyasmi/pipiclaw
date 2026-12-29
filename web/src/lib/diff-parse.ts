import type { DiffFilePatch, DiffHunk, DiffHunkLine } from "@/lib/review-types";
import type { WireConversationItem } from "@/lib/types";

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
// Matches ANSI OSC sequences and CSI escape codes (colors, cursor movement, clear screen).
const ANSI_PATTERN = new RegExp(`${ESC}(?:\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|\\[[0-9;?]*[ -/]*[@-~])`, "g");

export function stripAnsi(text: string): string {
  if (!text || !text.includes(ESC)) return text;
  return text.replace(ANSI_PATTERN, "");
}

export function extractEditDiffPath(argsJson: string | undefined): string | null {
  if (!argsJson) return null;
  try {
    const parsed = JSON.parse(argsJson) as unknown;
    if (parsed && typeof parsed === "object" && "path" in parsed && typeof parsed.path === "string") {
      const cleaned = parsed.path.trim();
      return cleaned || null;
    }
  } catch {
    // Ignore malformed tool args.
  }
  return null;
}

export function isPreviewableRelativePath(rawPath: string | null): rawPath is string {
  if (!rawPath) return false;
  if (rawPath.startsWith("/") || rawPath.includes("\0") || rawPath.includes("\\")) return false;
  const normalized = rawPath.replace(/^\.\//, "");
  if (!normalized || normalized.startsWith("/")) return false;
  return normalized.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

export function parseInlineUnifiedDiff(rawPatch: string, path: string): DiffFilePatch | null {
  if (!rawPatch.trim()) return null;
  const lines = rawPatch.replace(/\r\n/g, "\n").split("\n");
  const hunks: DiffHunk[] = [];
  let current: DiffHunk | undefined;
  let oldLine = 0;
  let newLine = 0;
  let additions = 0;
  let deletions = 0;

  for (const line of lines) {
    const hunkMatch = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line);
    if (hunkMatch) {
      oldLine = Number.parseInt(hunkMatch[1]!, 10);
      const oldLines = hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
      newLine = Number.parseInt(hunkMatch[3]!, 10);
      const newLines = hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;
      current = {
        header: line,
        oldStart: oldLine,
        oldLines,
        newStart: newLine,
        newLines,
        lines: [],
      };
      hunks.push(current);
      continue;
    }
    if (!current) continue;
    if (line === "\\ No newline at end of file") continue;
    if (line.startsWith("+")) {
      current.lines.push({ type: "add", newLine, content: line.slice(1) });
      newLine += 1;
      additions += 1;
    } else if (line.startsWith("-")) {
      current.lines.push({ type: "del", oldLine, content: line.slice(1) });
      oldLine += 1;
      deletions += 1;
    } else if (line.startsWith(" ")) {
      current.lines.push({ type: "context", oldLine, newLine, content: line.slice(1) });
      oldLine += 1;
      newLine += 1;
    }
  }

  if (hunks.length === 0) return null;
  return {
    path,
    status: "M",
    additions,
    deletions,
    binary: false,
    truncated: false,
    lineCount: lines.length,
    byteLength: rawPatch.length,
    hunks,
  };
}

/** Fallback parser for historical `edit` outputs formatted as `[+- ]<lineNum> <content>`. */
export function parseLegacyNumberedDiff(output: string, path: string): DiffFilePatch | null {
  if (!output.trim()) return null;
  const lines = output.replace(/\r\n/g, "\n").split("\n");
  const hunks: DiffHunk[] = [];
  let current: DiffHunk | undefined;
  let additions = 0;
  let deletions = 0;
  let sawChange = false;

  const flushHunk = () => {
    if (!current || current.lines.length === 0) return;
    let oldCount = 0;
    let newCount = 0;
    let oldStart = 0;
    let newStart = 0;
    for (const entry of current.lines) {
      if (entry.type === "del" || entry.type === "context") {
        if (!oldStart && entry.oldLine) oldStart = entry.oldLine;
        oldCount += 1;
      }
      if (entry.type === "add" || entry.type === "context") {
        if (!newStart && entry.newLine) newStart = entry.newLine;
        newCount += 1;
      }
    }
    current.oldStart = oldStart;
    current.oldLines = oldCount;
    current.newStart = newStart;
    current.newLines = newCount;
    current.header = `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`;
    hunks.push(current);
    current = undefined;
  };

  for (const line of lines) {
    if (/^\s*\.\.\.$/.test(line)) {
      flushHunk();
      continue;
    }
    const match = /^([+\- ])\s*(\d+) (.*)$/.exec(line);
    if (!match) {
      if (current && current.lines.length > 0) flushHunk();
      continue;
    }
    const marker = match[1]!;
    const lineNo = Number.parseInt(match[2]!, 10);
    const content = match[3]!;
    current ??= { header: "", oldStart: lineNo, oldLines: 0, newStart: lineNo, newLines: 0, lines: [] };
    if (marker === "+") {
      current.lines.push({ type: "add", newLine: lineNo, content });
      additions += 1;
      sawChange = true;
    } else if (marker === "-") {
      current.lines.push({ type: "del", oldLine: lineNo, content });
      deletions += 1;
      sawChange = true;
    } else {
      current.lines.push({ type: "context", oldLine: lineNo, newLine: lineNo, content });
    }
  }
  flushHunk();

  if (!sawChange || hunks.length === 0) return null;
  return {
    path,
    status: "M",
    additions,
    deletions,
    binary: false,
    truncated: false,
    lineCount: lines.length,
    byteLength: output.length,
    hunks,
  };
}

export function slicePatchLines(
  patch: DiffFilePatch,
  maxLines: number,
): { patch: DiffFilePatch; collapsed: boolean; totalLines: number } {
  let total = 0;
  for (const hunk of patch.hunks) {
    total += hunk.lines.length;
  }
  if (total <= maxLines) {
    return { patch, collapsed: false, totalLines: total };
  }
  let remaining = maxLines;
  const hunks: DiffHunk[] = [];
  for (const hunk of patch.hunks) {
    if (remaining <= 0) break;
    const kept: DiffHunkLine[] = hunk.lines.slice(0, remaining);
    remaining -= kept.length;
    hunks.push({ ...hunk, lines: kept });
  }
  return {
    patch: { ...patch, hunks },
    collapsed: true,
    totalLines: total,
  };
}

export function resolveInlineEditPatch(
  tool: WireConversationItem,
): { path: string | null; patch: DiffFilePatch; rawDiff: string } | null {
  if (tool.name !== "edit" || tool.status !== "completed") return null;
  const path = extractEditDiffPath(tool.arguments);
  const displayPath = path ?? "file";
  if (tool.pipiclaw_diff) {
    const parsed = parseInlineUnifiedDiff(tool.pipiclaw_diff, displayPath);
    if (parsed) return { path, patch: parsed, rawDiff: tool.pipiclaw_diff };
  }
  if (tool.output) {
    const fallback = parseLegacyNumberedDiff(tool.output, displayPath);
    if (fallback) return { path, patch: fallback, rawDiff: tool.output };
  }
  return null;
}
