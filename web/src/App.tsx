import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Toaster, toast } from "sonner";
import { LoginUnlockView } from "@/components/auth/LoginUnlockView";
import { Composer, type PendingAttachment } from "@/components/chat/Composer";
import { ModelSelector } from "@/components/chat/ModelSelector";
import { MessageTimeline } from "@/components/chat/MessageTimeline";
import { CreateDeskDialog, DeskCwdDialog } from "@/components/desk/DeskDialogs";
import { RightInspector } from "@/components/inspector/RightInspector";
import { LeftSidebar } from "@/components/layout/LeftSidebar";
import { ThreeColumnFrame } from "@/components/layout/ThreeColumnFrame";
import { TopBar } from "@/components/layout/TopBar";
import { api, buildRawFileUrl, setUnauthorizedHandler } from "@/lib/api-client";
import { formatApiErrorZh } from "@/lib/labels";
import {
  closeInspectorDockTab,
  INITIAL_INSPECTOR_DOCK_STATE,
  type InspectorDockState,
  type InspectorDockTab,
  openInspectorDockTab,
} from "@/lib/inspector-dock";
import type { PrimaryView } from "@/lib/review-types";
import { subscribeConsoleEvents } from "@/lib/sse-client";
import {
  type ChatStreamState,
  EMPTY_CHAT_STREAM,
  routeWsEvent,
  type WsStreamRouteState,
} from "@/lib/stream-reducer";
import { useThemePreference } from "@/lib/theme";
import type {
  CommandsCatalog,
  ConversationSummary,
  DeskSummary,
  ModelsCatalog,
  PrincipalInfo,
  RuntimeSnapshot,
  WireConversationItem,
} from "@/lib/types";
import { ResponsesWsClient, type WsConnectionState, type WsServerEvent } from "@/lib/ws-client";
import { EventsTriggersView } from "@/views/events/EventsTriggersView";
import { MemoryJournalView } from "@/views/memory/MemoryJournalView";
import { RunsJobsView } from "@/views/runs-jobs/RunsJobsView";
import { SkillsMcpView } from "@/views/skills-mcp/SkillsMcpView";
import { SettingsDialog } from "@/views/settings/SettingsDialog";
import type { Location as SettingsLocation } from "@/views/settings/fields";
import { TasksView } from "@/views/tasks/TasksView";

const VIEW_PATH_MAP: Record<PrimaryView, string> = {
  chat: "/",
  tasks: "/tasks",
  runs: "/runs",
  memory: "/memory",
  events: "/events",
  "skills-mcp": "/skills-mcp",
};

function viewFromPathname(pathname: string): PrimaryView {
  const normalized = pathname.replace(/\/+$/, "") || "/";
  switch (normalized) {
    case "/tasks":
      return "tasks";
    case "/runs":
      return "runs";
    case "/memory":
      return "memory";
    case "/events":
      return "events";
    case "/skills-mcp":
      return "skills-mcp";
    default:
      return "chat";
  }
}

function buildOpenAiInput(text: string, attachments: PendingAttachment[]): unknown {
  if (attachments.length === 0) return text;
  const content: Array<Record<string, unknown>> = [];
  if (text.trim()) {
    content.push({ type: "input_text", text });
  }
  for (const att of attachments) {
    if (att.kind === "image") {
      content.push({ type: "input_image", image_url: att.dataUrl });
    } else {
      content.push({ type: "input_file", filename: att.file.name, file_data: att.dataUrl });
    }
  }
  return [{ type: "message", role: "user", content }];
}

function makeOptimisticUserItem(text: string, attachments: PendingAttachment[]): WireConversationItem {
  const content: WireConversationItem["content"] = [];
  if (text.trim()) content.push({ type: "input_text", text });
  for (const att of attachments) {
    if (att.kind === "image") content.push({ type: "input_image", image_url: att.dataUrl });
    else content.push({ type: "input_file", filename: att.file.name });
  }
  return {
    id: `opt_user_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    type: "message",
    role: "user",
    status: "completed",
    content,
  };
}

export function App() {
  const [theme, setTheme] = useThemePreference();

  // Auth & capabilities
  const [authStatus, setAuthStatus] = useState<"loading" | "unauthenticated" | "authenticated">("loading");
  const [settings, openSettings] = useState<SettingsLocation | null>(null);
  const [principal, setPrincipal] = useState<PrincipalInfo | undefined>();
  const [version, setVersion] = useState("0.0.0");

  // Layout & primary view state
  const [activeView, setActiveView] = useState<PrimaryView>(() =>
    typeof window !== "undefined" ? viewFromPathname(window.location.pathname) : "chat",
  );
  const [leftOpen, setLeftOpen] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth >= 768 : true,
  );
  const [rightOpen, setRightOpen] = useState(false);
  const [rightFullscreen, setRightFullscreen] = useState(false);
  const [dock, setDock] = useState<InspectorDockState>(INITIAL_INSPECTOR_DOCK_STATE);

  const navigateView = useCallback((view: PrimaryView) => {
    setActiveView(view);
    if (typeof window !== "undefined") {
      const targetPath = VIEW_PATH_MAP[view];
      if (window.location.pathname !== targetPath) {
        window.history.replaceState(null, "", targetPath);
      }
      if (window.innerWidth < 768) {
        setLeftOpen(false);
      }
    }
  }, []);

  useEffect(() => {
    const onPopState = () => setActiveView(viewFromPathname(window.location.pathname));
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  // Workspace data
  const [desks, setDesks] = useState<DeskSummary[]>([]);
  const [selectedDeskFilter, setSelectedDeskFilter] = useState<string | null>(null);
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [activeConvId, setActiveConvId] = useState<string | null>(null);
  const [runtime, setRuntime] = useState<RuntimeSnapshot | null>(null);
  const [modelsCatalog, setModelsCatalog] = useState<ModelsCatalog | null>(null);
  const [commands, setCommands] = useState<CommandsCatalog | null>(null);
  const [failedMcpCount, setFailedMcpCount] = useState(0);
  const [composerPrefill, setComposerPrefill] = useState<{ id: number; text: string } | null>(null);

  // Per-domain refresh tokens driven by SSE invalidations
  const [tasksTick, setTasksTick] = useState(0);
  const [runsTick, setRunsTick] = useState(0);
  const [memoryTick, setMemoryTick] = useState(0);
  const [eventsTick, setEventsTick] = useState(0);
  const [skillsMcpTick, setSkillsMcpTick] = useState(0);

  // Dialogs
  const [createDeskOpen, setCreateDeskOpen] = useState(false);
  const [editCwdDesk, setEditCwdDesk] = useState<DeskSummary | null>(null);

  // Active conversation timeline + WS state
  const [itemsLoading, setItemsLoading] = useState(false);
  const [hasOlderItems, setHasOlderItems] = useState(false);
  const [oldestItemCursor, setOldestItemCursor] = useState<string | null>(null);
  const [loadingOlderItems, setLoadingOlderItems] = useState(false);
  const [wsRoute, setWsRoute] = useState<WsStreamRouteState>(() => ({
    streamsByConv: new Map(),
    respToConv: new Map(),
  }));
  const [wsState, setWsState] = useState<WsConnectionState>("closed");

  const wsRef = useRef<ResponsesWsClient | null>(null);
  const wsRouteRef = useRef<WsStreamRouteState>(wsRoute);
  const activeConvIdRef = useRef<string | null>(null);
  const justCreatedConvIdRef = useRef<string | null>(null);
  const itemsAbortRef = useRef<AbortController | null>(null);
  const deletingConvIdsRef = useRef<Set<string>>(new Set());
  activeConvIdRef.current = activeConvId;

  const updateStreamForConv = useCallback((convId: string, updater: (prev: ChatStreamState) => ChatStreamState) => {
    const prevRoute = wsRouteRef.current;
    const streamsByConv = new Map(prevRoute.streamsByConv);
    const prevStream = streamsByConv.get(convId) ?? EMPTY_CHAT_STREAM;
    streamsByConv.set(convId, updater(prevStream));
    const nextRoute: WsStreamRouteState = { streamsByConv, respToConv: prevRoute.respToConv };
    wsRouteRef.current = nextRoute;
    setWsRoute(nextRoute);
  }, []);

  const chatStream = activeConvId ? (wsRoute.streamsByConv.get(activeConvId) ?? EMPTY_CHAT_STREAM) : EMPTY_CHAT_STREAM;

  const activeConversation = conversations.find((c) => c.id === activeConvId) ?? null;
  const defaultDeskForPrincipal = principal?.desks?.[0] ?? desks.find((d) => !d.archived)?.name ?? "default";
  const effectiveDesk = selectedDeskFilter ?? runtime?.desk ?? activeConversation?.desk ?? defaultDeskForPrincipal;
  const chatDesk = runtime?.desk ?? activeConversation?.desk ?? effectiveDesk;

  const navCounts = useMemo(() => {
    const scopeDesks = selectedDeskFilter ? desks.filter((d) => d.name === selectedDeskFilter) : desks.filter((d) => !d.archived);
    let waitingTasks = 0;
    let activeTasks = 0;
    let runningWork = 0;
    for (const d of scopeDesks) {
      waitingTasks += d.waitingDecisionTasks;
      activeTasks += d.activeTasks;
      runningWork += d.runningRuns + d.runningJobs;
    }
    return { waitingTasks, activeTasks, runningWork, failedMcp: failedMcpCount };
  }, [desks, selectedDeskFilter, failedMcpCount]);

  // Register global 401 -> lock handler
  useEffect(() => {
    setUnauthorizedHandler(() => {
      setAuthStatus("unauthenticated");
      setPrincipal(undefined);
    });
    return () => setUnauthorizedHandler(undefined);
  }, []);

  // Probe existing cookie session on boot
  useEffect(() => {
    api
      .probeSession()
      .then((res) => {
        if (res.version) setVersion(res.version);
        if (res.authenticated && res.principal) {
          setPrincipal(res.principal);
          setAuthStatus("authenticated");
        } else {
          setAuthStatus("unauthenticated");
        }
      })
      .catch(() => {
        setAuthStatus("unauthenticated");
      });
  }, []);

  const refreshDesks = useCallback(async () => {
    try {
      const { desks: next } = await api.listDesks();
      setDesks(next);
    } catch {
      // Keep existing list on transient errors.
    }
  }, []);

  const refreshConversations = useCallback(async () => {
    try {
      const { conversations: next } = await api.listConversations({ limit: 150 });
      setConversations(next);
      return next;
    } catch {
      return undefined;
    }
  }, []);

  const refreshRuntime = useCallback(async (convId: string) => {
    if (deletingConvIdsRef.current.has(convId)) return;
    try {
      const snap = await api.getRuntime(convId);
      if (activeConvIdRef.current === convId && !deletingConvIdsRef.current.has(convId)) {
        setRuntime(snap);
      }
    } catch {
      // Non-fatal.
    }
  }, []);

  const loadConversationItems = useCallback(
    async (convId: string, showSpinner: boolean) => {
      if (showSpinner) {
        itemsAbortRef.current?.abort();
        itemsAbortRef.current = new AbortController();
        setItemsLoading(true);
      }
      const signal = showSpinner ? itemsAbortRef.current?.signal : undefined;
      try {
        // Load the latest page newest-first so conversations exceeding 100 items never hide recent replies.
        const page = await api.listConversationItems(convId, { order: "desc", limit: 100, signal });
        if (activeConvIdRef.current !== convId || signal?.aborted) return;
        const latestChronological = [...page.data].reverse();
        if (showSpinner) {
          setHasOlderItems(page.has_more);
          setOldestItemCursor(page.last_id ?? page.data.at(-1)?.id ?? null);
        }
        updateStreamForConv(convId, (prev) => {
          if (showSpinner || prev.items.length === 0) {
            return {
              items: latestChronological,
              activeResponseId: prev.streaming ? prev.activeResponseId : null,
              streaming: prev.streaming,
            };
          }
          // Preserve already-expanded older history when refreshing after a turn completes.
          const latestIds = new Set(latestChronological.map((item) => item.id));
          const firstLatestId = latestChronological[0]?.id;
          const firstLatestIndex = firstLatestId ? prev.items.findIndex((item) => item.id === firstLatestId) : -1;
          const preservedOlder =
            firstLatestIndex > 0 ? prev.items.slice(0, firstLatestIndex).filter((item) => !latestIds.has(item.id)) : [];
          return {
            items: preservedOlder.length > 0 ? [...preservedOlder, ...latestChronological] : latestChronological,
            activeResponseId: prev.streaming ? prev.activeResponseId : null,
            streaming: prev.streaming,
          };
        });
      } catch (err) {
        if (signal?.aborted) return;
        if (showSpinner) toast.error(formatApiErrorZh(err, "加载历史消息失败"));
      } finally {
        if (showSpinner && activeConvIdRef.current === convId && !signal?.aborted) setItemsLoading(false);
      }
    },
    [updateStreamForConv],
  );

  const handleLoadOlderItems = useCallback(async () => {
    const convId = activeConvIdRef.current;
    if (!convId || !oldestItemCursor || loadingOlderItems) return;
    setLoadingOlderItems(true);
    try {
      const page = await api.listConversationItems(convId, {
        order: "desc",
        limit: 100,
        after: oldestItemCursor,
      });
      if (activeConvIdRef.current !== convId) return;
      const olderChronological = [...page.data].reverse();
      setHasOlderItems(page.has_more);
      setOldestItemCursor(page.last_id ?? page.data.at(-1)?.id ?? null);
      if (olderChronological.length > 0) {
        updateStreamForConv(convId, (prev) => {
          const existingIds = new Set(prev.items.map((item) => item.id));
          const uniqueOlder = olderChronological.filter((item) => !existingIds.has(item.id));
          return { ...prev, items: [...uniqueOlder, ...prev.items] };
        });
      }
    } catch (err) {
      toast.error(formatApiErrorZh(err, "加载更早消息失败"));
    } finally {
      setLoadingOlderItems(false);
    }
  }, [loadingOlderItems, oldestItemCursor, updateStreamForConv]);

  // Bootstrap workspace data, WebSocket, and global SSE once authenticated
  useEffect(() => {
    if (authStatus !== "authenticated") return;
    let disposed = false;

    void (async () => {
      const [_, convs] = await Promise.all([
        refreshDesks(),
        refreshConversations(),
        api.listModels().then(setModelsCatalog).catch(() => undefined),
        api.getCommands().then(setCommands).catch(() => undefined),
        api
          .getMcpStatus()
          .then((res) => setFailedMcpCount(res.servers.filter((s) => s.enabled && s.state === "failed").length))
          .catch(() => undefined),
      ]);
      if (disposed) return;
      if (convs && convs.length > 0 && !activeConvIdRef.current) {
        setActiveConvId(convs[0]!.id);
      }
    })();

    const ws = new ResponsesWsClient();
    wsRef.current = ws;
    const unsubState = ws.onState(setWsState);
    const unsubReconnect = ws.onReconnect(() => {
      void refreshConversations();
      if (activeConvIdRef.current) {
        void loadConversationItems(activeConvIdRef.current, false);
        void refreshRuntime(activeConvIdRef.current);
      }
    });
    const unsubEvents = ws.onEvent((event: WsServerEvent) => {
      if (event.type === "response.steer.accepted") {
        toast.success("已接收插话引导，将在当前步骤后生效");
        return;
      }
      if (event.type === "response.steer.failed") {
        const errObj = event.error as { message?: string } | undefined;
        toast.error(errObj?.message ?? (typeof event.message === "string" ? event.message : "插话引导未能送达"));
        return;
      }

      const routed = routeWsEvent(wsRouteRef.current, activeConvIdRef.current, event);
      if (routed.nextState !== wsRouteRef.current) {
        wsRouteRef.current = routed.nextState;
        setWsRoute(routed.nextState);
      }

      if (routed.errorMessage) {
        if (!routed.eventConvId || routed.eventConvId === activeConvIdRef.current) {
          toast.error(routed.errorMessage);
        }
        return;
      }

      if (!routed.isTerminal || !routed.eventConvId) return;
      if (routed.eventConvId === activeConvIdRef.current) {
        void loadConversationItems(routed.eventConvId, false);
        void refreshRuntime(routed.eventConvId);
        void api
          .setConversationRead(routed.eventConvId, "read", routed.responseId)
          .catch(() => undefined)
          .finally(() => void refreshConversations());
      } else {
        void refreshConversations();
      }
    });
    ws.connect();

    const unsubSse = subscribeConsoleEvents({
      onEvent: (event) => {
        if (event.type === "desk.updated") {
          void refreshDesks();
          if (activeConvIdRef.current) void refreshRuntime(activeConvIdRef.current);
        } else if (event.type === "conversation.updated") {
          if (event.reason === "deleted" || deletingConvIdsRef.current.has(event.conversationId)) {
            void refreshConversations().then((next) => {
              if (activeConvIdRef.current === event.conversationId) {
                const fallbackId = next?.[0]?.id ?? null;
                activeConvIdRef.current = fallbackId;
                setActiveConvId(fallbackId);
              }
            });
          } else {
            void refreshConversations();
            if (event.conversationId === activeConvIdRef.current) {
              void refreshRuntime(event.conversationId);
            }
          }
        } else if (event.type === "task.updated") {
          void refreshDesks();
          setTasksTick((n) => n + 1);
          if (activeConvIdRef.current) void refreshRuntime(activeConvIdRef.current);
        } else if (event.type === "run.updated" || event.type === "job.updated") {
          void refreshDesks();
          setRunsTick((n) => n + 1);
          if (event.taskId) setTasksTick((n) => n + 1);
        } else if (event.type === "assets.updated") {
          if (event.kind === "memory" || event.kind === "journal") setMemoryTick((n) => n + 1);
          else if (event.kind === "events") setEventsTick((n) => n + 1);
          else setSkillsMcpTick((n) => n + 1);
        } else if (event.type === "runtime.notice") {
          if (event.level === "error") toast.error(event.message);
          else if (event.level === "warn") toast.warning(event.message);
          else toast.info(event.message);
        }
      },
      onReconnect: () => {
        void refreshDesks();
        void refreshConversations();
        setTasksTick((n) => n + 1);
        setRunsTick((n) => n + 1);
        setMemoryTick((n) => n + 1);
        setEventsTick((n) => n + 1);
        setSkillsMcpTick((n) => n + 1);
        if (activeConvIdRef.current) {
          void loadConversationItems(activeConvIdRef.current, false);
          void refreshRuntime(activeConvIdRef.current);
        }
      },
    });

    return () => {
      disposed = true;
      unsubState();
      unsubReconnect();
      unsubEvents();
      unsubSse();
      itemsAbortRef.current?.abort();
      ws.disconnect();
      wsRef.current = null;
    };
  }, [authStatus, loadConversationItems, refreshConversations, refreshDesks, refreshRuntime]);

  // Switch active conversation subscription and load items/runtime
  useEffect(() => {
    if (authStatus !== "authenticated" || !activeConvId) {
      itemsAbortRef.current?.abort();
      setRuntime(null);
      setHasOlderItems(false);
      setOldestItemCursor(null);
      return;
    }
    const ws = wsRef.current;
    ws?.subscribeConversation(activeConvId);
    const isJustCreated = justCreatedConvIdRef.current === activeConvId;
    if (isJustCreated) {
      justCreatedConvIdRef.current = null;
    }
    const existingStream = wsRouteRef.current.streamsByConv.get(activeConvId);
    setHasOlderItems(false);
    setOldestItemCursor(null);
    if (!isJustCreated && !existingStream?.streaming) {
      void loadConversationItems(activeConvId, true);
    } else if (!isJustCreated) {
      void loadConversationItems(activeConvId, false);
    }
    void refreshRuntime(activeConvId);

    const conv = conversations.find((c) => c.id === activeConvId);
    if (conv?.unread) {
      void api
        .setConversationRead(activeConvId, "read", conv.latestResponseId ?? undefined)
        .then(() => refreshConversations())
        .catch(() => undefined);
    }

    return () => {
      ws?.unsubscribeConversation(activeConvId);
    };
  }, [activeConvId, authStatus]);

  const handleCreateConversation = useCallback(async (): Promise<string | null> => {
    try {
      const targetDesk = selectedDeskFilter ?? undefined;
      const created = await api.createConversation(targetDesk ? { desk: targetDesk } : undefined);
      if (targetDesk && targetDesk !== "default") {
        await api.bindConversationDesk(created.id, targetDesk);
      }
      await refreshConversations();
      justCreatedConvIdRef.current = created.id;
      setActiveConvId(created.id);
      navigateView("chat");
      return created.id;
    } catch (err) {
      toast.error(formatApiErrorZh(err, "新建对话失败"));
      return null;
    }
  }, [refreshConversations, selectedDeskFilter]);

  const fullAccess = !!principal && (principal.local || !principal.desks);
  useEffect(() => {
    if (authStatus !== "authenticated") openSettings(null);
  }, [authStatus]);
  const refreshModels = useCallback(async () => setModelsCatalog(await api.listModels()), []);
  // Keyboard shortcuts: Ctrl/Cmd+B (sidebar), Ctrl/Cmd+N (new conversation)
  useEffect(() => {
    if (authStatus !== "authenticated") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      if (document.querySelector('[role="dialog"]')) return;
      if (e.key === ",") {
        e.preventDefault();
        openSettings({ section: "status" });
        return;
      }
      if (e.key.toLowerCase() === "b") {
        e.preventDefault();
        setLeftOpen((v) => !v);
      } else if (e.key.toLowerCase() === "n" && !e.shiftKey) {
        e.preventDefault();
        void handleCreateConversation();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [authStatus, handleCreateConversation]);

  const openDockTab = useCallback((tab: InspectorDockTab) => {
    setDock((prev) => openInspectorDockTab(prev, tab));
    setRightOpen(true);
  }, []);

  const openPreviewForDesk = useCallback(
    (targetDesk: string, scope: "cwd" | "desk", path: string) => {
      const cleaned = path.replace(/^\/+/, "");
      const title = cleaned.split("/").pop() ?? cleaned;
      openDockTab({
        id: `doc:${targetDesk}:${scope}:${cleaned}`,
        kind: "document",
        title,
        doc: {
          desk: targetDesk,
          scope,
          path: cleaned,
          title,
          rawUrl: buildRawFileUrl(targetDesk, scope, cleaned),
        },
      });
    },
    [openDockTab],
  );

  const handleOpenPreview = useCallback(
    (scope: "cwd" | "desk", path: string) => openPreviewForDesk(effectiveDesk, scope, path),
    [effectiveDesk, openPreviewForDesk],
  );

  const handleOpenChatPreview = useCallback(
    (scope: "cwd" | "desk", path: string) => openPreviewForDesk(chatDesk, scope, path),
    [chatDesk, openPreviewForDesk],
  );

  const handleInspectRunLog = useCallback(
    (runId: string) => {
      openDockTab({
        id: `log:run:${effectiveDesk}:${runId}`,
        kind: "log",
        title: runId,
        desk: effectiveDesk,
        targetKind: "run",
        targetId: runId,
        stream: "output",
      });
    },
    [effectiveDesk, openDockTab],
  );

  const handleInspectJobLog = useCallback(
    (jobId: string) => {
      openDockTab({
        id: `log:job:${effectiveDesk}:${jobId}`,
        kind: "log",
        title: `job:${jobId.slice(0, 6)}`,
        desk: effectiveDesk,
        targetKind: "job",
        targetId: jobId,
      });
    },
    [effectiveDesk, openDockTab],
  );

  const handleContinueInChat = useCallback(
    (prompt: string) => {
      navigateView("chat");
      setComposerPrefill({ id: Date.now(), text: prompt });
    },
    [navigateView],
  );

  const handleSend = async (payload: {
    text: string;
    attachments: PendingAttachment[];
    mode: "normal" | "steer" | "followup";
  }) => {
    let convId = activeConvId;
    if (!convId) {
      convId = await handleCreateConversation();
      if (!convId) throw new Error("无法创建对话");
    }
    const ws = wsRef.current;
    if (!ws || ws.getState() !== "open") {
      toast.error("实时连接尚未就绪，请稍候重试");
      throw new Error("ws not open");
    }

    const input = buildOpenAiInput(payload.text, payload.attachments);
    const optimistic = makeOptimisticUserItem(payload.text, payload.attachments);

    if (payload.mode === "steer" && chatStream.activeResponseId) {
      const sent = ws.steerResponse({ previousResponseId: chatStream.activeResponseId, input });
      if (!sent) {
        toast.error("发送插话引导失败");
        throw new Error("steer failed");
      }
      updateStreamForConv(convId, (prev) => ({ ...prev, items: [...prev.items, optimistic] }));
      return;
    }

    const sent = ws.createResponse({ conversation: convId, input, streamId: convId });
    if (!sent) {
      toast.error("发送消息失败");
      throw new Error("create failed");
    }
    updateStreamForConv(convId, (prev) => ({
      ...prev,
      streaming: true,
      items: [...prev.items, optimistic],
    }));
  };

  const closeMobileSidebar = useCallback(() => {
    if (typeof window !== "undefined" && window.innerWidth < 768) {
      setLeftOpen(false);
    }
  }, []);

  const handleSelectDeskFilter = useCallback(
    (nextDesk: string | null) => {
      setSelectedDeskFilter(nextDesk);
      if (nextDesk !== null && activeView === "chat") {
        const current = conversations.find((c) => c.id === activeConvIdRef.current);
        if (current && current.desk !== nextDesk) {
          const matching = conversations.find((c) => c.desk === nextDesk);
          setActiveConvId(matching?.id ?? null);
        }
      }
    },
    [activeView, conversations],
  );

  const handleStop = () => {
    const ws = wsRef.current;
    const convId = activeConvId;
    if (!ws || !convId) return;
    ws.cancelResponse(chatStream.activeResponseId ?? undefined);
    updateStreamForConv(convId, (prev) => ({ ...prev, streaming: false, activeResponseId: null }));
    toast.info("已请求停止当前聊天回合");
    setTimeout(() => {
      void loadConversationItems(convId, false);
      void refreshRuntime(convId);
      void refreshConversations();
    }, 400);
  };

  const handleMcpUpdated = useCallback((servers: Array<{ enabled: boolean; state: string }>) => {
    setFailedMcpCount(servers.filter((s) => s.enabled && s.state === "failed").length);
  }, []);

  if (authStatus === "loading") {
    return (
      <>
        <div className="flex h-full w-full items-center justify-center bg-background text-xs text-muted-foreground">
          正在连接 Pipiclaw…
        </div>
        <Toaster position="bottom-right" richColors theme={theme} />
      </>
    );
  }

  if (authStatus === "unauthenticated") {
    return (
      <>
        <LoginUnlockView
          version={version}
          theme={theme}
          onThemeChange={setTheme}
          onLogin={async (key) => {
            const res = await api.login(key);
            setPrincipal(res.principal);
            setAuthStatus("authenticated");
            toast.success(`已解锁工作台（${res.principal?.name ?? "web"}）`);
          }}
        />
        <Toaster position="bottom-right" richColors theme={theme} />
      </>
    );
  }

  const isTurnBusy = chatStream.streaming || Boolean(runtime && runtime.turnPhase !== "idle");

  return (
    <>
      <ThreeColumnFrame
        leftOpen={leftOpen}
        onLeftOpenChange={setLeftOpen}
        rightOpen={rightOpen}
        onRightOpenChange={(open) => {
          setRightOpen(open);
          if (!open) setRightFullscreen(false);
        }}
        rightFullscreen={rightFullscreen}
        sidebar={
          <LeftSidebar
            onSettings={() => {
              closeMobileSidebar();
              openSettings({ section: "status" });
            }}
            onClose={() => setLeftOpen(false)}
            activeView={activeView}
            onSelectView={navigateView}
            navCounts={navCounts}
            desks={desks}
            selectedDeskFilter={selectedDeskFilter}
            onSelectDeskFilter={handleSelectDeskFilter}
            conversations={conversations}
            activeConversationId={activeConvId}
            onSelectConversation={(id) => {
              setActiveConvId(id);
              navigateView("chat");
            }}
            onNewConversation={() => void handleCreateConversation()}
            onRenameConversation={async (id, title) => {
              await api.patchConversation(id, { title });
              await refreshConversations();
            }}
            onTogglePinConversation={async (id, pinned) => {
              await api.patchConversation(id, { pinned });
              await refreshConversations();
            }}
            onToggleUnreadConversation={async (id, unread) => {
              await api.setConversationRead(id, unread ? "unread" : "read");
              await refreshConversations();
            }}
            onDeleteConversation={async (id) => {
              deletingConvIdsRef.current.add(id);
              try {
                await api.deleteConversation(id);
                const prevRoute = wsRouteRef.current;
                const streamsByConv = new Map(prevRoute.streamsByConv);
                const respToConv = new Map(prevRoute.respToConv);
                streamsByConv.delete(id);
                for (const [respId, mappedConv] of respToConv) {
                  if (mappedConv === id) respToConv.delete(respId);
                }
                const nextRoute = { streamsByConv, respToConv };
                wsRouteRef.current = nextRoute;
                setWsRoute(nextRoute);
                if (activeConvIdRef.current === id) {
                  const fallbackId = conversations.find((c) => c.id !== id)?.id ?? null;
                  activeConvIdRef.current = fallbackId;
                  setActiveConvId(fallbackId);
                  setRuntime(null);
                }
                const next = await refreshConversations();
                if (activeConvIdRef.current === id) {
                  const fallbackId = next?.[0]?.id ?? null;
                  activeConvIdRef.current = fallbackId;
                  setActiveConvId(fallbackId);
                }
                toast.success("已删除对话");
                setTimeout(() => {
                  deletingConvIdsRef.current.delete(id);
                }, 1500);
              } catch (err) {
                deletingConvIdsRef.current.delete(id);
                toast.error(formatApiErrorZh(err, "删除失败"));
              }
            }}
            onOpenCreateDesk={() => {
              closeMobileSidebar();
              setCreateDeskOpen(true);
            }}
            onOpenDeskCwd={(desk) => {
              closeMobileSidebar();
              setEditCwdDesk(desk);
            }}
            onArchiveDesk={async (desk) => {
              try {
                await api.archiveDesk(desk.name);
                if (selectedDeskFilter === desk.name) setSelectedDeskFilter(null);
                await refreshDesks();
                toast.success(`已归档工位「${desk.name}」`);
              } catch (err) {
                toast.error(formatApiErrorZh(err, "归档失败"));
              }
            }}
            onUnarchiveDesk={async (desk) => {
              try {
                await api.unarchiveDesk(desk.name);
                await refreshDesks();
                toast.success(`已恢复工位「${desk.name}」`);
              } catch (err) {
                toast.error(formatApiErrorZh(err, "恢复失败"));
              }
            }}
            principal={principal}
            version={version}
            theme={theme}
            onThemeChange={setTheme}
            onLogout={async () => {
              await api.logout().catch(() => undefined);
              setAuthStatus("unauthenticated");
              setPrincipal(undefined);
              setActiveConvId(null);
              toast.info("已退出登录");
            }}
          />
        }
        main={
          <>
            {/* Keep chat mounted across view switches so active WS streaming and composer draft survive */}
            <div className={activeView === "chat" ? "@container/chat flex h-full min-h-0 flex-col" : "hidden"}>
              <TopBar
                leftOpen={leftOpen}
                onToggleLeft={() => setLeftOpen((v) => !v)}
                rightOpen={rightOpen}
                onToggleRight={() => {
                  setRightOpen((v) => !v);
                  setRightFullscreen(false);
                }}
                onOpenContextInspector={() => {
                  setDock((prev) => ({ ...prev, activeTabId: "context" }));
                  setRightOpen(true);
                }}
                conversation={activeConversation}
                desks={desks}
                runtime={runtime}
                wsState={wsState}
                onRenameConversation={async (title) => {
                  if (!activeConvId) return;
                  await api.patchConversation(activeConvId, { title });
                  await refreshConversations();
                }}
                onBindDesk={async (desk) => {
                  if (!activeConvId) return;
                  try {
                    await api.bindConversationDesk(activeConvId, desk);
                    await Promise.all([refreshConversations(), refreshRuntime(activeConvId), refreshDesks()]);
                    toast.success(`已切换工位至「${desk}」`);
                  } catch (err) {
                    toast.error(formatApiErrorZh(err, "切换工位失败"));
                  }
                }}
                onNewSession={async () => {
                  if (!activeConvId) return;
                  try {
                    const res = await api.startNewSession(activeConvId);
                    await refreshRuntime(activeConvId);
                    toast.success(`已开启新会话（${res.sessionId.slice(0, 8)}）`);
                  } catch (err) {
                    toast.error(formatApiErrorZh(err, "开启新会话失败"));
                  }
                }}
                onCompact={async () => {
                  if (!activeConvId) return;
                  try {
                    const res = await api.compactSession(activeConvId);
                    await refreshRuntime(activeConvId);
                    toast.success(
                      res.tokensBefore !== undefined
                        ? `已压缩上下文（${res.tokensBefore} → ${res.estimatedTokensAfter ?? "?"} tokens）`
                        : "已压缩当前会话上下文",
                    );
                  } catch (err) {
                    toast.error(formatApiErrorZh(err, "压缩上下文失败"));
                  }
                }}
                onReload={async () => {
                  if (!activeConvId) return;
                  try {
                    const res = await api.reloadSession(activeConvId);
                    await Promise.all([
                      refreshRuntime(activeConvId),
                      api.listModels().then(setModelsCatalog).catch(() => undefined),
                    ]);
                    toast.success(
                      res.warnings.length > 0 ? `重载完成（${res.warnings.length} 条提醒）` : "已热重载技能与配置",
                    );
                  } catch (err) {
                    toast.error(formatApiErrorZh(err, "热重载失败"));
                  }
                }}
              />

              {fullAccess && modelsCatalog?.models.length === 0 && (
                <div className="flex flex-wrap justify-center gap-2 bg-muted px-3 py-2 text-ui text-muted-foreground">
                  暂无可用模型。
                  <button
                    type="button"
                    className="cursor-pointer font-medium text-foreground underline underline-offset-4"
                    onClick={() => openSettings({ section: "providers", adding: "choose" })}
                  >
                    添加模型供应商
                  </button>
                </div>
              )}
              <MessageTimeline
                desk={chatDesk}
                items={chatStream.items}
                loading={itemsLoading}
                streaming={chatStream.streaming}
                hasOlder={hasOlderItems}
                loadingOlder={loadingOlderItems}
                onLoadOlder={() => void handleLoadOlderItems()}
                onPreviewDocument={handleOpenChatPreview}
              />

              <Composer
                conversationId={activeConvId}
                busy={isTurnBusy}
                welcomeDesk={!itemsLoading && !isTurnBusy && !chatStream.items.length ? chatDesk : undefined}
                onQuickPrompt={(prompt) => void handleSend({ text: prompt, attachments: [], mode: "normal" })}
                modelSelector={
                  activeConversation &&
                  runtime && (
                    <ModelSelector
                      canSetDefault={fullAccess}
                      runtime={runtime}
                      modelsCatalog={modelsCatalog}
                      isBusy={isTurnBusy || activeConversation.turnPhase !== "idle"}
                      onUpdateRuntime={async (patch) => {
                        try {
                          const next = await api.updateRuntime(activeConversation.id, patch);
                          if (activeConvIdRef.current === activeConversation.id) setRuntime(next);
                          if (patch.setDefault)
                            void api
                              .listModels()
                              .then(setModelsCatalog)
                              .catch(() => undefined);
                          toast.success(patch.setDefault ? "已更新并保存为全局默认" : "已切换当前会话配置");
                        } catch (err) {
                          toast.error(formatApiErrorZh(err, "更新运行配置失败"));
                        }
                      }}
                    />
                  )
                }
                commands={commands}
                prefill={composerPrefill}
                onSend={handleSend}
                onStop={handleStop}
              />
            </div>

            {activeView === "tasks" && (
              <TasksView
                key={effectiveDesk}
                desk={effectiveDesk}
                activeConversationId={activeConvId}
                refreshToken={tasksTick}
                leftOpen={leftOpen}
                onToggleLeft={() => setLeftOpen((v) => !v)}
                rightOpen={rightOpen}
                onToggleRight={() => {
                  setRightOpen((v) => !v);
                  setRightFullscreen(false);
                }}
                onInspectRunLog={handleInspectRunLog}
                onInspectJobLog={handleInspectJobLog}
                onOpenMarkdownPreview={handleOpenPreview}
                onTasksChanged={() => void refreshDesks()}
              />
            )}

            {activeView === "runs" && (
              <RunsJobsView
                key={effectiveDesk}
                desk={effectiveDesk}
                refreshToken={runsTick}
                leftOpen={leftOpen}
                onToggleLeft={() => setLeftOpen((v) => !v)}
                rightOpen={rightOpen}
                onToggleRight={() => {
                  setRightOpen((v) => !v);
                  setRightFullscreen(false);
                }}
                onInspectRunLog={handleInspectRunLog}
                onInspectJobLog={handleInspectJobLog}
                onContinueInChat={handleContinueInChat}
                onChanged={() => void refreshDesks()}
              />
            )}

            {activeView === "memory" && (
              <MemoryJournalView
                key={effectiveDesk}
                desk={effectiveDesk}
                refreshToken={memoryTick}
                leftOpen={leftOpen}
                onToggleLeft={() => setLeftOpen((v) => !v)}
                rightOpen={rightOpen}
                onToggleRight={() => {
                  setRightOpen((v) => !v);
                  setRightFullscreen(false);
                }}
                onOpenMarkdownPreview={handleOpenPreview}
              />
            )}

            {activeView === "events" && (
              <EventsTriggersView
                key={effectiveDesk}
                desk={effectiveDesk}
                refreshToken={eventsTick}
                leftOpen={leftOpen}
                onToggleLeft={() => setLeftOpen((v) => !v)}
                rightOpen={rightOpen}
                onToggleRight={() => {
                  setRightOpen((v) => !v);
                  setRightFullscreen(false);
                }}
              />
            )}

            {activeView === "skills-mcp" && (
              <SkillsMcpView
                onManage={
                  fullAccess
                    ? (id) => openSettings(id ? { section: "mcp", id } : { section: "mcp", adding: "server" })
                    : undefined
                }
                refreshToken={skillsMcpTick}
                leftOpen={leftOpen}
                onToggleLeft={() => setLeftOpen((v) => !v)}
                rightOpen={rightOpen}
                onToggleRight={() => {
                  setRightOpen((v) => !v);
                  setRightFullscreen(false);
                }}
                onMcpUpdated={handleMcpUpdated}
              />
            )}
          </>
        }
        inspector={(() => {
          const inspectorDesk = activeView === "chat" ? chatDesk : effectiveDesk;
          const inspectorConversationId =
            activeConversation && activeConversation.desk === inspectorDesk ? activeConvId : null;
          const inspectorDeskSummary = desks.find((d) => d.name === inspectorDesk) ?? null;
          return (
            <RightInspector
              dock={dock}
              onSelectTab={(tabId) => setDock((prev) => ({ ...prev, activeTabId: tabId }))}
              onCloseTab={(tabId) => setDock((prev) => closeInspectorDockTab(prev, tabId))}
              fullscreen={rightFullscreen}
              onToggleFullscreen={() => setRightFullscreen((v) => !v)}
              onClose={() => {
                setRightOpen(false);
                setRightFullscreen(false);
              }}
              desk={inspectorDesk}
              deskSummary={inspectorDeskSummary}
              conversationId={inspectorConversationId}
              runtime={runtime}
              onSelectPreviewDoc={handleOpenPreview}
              onNavigateView={navigateView}
              onContinueInChat={handleContinueInChat}
            />
          );
        })()}
      />

      <CreateDeskDialog
        open={createDeskOpen}
        onOpenChange={setCreateDeskOpen}
        onCreate={async (name, cwd) => {
          await api.createDesk(name, cwd);
          await refreshDesks();
          setSelectedDeskFilter(name.toLowerCase());
          toast.success(`已创建工位「${name}」`);
        }}
      />

      <DeskCwdDialog
        desk={editCwdDesk}
        onOpenChange={(open) => {
          if (!open) setEditCwdDesk(null);
        }}
        onSave={async (deskName, cwd) => {
          await api.setDeskCwd(deskName, cwd);
          await refreshDesks();
          if (activeConvId) await refreshRuntime(activeConvId);
          toast.success(cwd ? `已更新工位「${deskName}」工作目录` : `已恢复工位「${deskName}」默认目录`);
        }}
      />
      {settings && (
        <SettingsDialog
          initial={settings}
          full={fullAccess}
          version={version}
          close={() => openSettings(null)}
          theme={theme}
          setTheme={setTheme}
          models={modelsCatalog}
          busy={isTurnBusy}
          refreshModels={refreshModels}
          refresh={async (section) => {
            if (section === "mcp") setSkillsMcpTick((n) => n + 1);
            if (section === "providers" || section === "model") {
              await refreshModels();
              if (activeConvId) await refreshRuntime(activeConvId);
            }
          }}
          reload={
            activeConvId && runtime?.activeRunner
              ? async () => {
                  const res = await api.reloadSession(activeConvId);
                  await refreshRuntime(activeConvId);
                  if (res.warnings.length) toast.warning(`重载有 ${res.warnings.length} 条提醒`);
                }
              : undefined
          }
        />
      )}
      <Toaster position="bottom-right" richColors theme={theme} />
    </>
  );
}
