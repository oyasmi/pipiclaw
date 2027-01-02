import type { PrimaryView } from "./review-types";

export interface ConsoleRoute {
  view: PrimaryView;
  conversationId: string | null;
  taskId: string | null;
  runId: string | null;
  desk: string | null;
}

const VIEW_LABELS: Record<PrimaryView, string> = {
  chat: "Pipiclaw Web",
  tasks: "任务 · Pipiclaw",
  runs: "委派与作业 · Pipiclaw",
  memory: "记忆与日记 · Pipiclaw",
  events: "事件与触发器 · Pipiclaw",
  "skills-mcp": "技能、角色与 MCP · Pipiclaw",
};

function sanitizeSegment(raw: string | undefined): string | null {
  if (!raw) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw).trim();
  } catch {
    return null;
  }
  if (!decoded || decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\")) {
    return null;
  }
  return decoded;
}

/** Parse a Web Console URL (`pathname` + optional `search`) into a normalized route object. */
export function parseConsoleRoute(pathname: string, search = ""): ConsoleRoute {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const desk = sanitizeSegment(params.get("desk") ?? undefined);
  const segments = pathname
    .replace(/\/+$/, "")
    .split("/")
    .filter((s) => s.length > 0);

  if (segments.length === 0) {
    return { view: "chat", conversationId: null, taskId: null, runId: null, desk };
  }

  const [head, second] = segments;
  if (head === "c") {
    return { view: "chat", conversationId: sanitizeSegment(second), taskId: null, runId: null, desk };
  }
  if (head === "tasks") {
    return { view: "tasks", conversationId: null, taskId: sanitizeSegment(second), runId: null, desk };
  }
  if (head === "runs") {
    return { view: "runs", conversationId: null, taskId: null, runId: sanitizeSegment(second), desk };
  }
  if (head === "memory" || head === "events" || head === "skills-mcp") {
    return { view: head, conversationId: null, taskId: null, runId: null, desk };
  }
  return { view: "chat", conversationId: null, taskId: null, runId: null, desk };
}

/** Serialize a `ConsoleRoute` back into a canonical relative URL (`pathname` + optional `?desk=...`). */
export function formatConsoleRoute(route: ConsoleRoute): string {
  let pathname: string;
  switch (route.view) {
    case "chat":
      pathname = route.conversationId ? `/c/${encodeURIComponent(route.conversationId)}` : "/";
      break;
    case "tasks":
      pathname = route.taskId ? `/tasks/${encodeURIComponent(route.taskId)}` : "/tasks";
      break;
    case "runs":
      pathname = route.runId ? `/runs/${encodeURIComponent(route.runId)}` : "/runs";
      break;
    case "memory":
      pathname = "/memory";
      break;
    case "events":
      pathname = "/events";
      break;
    case "skills-mcp":
      pathname = "/skills-mcp";
      break;
  }
  if (route.desk) {
    return `${pathname}?desk=${encodeURIComponent(route.desk)}`;
  }
  return pathname;
}

/** Format the browser tab / standalone PWA window title for the active route. */
export function formatConsoleTitle(view: PrimaryView, conversationTitle?: string | null): string {
  if (view === "chat") {
    const trimmed = conversationTitle?.trim();
    return trimmed ? `${trimmed} · Pipiclaw` : VIEW_LABELS.chat;
  }
  return VIEW_LABELS[view];
}
