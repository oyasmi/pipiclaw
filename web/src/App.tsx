import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Toaster, toast } from "sonner";
import { LoginUnlockView } from "@/components/auth/LoginUnlockView";
import { RightInspector } from "@/components/inspector/RightInspector";
import { CommandPalette } from "@/components/layout/CommandPalette";
import { ConsoleChatPane } from "@/components/layout/ConsoleChatPane";
import { ConsoleDialogs } from "@/components/layout/ConsoleDialogs";
import { ConsoleSecondaryViews } from "@/components/layout/ConsoleSecondaryViews";
import { LeftSidebar } from "@/components/layout/LeftSidebar";
import { ThreeColumnFrame } from "@/components/layout/ThreeColumnFrame";
import { api, setUnauthorizedHandler } from "@/lib/api-client";
import { useConversationStreaming } from "@/lib/chat-stream-store";
import { buildConsolePaletteActions } from "@/lib/console-actions";
import {
  closeAllClosableInspectorDockTabs,
  closeInspectorDockTab,
  closeOtherInspectorDockTabs,
  INITIAL_INSPECTOR_DOCK_STATE,
  type InspectorDockState,
} from "@/lib/inspector-dock";
import { formatApiErrorZh } from "@/lib/labels";
import { formatConsoleTitle } from "@/lib/route";
import { useThemePreference } from "@/lib/theme";
import type {
  CommandsCatalog,
  ConversationSummary,
  DeskSummary,
  ModelsCatalog,
  PrincipalInfo,
  RuntimeSnapshot,
} from "@/lib/types";
import { useConsoleActions } from "@/lib/use-console-actions";
import { useConsoleNotifications } from "@/lib/use-console-notifications";
import { useConsoleRoute } from "@/lib/use-console-route";
import { useConsoleSync } from "@/lib/use-console-sync";
import { useConversationItems } from "@/lib/use-conversation-items";
import { useVisualViewport } from "@/lib/use-visual-viewport";
import type { Location as SettingsLocation } from "@/views/settings/fields";

export function App() {
  const [theme, setTheme] = useThemePreference();
  useVisualViewport();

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
    activeRunId,
    activeRunIdRef,
    selectedDeskFilter,
    setSelectedDeskFilter,
    selectedDeskFilterRef,
    syncBrowserUrl,
    navigateView,
    selectConversation,
    selectTaskId: handleSelectTaskId,
    navigateToTask: handleNavigateTask,
    selectRunId: handleSelectRunId,
  } = useConsoleRoute(closeMobileSidebar);

  // Workspace data
  const [desks, setDesks] = useState<DeskSummary[]>([]);
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [hasMoreConversations, setHasMoreConversations] = useState(false);
  const [loadingMoreConversations, setLoadingMoreConversations] = useState(false);
  const [runtime, setRuntime] = useState<RuntimeSnapshot | null>(null);
  const [modelsCatalog, setModelsCatalog] = useState<ModelsCatalog | null>(null);
  const [commands, setCommands] = useState<CommandsCatalog | null>(null);
  const [failedMcpCount, setFailedMcpCount] = useState(0);
  const [composerPrefill, setComposerPrefill] = useState<{ id: number; text: string } | null>(null);
  const [pendingChip, setPendingChip] = useState<{ id: number; path: string } | null>(null);

  // Per-domain refresh tokens driven by SSE invalidations
  const [tasksTick, setTasksTick] = useState(0);
  const [runsTick, setRunsTick] = useState(0);
  const [memoryTick, setMemoryTick] = useState(0);
  const [eventsTick, setEventsTick] = useState(0);
  const [skillsMcpTick, setSkillsMcpTick] = useState(0);

  // Dialogs
  const [createDeskOpen, setCreateDeskOpen] = useState(false);
  const [editCwdDesk, setEditCwdDesk] = useState<DeskSummary | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);

  const justCreatedConvIdRef = useRef<string | null>(null);
  const deletingConvIdsRef = useRef<Set<string>>(new Set());
  const readCatalogIdRef = useRef<string | null>(null);
  const conversationsRef = useRef<ConversationSummary[]>([]);
  conversationsRef.current = conversations;
  const abortItemsRef = useRef<() => void>(() => undefined);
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
      const limit = Math.max(100, conversationsRef.current.length);
      const { readCatalogId, conversations: next, hasMore } = await api.listConversations({ limit, offset: 0 });
      if (readCatalogId) readCatalogIdRef.current = readCatalogId;
      conversationsRef.current = next;
      setConversations(next);
      setHasMoreConversations(Boolean(hasMore));
      return next;
    } catch {
      return undefined;
    }
  }, []);

  const loadMoreConversations = useCallback(async () => {
    if (loadingMoreConversations) return;
    setLoadingMoreConversations(true);
    try {
      const offset = conversationsRef.current.length;
      const { readCatalogId, conversations: more, hasMore } = await api.listConversations({ limit: 100, offset });
      if (readCatalogId) readCatalogIdRef.current = readCatalogId;
      setHasMoreConversations(Boolean(hasMore));
      if (more.length > 0) {
        const existingIds = new Set(conversationsRef.current.map((c) => c.id));
        const merged = [...conversationsRef.current, ...more.filter((c) => !existingIds.has(c.id))];
        conversationsRef.current = merged;
        setConversations(merged);
      }
    } catch (err) {
      toast.error(formatApiErrorZh(err, "加载更多对话失败"));
    } finally {
      setLoadingMoreConversations(false);
    }
  }, [loadingMoreConversations]);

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
  const abortItems = useCallback(() => abortItemsRef.current(), []);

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
              runId: null,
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
            { view: "chat", conversationId: null, taskId: null, runId: null, desk: selectedDeskFilterRef.current },
            "replace",
          );
        }
      }
    },
    [refreshConversations, refreshDesks, syncBrowserUrl],
  );

  const { handleGlobalEvent: handleNotificationEvent } = useConsoleNotifications({
    onNavigateConversation: (convId) => selectConversation(convId, "push"),
    onNavigateTask: (_desk, taskId) => handleNavigateTask(taskId),
    onNavigateRun: (_desk, runId) => {
      navigateView("runs");
      handleSelectRunId(runId);
    },
    onNavigateRuns: () => {
      navigateView("runs");
    },
  });

  const { wsRef, chatStreamStore, wsState, removeConversationRoute, reconcileConversationSnapshot } = useConsoleSync({
    authStatus,
    activeConvIdRef,
    deletingConvIdsRef,
    loadItemsRef,
    readCatalogIdRef,
    conversationsRef,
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
    onGlobalEvent: handleNotificationEvent,
    onRestoreDraft: (text) => setComposerPrefill({ id: Date.now(), text }),
    onUnauthorized: () => {
      setAuthStatus("unauthenticated");
      setPrincipal(undefined);
    },
    onBootstrapped: handleBootstrapped,
  });

  const {
    itemsLoading,
    hasOlderItems,
    loadingOlderItems,
    abortItems: abortItemsImpl,
    resetPagination,
    loadConversationItems,
    handleLoadOlderItems,
  } = useConversationItems({ activeConvIdRef, chatStreamStore });
  abortItemsRef.current = abortItemsImpl;
  loadItemsRef.current = loadConversationItems;

  const isConversationStreaming = useConversationStreaming(chatStreamStore, activeConvId);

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
      abortItems();
      setRuntime(null);
      resetPagination();
      return;
    }
    const ws = wsRef.current;
    ws?.subscribeConversation(activeConvId);
    const isJustCreated = justCreatedConvIdRef.current === activeConvId;
    if (isJustCreated) {
      justCreatedConvIdRef.current = null;
    }
    const existingStream = chatStreamStore.getConversationStream(activeConvId);
    const conv = conversationsRef.current.find((c) => c.id === activeConvId);
    resetPagination();
    if (!isJustCreated && !existingStream.streaming) {
      void loadConversationItems(activeConvId, true);
    } else if (!isJustCreated) {
      void loadConversationItems(activeConvId, false);
    }
    if (!isJustCreated && ((conv && conv.turnPhase !== "idle") || existingStream.items.length === 0)) {
      void reconcileConversationSnapshot(activeConvId);
    }
    void refreshRuntime(activeConvId);

    if (conv?.unread) {
      const catalogId = readCatalogIdRef.current;
      const order = conv.completionOrder;
      void api
        .setConversationRead(
          activeConvId,
          "read",
          catalogId && order !== undefined ? { catalogId, throughOrder: order } : undefined,
        )
        .then(() => refreshConversations())
        .catch(() => undefined);
    }

    return () => {
      ws?.unsubscribeConversation(activeConvId);
    };
  }, [activeConvId, authStatus]);

  const fullAccess = !!principal && (principal.local || !principal.desks);
  useEffect(() => {
    if (authStatus !== "authenticated") openSettings(null);
  }, [authStatus]);
  const refreshModels = useCallback(async () => setModelsCatalog(await api.listModels()), []);

  const {
    handleCreateConversation,
    handleOpenPreview,
    handleOpenChatPreview,
    handleInspectRunLog,
    handleInspectJobLog,
    handleContinueInChat,
    handleSend,
    handleSelectDeskFilter,
    handleForkConversation,
    handleRewindConversation,
    handleStop,
  } = useConsoleActions({
    authStatus,
    activeView,
    activeConvId,
    activeConvIdRef,
    activeTaskIdRef,
    activeRunIdRef,
    selectedDeskFilter,
    selectedDeskFilterRef,
    effectiveDesk,
    chatDesk,
    conversations,
    chatStreamStore,
    wsRef,
    justCreatedConvIdRef,
    setActiveConvId,
    setSelectedDeskFilter,
    setLeftOpen,
    setRightOpen,
    setPaletteOpen,
    setDock,
    setComposerPrefill,
    openSettings,
    syncBrowserUrl,
    navigateView,
    selectConversation,
    refreshConversations,
    refreshRuntime,
    loadConversationItems,
  });

  const handleMcpUpdated = useCallback((servers: Array<{ enabled: boolean; state: string }>) => {
    setFailedMcpCount(servers.filter((s) => s.enabled && s.state === "failed").length);
  }, []);

  const handleDeskCreated = useCallback(
    async (deskName: string) => {
      await refreshDesks();
      selectedDeskFilterRef.current = deskName;
      setSelectedDeskFilter(deskName);
      const created = await api.createConversation({ desk: deskName });
      if (deskName !== "default") {
        await api.bindConversationDesk(created.id, deskName);
      }
      justCreatedConvIdRef.current = created.id;
      activeConvIdRef.current = created.id;
      setActiveConvId(created.id);
      syncBrowserUrl({ view: "chat", conversationId: created.id, taskId: null, runId: null, desk: deskName }, "push");
      void refreshConversations();
    },
    [refreshConversations, refreshDesks, syncBrowserUrl],
  );

  const paletteActions = useMemo(
    () =>
      buildConsolePaletteActions({
        activeConvId,
        busy: isConversationStreaming || Boolean(runtime && runtime.turnPhase !== "idle"),
        rightOpen,
        theme,
        selectedDeskFilter,
        desks,
        conversations,
        onCreateConversation: () => void handleCreateConversation(),
        onCompact: () => {
          if (!activeConvId) return;
          void api
            .compactSession(activeConvId)
            .then(() => {
              void refreshRuntime(activeConvId);
              toast.success("已压缩当前会话上下文");
            })
            .catch((err) => toast.error(formatApiErrorZh(err, "压缩上下文失败")));
        },
        onReload: () => {
          if (!activeConvId) return;
          void api
            .reloadSession(activeConvId)
            .then(() => {
              void refreshRuntime(activeConvId);
              toast.success("已热重载技能与配置");
            })
            .catch((err) => toast.error(formatApiErrorZh(err, "热重载失败")));
        },
        onNavigateView: navigateView,
        onOpenDockTab: (tabId) => {
          setDock((prev) => ({ ...prev, activeTabId: tabId }));
          setRightOpen(true);
        },
        onToggleRight: () => setRightOpen((v) => !v),
        onOpenSettings: () => openSettings({ section: "status" }),
        onToggleTheme: () => setTheme(theme === "dark" ? "light" : "dark"),
        onSelectDesk: handleSelectDeskFilter,
        onClearDeskFilter: () => handleSelectDeskFilter(null),
        onSelectConversation: (id) => selectConversation(id, "push"),
      }),
    [
      activeConvId,
      isConversationStreaming,
      conversations,
      desks,
      handleCreateConversation,
      handleSelectDeskFilter,
      navigateView,
      refreshRuntime,
      rightOpen,
      runtime,
      selectConversation,
      selectedDeskFilter,
      setTheme,
      theme,
    ],
  );

  if (authStatus === "loading") {
    return (
      <>
        <div className="flex h-full w-full items-center justify-center bg-background text-xs text-muted-foreground">
          正在连接 Pipiclaw…
        </div>
        <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} actions={paletteActions} />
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
        <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} actions={paletteActions} />
        <Toaster position="bottom-right" richColors theme={theme} />
      </>
    );
  }

  const isTurnBusy = isConversationStreaming || Boolean(runtime && runtime.turnPhase !== "idle");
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
            effectiveDesk={effectiveDesk}
            selectedDeskFilter={selectedDeskFilter}
            onSelectDeskFilter={handleSelectDeskFilter}
            conversations={conversations}
            hasMoreConversations={hasMoreConversations}
            loadingMoreConversations={loadingMoreConversations}
            onLoadMoreConversations={() => void loadMoreConversations()}
            activeConversationId={activeConvId}
            onSelectConversation={(id) => selectConversation(id, "push")}
            onNavigateTask={handleNavigateTask}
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
                      {
                        view: "chat",
                        conversationId: fallbackId,
                        taskId: null,
                        runId: null,
                        desk: selectedDeskFilterRef.current,
                      },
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
                      {
                        view: "chat",
                        conversationId: fallbackId,
                        taskId: null,
                        runId: null,
                        desk: selectedDeskFilterRef.current,
                      },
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
              chatStreamStore={chatStreamStore}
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
              pendingChip={pendingChip}
              onSend={handleSend}
              onStop={handleStop}
              onCancelQueued={(responseId) => {
                if (!activeConvId) return;
                void api
                  .cancelConversationResponse(activeConvId, responseId)
                  .then(() => {
                    toast.success("已撤回排队消息");
                    void refreshRuntime(activeConvId);
                  })
                  .catch((err) => toast.error(formatApiErrorZh(err, "撤回排队消息失败")));
              }}
              refreshConversations={refreshConversations}
              refreshRuntime={refreshRuntime}
              refreshDesks={refreshDesks}
              setRuntime={setRuntime}
              isStillActiveConv={(convId) => activeConvIdRef.current === convId}
            />

            <ConsoleSecondaryViews
              activeView={activeView}
              effectiveDesk={effectiveDesk}
              activeConvId={
                activeConversation && (!activeConversation.desk || activeConversation.desk === effectiveDesk)
                  ? activeConvId
                  : null
              }
              selectedTaskId={activeTaskId}
              onSelectTaskId={handleSelectTaskId}
              onNavigateTask={handleNavigateTask}
              selectedRunId={activeRunId}
              onSelectRunId={handleSelectRunId}
              tasksTick={tasksTick}
              runsTick={runsTick}
              memoryTick={memoryTick}
              eventsTick={eventsTick}
              skillsMcpTick={skillsMcpTick}
              wsState={wsState}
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
              runsTick={runsTick}
              isStreaming={isConversationStreaming}
              onSelectPreviewDoc={handleOpenPreview}
              onAttachFile={(path) => {
                navigateView("chat");
                setPendingChip({ id: Date.now(), path });
              }}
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
        onDeskCreated={handleDeskCreated}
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
      />
      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} actions={paletteActions} />
      <Toaster position="bottom-right" richColors theme={theme} />
    </>
  );
}
