import { lazy, Suspense } from "react";
import type { PrimaryView } from "@/lib/review-types";
import type { WsConnectionState } from "@/lib/ws-client";
import type { Location as SettingsLocation } from "@/views/settings/fields";

const LazyTasksView = lazy(() => import("@/views/tasks/TasksView").then((m) => ({ default: m.TasksView })));
const LazyRunsJobsView = lazy(() =>
  import("@/views/runs-jobs/RunsJobsView").then((m) => ({ default: m.RunsJobsView })),
);
const LazyMemoryJournalView = lazy(() =>
  import("@/views/memory/MemoryJournalView").then((m) => ({ default: m.MemoryJournalView })),
);
const LazyEventsTriggersView = lazy(() =>
  import("@/views/events/EventsTriggersView").then((m) => ({ default: m.EventsTriggersView })),
);
const LazySkillsMcpView = lazy(() =>
  import("@/views/skills-mcp/SkillsMcpView").then((m) => ({ default: m.SkillsMcpView })),
);

function ViewFallback() {
  return <div className="flex h-full items-center justify-center text-xs text-muted-foreground">正在加载视图…</div>;
}

export function ConsoleSecondaryViews({
  activeView,
  effectiveDesk,
  activeConvId,
  selectedTaskId,
  onSelectTaskId,
  onNavigateTask,
  selectedRunId,
  onSelectRunId,
  tasksTick,
  runsTick,
  memoryTick,
  eventsTick,
  skillsMcpTick,
  wsState,
  leftOpen,
  onToggleLeft,
  rightOpen,
  onToggleRight,
  onInspectRunLog,
  onInspectJobLog,
  onOpenMarkdownPreview,
  onDesksChanged,
  onContinueInChat,
  fullAccess,
  openSettings,
  onMcpUpdated,
}: {
  activeView: PrimaryView;
  effectiveDesk: string;
  activeConvId: string | null;
  selectedTaskId: string | null;
  onSelectTaskId: (taskId: string | null, mode?: "push" | "replace") => void;
  onNavigateTask: (taskId: string) => void;
  selectedRunId: string | null;
  onSelectRunId: (runId: string | null, mode?: "push" | "replace") => void;
  tasksTick: number;
  runsTick: number;
  memoryTick: number;
  eventsTick: number;
  skillsMcpTick: number;
  wsState: WsConnectionState;
  leftOpen: boolean;
  onToggleLeft: () => void;
  rightOpen: boolean;
  onToggleRight: () => void;
  onInspectRunLog: (runId: string) => void;
  onInspectJobLog: (jobId: string) => void;
  onOpenMarkdownPreview: (scope: "cwd" | "desk", path: string) => void;
  onDesksChanged: () => void;
  onContinueInChat: (prompt: string) => void;
  fullAccess: boolean;
  openSettings: (loc: SettingsLocation) => void;
  onMcpUpdated: (servers: Array<{ enabled: boolean; state: string }>) => void;
}) {
  return (
    <>
      {activeView === "tasks" && (
        <Suspense fallback={<ViewFallback />}>
          <LazyTasksView
            key={effectiveDesk}
            desk={effectiveDesk}
            activeConversationId={activeConvId}
            selectedTaskId={selectedTaskId}
            onSelectTaskId={onSelectTaskId}
            refreshToken={tasksTick}
            wsState={wsState}
            leftOpen={leftOpen}
            onToggleLeft={onToggleLeft}
            rightOpen={rightOpen}
            onToggleRight={onToggleRight}
            onInspectRunLog={onInspectRunLog}
            onInspectJobLog={onInspectJobLog}
            onOpenMarkdownPreview={onOpenMarkdownPreview}
            onTasksChanged={onDesksChanged}
          />
        </Suspense>
      )}

      {activeView === "runs" && (
        <Suspense fallback={<ViewFallback />}>
          <LazyRunsJobsView
            key={effectiveDesk}
            desk={effectiveDesk}
            selectedRunId={selectedRunId}
            onSelectRunId={onSelectRunId}
            onNavigateTask={onNavigateTask}
            onOpenMarkdownPreview={onOpenMarkdownPreview}
            refreshToken={runsTick}
            wsState={wsState}
            leftOpen={leftOpen}
            onToggleLeft={onToggleLeft}
            rightOpen={rightOpen}
            onToggleRight={onToggleRight}
            onInspectRunLog={onInspectRunLog}
            onInspectJobLog={onInspectJobLog}
            onContinueInChat={onContinueInChat}
            onChanged={onDesksChanged}
          />
        </Suspense>
      )}

      {activeView === "memory" && (
        <Suspense fallback={<ViewFallback />}>
          <LazyMemoryJournalView
            key={effectiveDesk}
            desk={effectiveDesk}
            refreshToken={memoryTick}
            wsState={wsState}
            leftOpen={leftOpen}
            onToggleLeft={onToggleLeft}
            rightOpen={rightOpen}
            onToggleRight={onToggleRight}
            onOpenMarkdownPreview={onOpenMarkdownPreview}
          />
        </Suspense>
      )}

      {activeView === "events" && (
        <Suspense fallback={<ViewFallback />}>
          <LazyEventsTriggersView
            key={effectiveDesk}
            desk={effectiveDesk}
            refreshToken={eventsTick}
            wsState={wsState}
            leftOpen={leftOpen}
            onToggleLeft={onToggleLeft}
            rightOpen={rightOpen}
            onToggleRight={onToggleRight}
          />
        </Suspense>
      )}

      {activeView === "skills-mcp" && (
        <Suspense fallback={<ViewFallback />}>
          <LazySkillsMcpView
            onManage={
              fullAccess
                ? (id) => openSettings(id ? { section: "mcp", id } : { section: "mcp", adding: "server" })
                : undefined
            }
            refreshToken={skillsMcpTick}
            wsState={wsState}
            leftOpen={leftOpen}
            onToggleLeft={onToggleLeft}
            rightOpen={rightOpen}
            onToggleRight={onToggleRight}
            onMcpUpdated={onMcpUpdated}
          />
        </Suspense>
      )}
    </>
  );
}
