import { useCallback, useRef } from "react";
import { ConsoleNotificationDispatcher } from "@/lib/notifications";
import type { ConsoleGlobalEvent } from "@/lib/types";

interface UseConsoleNotificationsOptions {
  onNavigateConversation: (conversationId: string) => void;
  onNavigateTask: (desk: string, taskId: string) => void;
  onNavigateRun: (desk: string, runId: string) => void;
  onNavigateRuns: () => void;
}

export function useConsoleNotifications(opts: UseConsoleNotificationsOptions) {
  const dispatcherRef = useRef(new ConsoleNotificationDispatcher());

  const handleGlobalEvent = useCallback(
    (event: ConsoleGlobalEvent) => {
      const dispatcher = dispatcherRef.current;
      if (event.type === "task.updated") {
        const state = event.state ?? "";
        if (state === "waiting" || state === "paused" || event.reason === "ask") {
          dispatcher.dispatch({
            eventType: event.type,
            entityId: event.taskId,
            state: state || event.reason || "attention",
            title: state === "paused" ? "后台任务已暂停" : "后台任务等待你的回复",
            body: `工位「${event.desk}」 · ${event.taskId}`,
            onClick: () => opts.onNavigateTask(event.desk, event.taskId),
          });
        }
        return;
      }
      if (event.type === "run.updated") {
        if (event.status === "failed" || event.stalled) {
          dispatcher.dispatch({
            eventType: event.type,
            entityId: event.runId,
            state: event.stalled ? "stalled" : "failed",
            title: event.stalled ? "委派运行停滞" : "委派运行失败",
            body: `工位「${event.desk}」 · ${event.runId}`,
            onClick: () => opts.onNavigateRun(event.desk, event.runId),
          });
        }
        return;
      }
      if (event.type === "job.updated") {
        if (event.status === "failed") {
          dispatcher.dispatch({
            eventType: event.type,
            entityId: event.jobId,
            state: "failed",
            title: "后台作业失败",
            body: `工位「${event.desk}」 · ${event.jobId}`,
            onClick: () => opts.onNavigateRuns(),
          });
        }
        return;
      }
      if (event.type === "conversation.updated") {
        if (event.reason === "response_ended" || event.reason === "push") {
          dispatcher.dispatch({
            eventType: event.type,
            entityId: event.conversationId,
            state: `${event.reason}:${Math.floor(Date.now() / 10_000)}`,
            title: event.reason === "push" ? "收到新的主动通知" : "对话回合已完成",
            body: event.desk ? `工位「${event.desk}」有新回复` : "点击回到对应对话",
            onClick: () => opts.onNavigateConversation(event.conversationId),
          });
        }
      }
    },
    [opts],
  );

  return { handleGlobalEvent };
}
