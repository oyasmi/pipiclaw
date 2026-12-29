import { type ClassValue, clsx } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

// Custom type sizes and radii must not conflict with foreground colors or `rounded-none`.
const twMerge = extendTailwindMerge({ extend: { theme: { text: ["ui", "reading"], radius: ["panel"] } } });

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function formatRelativeTimeZh(epochSeconds: number): string {
  const diffSec = Math.max(0, Math.floor(Date.now() / 1000) - epochSeconds);
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  if (diffSec < 86400 * 7) return `${Math.floor(diffSec / 86400)} 天前`;
  const d = new Date(epochSeconds * 1000);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${mm}-${dd}`;
}

/** Format epoch seconds into local `YYYY-MM-DD HH:mm:ss` for timestamp tooltips. */
export function formatAbsoluteTimeLocal(epochSeconds: number): string {
  const d = new Date(epochSeconds * 1000);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss}`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatTokensCompact(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return String(tokens);
}

export function formatUsd(usd: number): string {
  return `$${usd.toFixed(4)}`;
}

/** Format an ISO timestamp into local `YYYY-MM-DD HH:mm` for scheduled dates and metadata. */
export function formatLocalDateTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const d = new Date(ms);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
}

/** Format an ISO timestamp into compact local `MM-DD HH:mm:ss` for dense control-tower rows. */
export function formatLocalTimestampShort(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const d = new Date(ms);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}:${ss}`;
}

/**
 * Strip leading YAML frontmatter (`--- ... ---`) from Markdown documents such as `SKILL.md`
 * so `marked` does not interpret the closing `---` as a giant Setext H2 heading.
 */
export function parseMarkdownFrontmatter(raw: string): {
  fields: Array<{ key: string; value: string }>;
  body: string;
} {
  const normalized = raw.replace(/\r\n/g, "\n");
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(normalized);
  if (!match) return { fields: [], body: raw };
  const fields: Array<{ key: string; value: string }> = [];
  for (const line of match[1]!.split("\n")) {
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim());
    if (kv?.[1] && kv[2]) {
      const value = kv[2].trim().replace(/^["']|["']$/g, "");
      if (value) fields.push({ key: kv[1], value });
    }
  }
  return { fields, body: normalized.slice(match[0].length).trimStart() };
}

/** Concise Chinese semantic summary for an `mcp_call` tool invocation. */
export function summarizeToolCall(name: string, rawArgs: string): string {
  let args: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(rawArgs);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      args = parsed as Record<string, unknown>;
    }
  } catch {
    // Raw args may be incomplete while streaming.
  }
  const str = (key: string): string | undefined => {
    const value = args[key];
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
  };
  const clip = (s: string, max = 56) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

  switch (name) {
    case "read":
      return `读取 ${clip(str("path") ?? "文件")}`;
    case "write":
      return `写入 ${clip(str("path") ?? "文件")}`;
    case "edit":
      return `编辑 ${clip(str("path") ?? "文件")}`;
    case "bash":
      return `执行命令 ${clip(str("command") ?? "")}`.trim();
    case "grep":
      return `检索代码 ${clip(str("pattern") ?? "")}`.trim();
    case "glob":
      return `查找文件 ${clip(str("pattern") ?? "")}`.trim();
    case "web_search":
      return `搜索网页 ${clip(str("query") ?? "")}`.trim();
    case "web_fetch":
      return `抓取网页 ${clip(str("url") ?? "")}`.trim();
    case "send_media":
      return `发送附件 ${clip(str("path") ?? str("fileName") ?? "")}`.trim();
    case "mcp_discover":
      return `发现 MCP 工具 ${clip(str("server") ?? str("query") ?? "")}`.trim();
    case "mcp_call":
      return `调用 MCP ${clip([str("server"), str("tool")].filter(Boolean).join("/") || "工具")}`;
    case "memory_save":
    case "memory_search":
    case "session_search":
      return `${name === "memory_save" ? "保存记忆" : name === "memory_search" ? "检索记忆" : "搜索历史"} ${clip(str("query") ?? str("name") ?? "")}`.trim();
    case "delegate":
    case "subagent_run":
      return `委派子代理 ${clip(str("agent") ?? str("op") ?? str("runId") ?? "")}`.trim();
    case "subagent_list":
      return "查看子代理运行状态";
    case "request_private_input":
      return "私密内容录入";
    case "job": {
      const opLabels: Record<string, string> = {
        start: "启动",
        list: "查看",
        status: "查看",
        output: "读取输出",
        cancel: "取消",
      };
      const op = str("op");
      const verb = (op && opLabels[op]) || "";
      return `后台作业${verb ? ` · ${verb}` : ""} ${clip(str("label") ?? str("id") ?? "")}`.trim();
    }
    default:
      if (name.startsWith("task_")) {
        const taskOpLabels: Record<string, string> = {
          list: "列表",
          create: "创建",
          show: "详情",
          update: "更新",
          close: "关闭",
          report: "汇报",
          ask: "提问",
          trial: "实验",
        };
        const sub = name.slice(5);
        const label = taskOpLabels[sub] ?? "操作";
        return `任务${label} ${clip(str("id") ?? str("title") ?? "")}`.trim();
      }
      return "执行工具";
  }
}

/** Extract safe relative workspace `.md` file references mentioned in assistant text. */
export function extractMarkdownPathCandidates(text: string): string[] {
  const seen = new Set<string>();
  const matches = text.matchAll(
    /(?:`|\s|^|[(["'])([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\.md)(?=`|\s|$|[)\]"',.:;!?])/g,
  );
  for (const match of matches) {
    const candidate = match[1]?.trim();
    if (!candidate || candidate.startsWith("http") || candidate.includes("..")) continue;
    seen.add(candidate);
    if (seen.size >= 6) break;
  }
  return [...seen];
}
