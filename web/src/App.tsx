import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Toaster, toast } from "sonner";
import { LoginUnlockView } from "@/components/auth/LoginUnlockView";
import type { PendingAttachment } from "@/components/chat/Composer";
import { RightInspector } from "@/components/inspector/RightInspector";
import { buildOpenAiInput, ConsoleChatPane, makeOptimisticUserItem } from "@/components/layout/ConsoleChatPane";
import { ConsoleDialogs } from "@/components/layout/ConsoleDialogs";
import { ConsoleSecondaryViews } from "@/components/layout/ConsoleSecondaryViews";
import { LeftSidebar } from "@/components/layout/LeftSidebar";
import { ThreeColumnFrame } from "@/components/layout/ThreeColumnFrame";
import { api, buildRawFileUrl, setUnauthorizedHandler } from "@/lib/api-client";
import {
  closeAllClosableInspectorDockTabs,
  closeInspectorDockTab,
  closeOtherInspectorDockTabs,
  INITIAL_INSPECTOR_DOCK_STATE,
  type InspectorDockState,
  type InspectorDockTab,
  openInspectorDockTab,
} from "@/lib/inspector-dock";
import { formatApiErrorZh } from "@/lib/labels";
import { formatConsoleTitle } from "@/lib/route";
import { EMPTY_CHAT_STREAM } from "@/lib/stream-reducer";
import { useThemePreference } from "@/lib/theme";
import type {
  CommandsCatalog,
  ConversationSummary,
  DeskSummary,
  ModelsCatalog,
  PrincipalInfo,
  RuntimeSnapshot,
} from "@/lib/types";
import { useConsoleRoute } from "@/lib/use-console-route";
import { useConsoleSync } from "@/lib/use-console-sync";
import type { Location as SettingsLocation } from "@/views/settings/fields";

export function App() {
  const [theme, setTheme] = useThemePreference();

  // Auth & capabilities
  const [authStatus, setAuthStatus] = useState<"loading" | "unauthenticated" | "authenticated">("loading");
  const [settings, openSettings] = useState<SettingsLocation | null>(null);
  const [principal, setPrincipal] = useState<PrincipalInfo | undefined>();
  const [version, setVersion] = useState("0.0.0");

  // Layout state
  const [leftOpen, setLeftOpen] = useState(() => (typeof window !== "undefined" ? window.innerWidth >= 1024 : true));
  const [rightOpen, setRightOpen] = useState(false);
  const [rightFullscreen, setRightFullscreen] = useState(false);
  const [dock, setDock] = useState<InspectorDockState>(INITIAL_INSPECTOR_DOCK_STATE);

  const closeMobileSidebar = useCallback(() => {
    if (typeof window !== "undefined" && window.innerWidth < 1024) {
      setLeftOpen(false);
    }
  }, []);

  const {
    activeView,
    activeViewRef,
    activeConvId,
    setActiveConvId,
    activeConvIdRef,
    activeTaskId,
    activeTaskIdRef,
    selectedDeskFilter,
    setSelectedDeskFilter,
    selectedDeskFilterRef,
    syncBrowserUrl,
    navigateView,
    selectConversation,
    selectTaskId: handleSelectTaskId,
  } = useConsoleRoute(closeMobileSidebar);

  // Workspace data
  const [desks, setDesks] = useState<DeskSummary[]>([]);
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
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

  // Active conversation timeline pagination
  const [itemsLoading, setItemsLoading] = useState(false);
  const [hasOlderItems, setHasOlderItems] = useState(false);
  const [oldestItemCursor, setOldestItemCursor] = useState<string | null>(null);
  const [loadingOlderItems, setLoadingOlderItems] = useState(false);

  const justCreatedConvIdRef = useRef<string | null>(null);
  const itemsAbortRef = useRef<AbortController | null>(null);
  const deletingConvIdsRef = useRef<Set<string>>(new Set());
  const loadItemsRef = useRef<(convId: string, showSpinner: boolean, replace?: boolean) => Promise<void>>(
    async () => undefined,
  );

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

  const bumpTasks = useCallback(() => setTasksTick((n) => n + 1), []);
  const bumpRuns = useCallback(() => setRunsTick((n) => n + 1), []);
  const bumpMemory = useCallback(() => setMemoryTick((n) => n + 1), []);
  const bumpEvents = useCallback(() => setEventsTick((n) => n + 1), []);
  const bumpSkillsMcp = useCallback(() => setSkillsMcpTick((n) => n + 1), []);
  const abortItems = useCallback(() => itemsAbortRef.current?.abort(), []);

  const handleBootstrapped = useCallback(
    async (isDisposed: () => boolean) => {
      const [, convs] = await Promise.all([
        refreshDesks(),
        refreshConversations(),
        api
          .listModels()
          .then(setModelsCatalog)
          .catch(() => undefined),
        api
          .getCommands()
          .then(setCommands)
          .catch(() => undefined),
        api
          .getMcpStatus()
          .then((res) => setFailedMcpCount(res.servers.filter((s) => s.enabled && s.state === "failed").length))
          .catch(() => undefined),
      ]);
      if (isDisposed()) return;
      if (convs && convs.length > 0) {
        const currentId = activeConvIdRef.current;
        const stillExists = currentId ? convs.some((c) => c.id === currentId) : false;
        const nextId = stillExists ? currentId : convs[0]!.id;
        if (nextId !== currentId) {
          activeConvIdRef.current = nextId;
          setActiveConvId(nextId);
        }
        if (activeViewRef.current === "chat" && nextId) {
          syncBrowserUrl(
            {
              view: "chat",
              conversationId: nextId,
              taskId: null,
              desk: selectedDeskFilterRef.current,
            },
            "replace",
          );
        }
      } else if (activeConvIdRef.current) {
        activeConvIdRef.current = null;
        setActiveConvId(null);
        if (activeViewRef.current === "chat") {
          syncBrowserUrl(
            { view: "chat", conversationId: null, taskId: null, desk: selectedDeskFilterRef.current },
            "replace",
          );
        }
      }
    },
    [refreshConversations, refreshDesks, syncBrowserUrl],
  );

  const { wsRef, wsRoute, wsRouteRef, wsState, updateStreamForConv, removeConversationRoute } = useConsoleSync({
    authStatus,
    activeConvIdRef,
    deletingConvIdsRef,
    loadItemsRef,
    onAbortItems: abortItems,
    setActiveConvId,
    refreshDesks,
    refreshConversations,
    refreshRuntime,
    onTasksTick: bumpTasks,
    onRunsTick: bumpRuns,
    onMemoryTick: bumpMemory,
    onEventsTick: bumpEvents,
    onSkillsMcpTick: bumpSkillsMcp,
    onBootstrapped: handleBootstrapped,
  });

  const loadConversationItems = useCallback(
    async (convId: string, showSpinner: boolean, replace = false) => {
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
        if (showSpinner || replace) {
          setHasOlderItems(page.has_more);
          setOldestItemCursor(page.last_id ?? page.data.at(-1)?.id ?? null);
        }
        updateStreamForConv(convId, (prev) => {
          if (showSpinner || replace || prev.items.length === 0) {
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
  loadItemsRef.current = loadConversationItems;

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

  const chatStream = activeConvId ? (wsRoute.streamsByConv.get(activeConvId) ?? EMPTY_CHAT_STREAM) : EMPTY_CHAT_STREAM;

  const activeConversation = conversations.find((c) => c.id === activeConvId) ?? null;

  useEffect(() => {
    if (typeof document === "undefined") return;
    document.title = formatConsoleTitle(activeView, activeConversation?.title);
  }, [activeView, activeConversation?.title]);
  const defaultDeskForPrincipal = principal?.desks?.[0] ?? desks.find((d) => !d.archived)?.name ?? "default";
  const effectiveDesk = selectedDeskFilter ?? runtime?.desk ?? activeConversation?.desk ?? defaultDeskForPrincipal;
  const chatDesk = runtime?.desk ?? activeConversation?.desk ?? effectiveDesk;

  const navCounts = useMemo(() => {
    const scopeDesks = selectedDeskFilter
      ? desks.filter((d) => d.name === selectedDeskFilter)
      : desks.filter((d) => !d.archived);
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
      selectConversation(created.id, "push");
      return created.id;
    } catch (err) {
      toast.error(formatApiErrorZh(err, "新建对话失败"));
      return null;
    }
  }, [refreshConversations, selectConversation, selectedDeskFilter]);

  const fullAccess = !!principal && (principal.local || !principal.desks);
  useEffect(() => {
    if (authStatus !== "authenticated") openSettings(null);
  }, [authStatus]);
  const refreshModels = useCallback(async () => setModelsCatalog(await api.listModels()), []);

  // Keyboard shortcuts: Ctrl/Cmd+B (sidebar), Ctrl/Cmd+N (new conversation), Ctrl/Cmd+, (settings)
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

  const handleSelectDeskFilter = useCallback(
    (nextDesk: string | null) => {
      selectedDeskFilterRef.current = nextDesk;
      setSelectedDeskFilter(nextDesk);
      let nextConvId = activeConvIdRef.current;
      if (nextDesk !== null && activeView === "chat") {
        const current = conversations.find((c) => c.id === activeConvIdRef.current);
        if (current && current.desk !== nextDesk) {
          const matching = conversations.find((c) => c.desk === nextDesk);
          nextConvId = matching?.id ?? null;
          activeConvIdRef.current = nextConvId;
          setActiveConvId(nextConvId);
        }
      }
      syncBrowserUrl(
        {
          view: activeView,
          conversationId: activeView === "chat" ? nextConvId : null,
          taskId: activeView === "tasks" ? activeTaskIdRef.current : null,
          desk: nextDesk,
        },
        "push",
      );
    },
    [activeView, conversations, syncBrowserUrl],
  );

  const handleForkConversation = useCallback(
    async (responseId: string) => {
      const convId = activeConvIdRef.current;
      if (!convId) return;
      try {
        const forked = await api.forkConversation(convId, responseId);
        await refreshConversations();
        selectConversation(forked.id, "push");
        toast.success("已从此处创建分支对话");
      } catch (err) {
        toast.error(formatApiErrorZh(err, "创建分支对话失败"));
      }
    },
    [refreshConversations, selectConversation],
  );

  const handleRewindConversation = useCallback(
    async (responseId: string) => {
      const convId = activeConvIdRef.current;
      if (!convId) return;
      try {
        const res = await api.rewindConversation(convId, responseId);
        await Promise.all([loadConversationItems(convId, false, true), refreshRuntime(convId), refreshConversations()]);
        if (res.restoredInputText) {
          setComposerPrefill({ id: Date.now(), text: res.restoredInputText });
        }
        toast.success("已回退到此对话点");
      } catch (err) {
        toast.error(formatApiErrorZh(err, "回退对话失败"));
      }
    },
    [loadConversationItems, refreshConversations, refreshRuntime],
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
  const toggleRightPanel = () => {
    setRightOpen((v) => !v);
    setRightFullscreen(false);
  };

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
            onSelectConversation={(id) => selectConversation(id, "push")}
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
                removeConversationRoute(id);
                if (activeConvIdRef.current === id) {
                  const fallbackId = conversations.find((c) => c.id !== id)?.id ?? null;
                  activeConvIdRef.current = fallbackId;
                  setActiveConvId(fallbackId);
                  setRuntime(null);
                  if (activeViewRef.current === "chat") {
                    syncBrowserUrl(
                      { view: "chat", conversationId: fallbackId, taskId: null, desk: selectedDeskFilterRef.current },
                      "replace",
                    );
                  }
                }
                const next = await refreshConversations();
                if (activeConvIdRef.current === id) {
                  const fallbackId = next?.[0]?.id ?? null;
                  activeConvIdRef.current = fallbackId;
                  setActiveConvId(fallbackId);
                  if (activeViewRef.current === "chat") {
                    syncBrowserUrl(
                      { view: "chat", conversationId: fallbackId, taskId: null, desk: selectedDeskFilterRef.current },
                      "replace",
                    );
                  }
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
            <ConsoleChatPane
              visible={activeView === "chat"}
              leftOpen={leftOpen}
              onToggleLeft={() => setLeftOpen((v) => !v)}
              rightOpen={rightOpen}
              onToggleRight={toggleRightPanel}
              onOpenContextInspector={() => {
                setDock((prev) => ({ ...prev, activeTabId: "context" }));
                setRightOpen(true);
              }}
              activeConversation={activeConversation}
              activeConvId={activeConvId}
              desks={desks}
              runtime={runtime}
              wsState={wsState}
              chatDesk={chatDesk}
              chatStream={chatStream}
              itemsLoading={itemsLoading}
              hasOlderItems={hasOlderItems}
              loadingOlderItems={loadingOlderItems}
              onLoadOlder={() => void handleLoadOlderItems()}
              onPreviewDocument={handleOpenChatPreview}
              onForkConversation={handleForkConversation}
              onRewindConversation={handleRewindConversation}
              fullAccess={fullAccess}
              modelsCatalog={modelsCatalog}
              setModelsCatalog={setModelsCatalog}
              openSettings={openSettings}
              isTurnBusy={isTurnBusy}
              commands={commands}
              composerPrefill={composerPrefill}
              onSend={handleSend}
              onStop={handleStop}
              refreshConversations={refreshConversations}
              refreshRuntime={refreshRuntime}
              refreshDesks={refreshDesks}
              setRuntime={setRuntime}
              isStillActiveConv={(convId) => activeConvIdRef.current === convId}
            />

            <ConsoleSecondaryViews
              activeView={activeView}
              effectiveDesk={effectiveDesk}
              activeConvId={activeConvId}
              selectedTaskId={activeTaskId}
              onSelectTaskId={handleSelectTaskId}
              tasksTick={tasksTick}
              runsTick={runsTick}
              memoryTick={memoryTick}
              eventsTick={eventsTick}
              skillsMcpTick={skillsMcpTick}
              leftOpen={leftOpen}
              onToggleLeft={() => setLeftOpen((v) => !v)}
              rightOpen={rightOpen}
              onToggleRight={toggleRightPanel}
              onInspectRunLog={handleInspectRunLog}
              onInspectJobLog={handleInspectJobLog}
              onOpenMarkdownPreview={handleOpenPreview}
              onDesksChanged={() => void refreshDesks()}
              onContinueInChat={handleContinueInChat}
              fullAccess={fullAccess}
              openSettings={openSettings}
              onMcpUpdated={handleMcpUpdated}
            />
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
              onCloseOtherTabs={() => setDock((prev) => closeOtherInspectorDockTabs(prev))}
              onCloseAllClosableTabs={() => setDock((prev) => closeAllClosableInspectorDockTabs(prev))}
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

      <ConsoleDialogs
        createDeskOpen={createDeskOpen}
        setCreateDeskOpen={setCreateDeskOpen}
        editCwdDesk={editCwdDesk}
        setEditCwdDesk={setEditCwdDesk}
        activeConvId={activeConvId}
        refreshDesks={refreshDesks}
        refreshRuntime={refreshRuntime}
        setSelectedDeskFilter={setSelectedDeskFilter}
        settings={settings}
        openSettings={openSettings}
        fullAccess={fullAccess}
        version={version}
        theme={theme}
        setTheme={setTheme}
        modelsCatalog={modelsCatalog}
        isTurnBusy={isTurnBusy}
        refreshModels={refreshModels}
        onMcpMutated={bumpSkillsMcp}
        runtime={runtime}
      />
      <Toaster position="bottom-right" richColors theme={theme} />
    </>
  );
}
