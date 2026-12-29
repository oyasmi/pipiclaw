import { useCallback, useEffect, useRef, useState } from "react";
import { stripAppBasePath, withAppBasePath } from "./app-url";
import type { PrimaryView } from "./review-types";
import { type ConsoleRoute, formatConsoleRoute, parseConsoleRoute } from "./route";

function readInitialRoute(): ConsoleRoute {
  if (typeof window === "undefined") {
    return { view: "chat", conversationId: null, taskId: null, runId: null, desk: null };
  }
  return parseConsoleRoute(stripAppBasePath(window.location.pathname), window.location.search);
}

/**
 * Owns browser URL <-> Console route state synchronization (`pushState`, `replaceState`, and `popstate`),
 * preserving active view, conversation id, task id, run id, and desk filter across reloads and history navigation.
 */
export function useConsoleRoute(onCompactNavigate?: () => void) {
  const initialRef = useRef<ConsoleRoute | null>(null);
  if (initialRef.current === null) {
    initialRef.current = readInitialRoute();
  }
  const initial = initialRef.current;

  const [activeView, setActiveView] = useState<PrimaryView>(initial.view);
  const [selectedDeskFilter, setSelectedDeskFilter] = useState<string | null>(initial.desk);
  const [activeConvId, setActiveConvId] = useState<string | null>(initial.conversationId);
  const [activeTaskId, setActiveTaskId] = useState<string | null>(initial.taskId);
  const [activeRunId, setActiveRunId] = useState<string | null>(initial.runId);

  const activeViewRef = useRef<PrimaryView>(activeView);
  const activeConvIdRef = useRef<string | null>(activeConvId);
  const activeTaskIdRef = useRef<string | null>(activeTaskId);
  const activeRunIdRef = useRef<string | null>(activeRunId);
  const selectedDeskFilterRef = useRef<string | null>(selectedDeskFilter);
  const onCompactNavigateRef = useRef(onCompactNavigate);
  activeViewRef.current = activeView;
  activeConvIdRef.current = activeConvId;
  activeTaskIdRef.current = activeTaskId;
  activeRunIdRef.current = activeRunId;
  selectedDeskFilterRef.current = selectedDeskFilter;
  onCompactNavigateRef.current = onCompactNavigate;

  const syncBrowserUrl = useCallback((route: ConsoleRoute, mode: "push" | "replace" = "push") => {
    if (typeof window === "undefined") return;
    const nextUrl = withAppBasePath(formatConsoleRoute(route));
    const currentUrl = `${window.location.pathname}${window.location.search}`;
    if (nextUrl === currentUrl) return;
    if (mode === "push") window.history.pushState(null, "", nextUrl);
    else window.history.replaceState(null, "", nextUrl);
  }, []);

  const navigateView = useCallback(
    (view: PrimaryView, mode: "push" | "replace" = "push") => {
      activeViewRef.current = view;
      setActiveView(view);
      syncBrowserUrl(
        {
          view,
          conversationId: view === "chat" ? activeConvIdRef.current : null,
          taskId: view === "tasks" ? activeTaskIdRef.current : null,
          runId: view === "runs" ? activeRunIdRef.current : null,
          desk: selectedDeskFilterRef.current,
        },
        mode,
      );
      onCompactNavigateRef.current?.();
    },
    [syncBrowserUrl],
  );

  const selectConversation = useCallback(
    (id: string | null, mode: "push" | "replace" = "push") => {
      activeConvIdRef.current = id;
      setActiveConvId(id);
      activeViewRef.current = "chat";
      setActiveView("chat");
      syncBrowserUrl(
        {
          view: "chat",
          conversationId: id,
          taskId: null,
          runId: null,
          desk: selectedDeskFilterRef.current,
        },
        mode,
      );
      onCompactNavigateRef.current?.();
    },
    [syncBrowserUrl],
  );

  const selectTaskId = useCallback(
    (taskId: string | null, mode: "push" | "replace" = "push") => {
      activeTaskIdRef.current = taskId;
      setActiveTaskId(taskId);
      if (activeViewRef.current === "tasks") {
        syncBrowserUrl(
          {
            view: "tasks",
            conversationId: null,
            taskId,
            runId: null,
            desk: selectedDeskFilterRef.current,
          },
          mode,
        );
      }
    },
    [syncBrowserUrl],
  );

  const navigateToTask = useCallback(
    (taskId: string, mode: "push" | "replace" = "push") => {
      activeTaskIdRef.current = taskId;
      setActiveTaskId(taskId);
      activeViewRef.current = "tasks";
      setActiveView("tasks");
      syncBrowserUrl(
        {
          view: "tasks",
          conversationId: null,
          taskId,
          runId: null,
          desk: selectedDeskFilterRef.current,
        },
        mode,
      );
      onCompactNavigateRef.current?.();
    },
    [syncBrowserUrl],
  );

  const selectRunId = useCallback(
    (runId: string | null, mode: "push" | "replace" = "push") => {
      activeRunIdRef.current = runId;
      setActiveRunId(runId);
      if (activeViewRef.current === "runs") {
        syncBrowserUrl(
          {
            view: "runs",
            conversationId: null,
            taskId: null,
            runId,
            desk: selectedDeskFilterRef.current,
          },
          mode,
        );
      }
    },
    [syncBrowserUrl],
  );

  useEffect(() => {
    const onPopState = () => {
      const next = parseConsoleRoute(stripAppBasePath(window.location.pathname), window.location.search);
      activeViewRef.current = next.view;
      setActiveView(next.view);
      selectedDeskFilterRef.current = next.desk;
      setSelectedDeskFilter(next.desk);
      activeTaskIdRef.current = next.taskId;
      setActiveTaskId(next.taskId);
      activeRunIdRef.current = next.runId;
      setActiveRunId(next.runId);
      if (next.view === "chat" && next.conversationId !== null) {
        activeConvIdRef.current = next.conversationId;
        setActiveConvId(next.conversationId);
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  return {
    activeView,
    activeViewRef,
    activeConvId,
    setActiveConvId,
    activeConvIdRef,
    activeTaskId,
    activeTaskIdRef,
    activeRunId,
    activeRunIdRef,
    selectedDeskFilter,
    setSelectedDeskFilter,
    selectedDeskFilterRef,
    syncBrowserUrl,
    navigateView,
    selectConversation,
    selectTaskId,
    navigateToTask,
    selectRunId,
  };
}
