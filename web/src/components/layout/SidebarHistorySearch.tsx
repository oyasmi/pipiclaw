import { ListChecks, Loader2, MessageSquare, Search } from "lucide-react";
import { useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { api } from "@/lib/api-client";
import type { DeskSearchHit } from "@/lib/types";

interface SidebarHistorySearchProps {
  desk: string;
  query: string;
  onSelectConversation: (id: string) => void;
  onSelectTask?: (taskId: string) => void;
}

export function SidebarHistorySearch({ desk, query, onSelectConversation, onSelectTask }: SidebarHistorySearchProps) {
  const [hits, setHits] = useState<DeskSearchHit[]>([]);
  const [loading, setLoading] = useState(false);

  const trimmed = query.trim();

  useEffect(() => {
    if (trimmed.length < 2) {
      setHits([]);
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    const timer = window.setTimeout(() => {
      api
        .searchDeskHistory(desk, trimmed, 20, controller.signal)
        .then((res) => {
          if (!controller.signal.aborted) setHits(res.hits);
        })
        .catch(() => {
          if (!controller.signal.aborted) setHits([]);
        })
        .finally(() => {
          if (!controller.signal.aborted) setLoading(false);
        });
    }, 250);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [desk, trimmed]);

  if (trimmed.length < 2) return null;

  return (
    <div className="mt-3 border-t border-border/60 pt-2.5 space-y-1">
      <div className="flex items-center justify-between px-3 text-[11px] font-medium text-muted-foreground">
        <span className="inline-flex items-center gap-1">
          <Search className="h-3 w-3" />
          全文检索命中（{desk}）
        </span>
        {loading && <Loader2 className="h-3 w-3 animate-spin" />}
      </div>
      {!loading && hits.length === 0 ? (
        <div className="px-3 py-2 text-xs text-muted-foreground">当前工位历史消息与归档任务中未找到命中项。</div>
      ) : (
        <div className="space-y-0.5">
          {hits.map((hit, idx) => {
            const isTask = hit.source === "task" && Boolean(hit.taskId);
            const convId = hit.conversationId;
            const clickable = isTask ? Boolean(onSelectTask && hit.taskId) : Boolean(convId);
            return (
              <button
                key={`${hit.source}-${hit.taskId ?? convId ?? hit.conversation ?? idx}-${idx}`}
                type="button"
                disabled={!clickable}
                onClick={() => {
                  if (isTask && hit.taskId) onSelectTask?.(hit.taskId);
                  else if (convId) onSelectConversation(convId);
                }}
                className="w-full rounded-md px-3 py-2 text-left transition-colors hover:bg-accent/60 disabled:opacity-60 cursor-pointer space-y-1"
              >
                <div className="flex items-center gap-1.5 text-xs">
                  {isTask ? (
                    <ListChecks className="h-3.5 w-3.5 shrink-0 text-info" />
                  ) : (
                    <MessageSquare className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  )}
                  <Badge variant="outline" className="shrink-0 text-[10px]">
                    {isTask ? "任务" : "对话"}
                  </Badge>
                  <span className="truncate font-medium text-foreground">
                    {isTask ? hit.taskId : (hit.channelLabel ?? convId ?? hit.conversation ?? "历史对话")}
                  </span>
                </div>
                <p className="line-clamp-2 break-all text-xs text-muted-foreground">{hit.snippet}</p>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
