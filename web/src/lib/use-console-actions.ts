import { type Dispatch, type MutableRefObject, type SetStateAction, useCallback, useEffect } from "react";
import { toast } from "sonner";
import type { PendingAttachment } from "@/components/chat/Composer";
import { buildOpenAiInput, makeOptimisticUserItem } from "@/components/layout/ConsoleChatPane";
import { api, buildRawFileUrl } from "@/lib/api-client";
import type { ChatStreamStore } from "@/lib/chat-stream-store";
import { type InspectorDockState, type InspectorDockTab, openInspectorDockTab } from "@/lib/inspector-dock";
import { formatApiErrorZh } from "@/lib/labels";
import type { PrimaryView } from "@/lib/review-types";
import type { ConsoleRoute } from "@/lib/route";
import type { ConversationSummary, WireConversationItem } from "@/lib/types";
import type { ResponsesWsClient } from "@/lib/ws-client";
import type { Location as SettingsLocation } from "@/views/settings/fields";

interface UseConsoleActionsOptions {
  authStatus: "loading" | "unauthenticated" | "authenticated";
  activeView: PrimaryView;
  activeConvId: string | null;
  activeConvIdRef: MutableRefObject<string | null>;
  activeTaskIdRef: MutableRefObject<string | null>;
  activeRunIdRef: MutableRefObject<string | null>;
  selectedDeskFilter: string | null;
  selectedDeskFilterRef: MutableRefObject<string | null>;
  effectiveDesk: string;
  chatDesk: string;
  conversations: ConversationSummary[];
  chatStreamStore: ChatStreamStore;
  wsRef: MutableRefObject<ResponsesWsClient | null>;
  justCreatedConvIdRef: MutableRefObject<string | null>;
  setActiveConvId: Dispatch<SetStateAction<string | null>>;
  setSelectedDeskFilter: Dispatch<SetStateAction<string | null>>;
  setLeftOpen: Dispatch<SetStateAction<boolean>>;
  setRightOpen: Dispatch<SetStateAction<boolean>>;
  setPaletteOpen?: Dispatch<SetStateAction<boolean>>;
  setDock: Dispatch<SetStateAction<InspectorDockState>>;
  setComposerPrefill: Dispatch<SetStateAction<{ id: number; text: string } | null>>;
  openSettings: Dispatch<SetStateAction<SettingsLocation | null>>;
  syncBrowserUrl: (next: ConsoleRoute, mode: "push" | "replace") => void;
  navigateView: (view: PrimaryView) => void;
  selectConversation: (id: string, historyMode?: "push" | "replace") => void;
  refreshConversations: () => Promise<ConversationSummary[] | undefined>;
  refreshRuntime: (convId: string) => Promise<void>;
  loadConversationItems: (convId: string, showSpinner: boolean, replace?: boolean) => Promise<void>;
}

export function useConsoleActions(opts: UseConsoleActionsOptions) {
  const {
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
  } = opts;

  const handleCreateConversation = useCallback(async (): Promise<string | null> => {
    try {
      const targetDesk = selectedDeskFilter ?? undefined;
      const created = await api.createConversation(targetDesk ? { desk: targetDesk } : undefined);
      if (targetDesk && targetDesk !== "default") {
        await api.bindConversationDesk(created.id, targetDesk);
      }
      justCreatedConvIdRef.current = created.id;
      selectConversation(created.id, "push");
      void refreshConversations();
      return created.id;
    } catch (err) {
      toast.error(formatApiErrorZh(err, "新建对话失败"));
      return null;
    }
  }, [justCreatedConvIdRef, refreshConversations, selectConversation, selectedDeskFilter]);

  useEffect(() => {
    if (authStatus !== "authenticated") return;
    const views: PrimaryView[] = ["chat", "tasks", "runs", "memory", "events", "skills-mcp"];
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      const lower = e.key.toLowerCase();
      if (lower === "k") {
        e.preventDefault();
        setPaletteOpen?.((v) => !v);
        return;
      }
      if (document.querySelector('[role="dialog"]')) return;
      if (e.key === ",") {
        e.preventDefault();
        openSettings({ section: "status" });
        return;
      }
      if (e.key === ".") {
        e.preventDefault();
        setRightOpen((v) => !v);
        return;
      }
      if (lower === "b") {
        e.preventDefault();
        setLeftOpen((v) => !v);
      } else if (lower === "n" && !e.shiftKey) {
        e.preventDefault();
        void handleCreateConversation();
      } else if (/^[1-6]$/.test(e.key) && !e.shiftKey) {
        const idx = Number.parseInt(e.key, 10) - 1;
        const target = views[idx];
        if (target) {
          e.preventDefault();
          navigateView(target);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [authStatus, handleCreateConversation, navigateView, openSettings, setLeftOpen, setPaletteOpen, setRightOpen]);

  const openDockTab = useCallback(
    (tab: InspectorDockTab) => {
      setDock((prev) => openInspectorDockTab(prev, tab));
      setRightOpen(true);
    },
    [setDock, setRightOpen],
  );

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
    [navigateView, setComposerPrefill],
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

    // While a turn is running, handle read-only slash commands directly via the console command
    // endpoint so they return immediately without steering or interrupting the active turn.
    const trimmedText = payload.text.trim();
    if (payload.mode !== "normal" && payload.attachments.length === 0 && trimmedText.startsWith("/")) {
      if (/^\/new(?:\s|$)/i.test(trimmedText)) {
        try {
          await api.startNewSession(convId);
          void refreshRuntime(convId);
          toast.success("已开启新会话上下文");
          return;
        } catch (err) {
          toast.error(formatApiErrorZh(err, "开启新会话失败"));
          throw err;
        }
      }
      try {
        const cmdRes = await api.runConversationCommand(convId, trimmedText);
        if (cmdRes.handled) {
          if (cmdRes.reply) {
            const infoItem: WireConversationItem = {
              id: `local_cmd_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
              type: "message",
              role: "assistant",
              status: "completed",
              pipiclaw_level: "info",
              content: [{ type: "output_text", text: cmdRes.reply }],
              pipiclaw_created_at: Math.floor(Date.now() / 1000),
            };
            chatStreamStore.updateConversation(convId, (prev) => ({
              ...prev,
              items: [...prev.items, infoItem],
            }));
          }
          void refreshRuntime(convId);
          return;
        }
      } catch (err) {
        toast.error(formatApiErrorZh(err, "执行斜杠命令失败"));
        throw err;
      }
    }

    const input = buildOpenAiInput(payload.text, payload.attachments);
    const optimistic = makeOptimisticUserItem(payload.text, payload.attachments);
    const ws = wsRef.current;
    const latestStream = chatStreamStore.getConversationStream(convId);

    if (payload.mode === "steer" && latestStream.activeResponseId) {
      if (!ws || ws.getState() !== "open") {
        toast.error("实时连接尚未就绪，请稍候重试");
        throw new Error("ws not open");
      }
      const sent = ws.steerResponse({ previousResponseId: latestStream.activeResponseId, input });
      if (!sent) {
        toast.error("发送插话引导失败");
        throw new Error("steer failed");
      }
      chatStreamStore.updateConversation(convId, (prev) => ({ ...prev, items: [...prev.items, optimistic] }));
      return;
    }

    // Normal online turns stream directly over the persistent `/v1/console/responses` WebSocket
    // (zero HTTP round-trip or subscribe race; the server detaches rather than cancels on disconnect).
    if (payload.mode === "normal" && ws && ws.getState() === "open") {
      const sent = ws.createResponse({ conversation: convId, input, streamId: convId });
      if (!sent) {
        toast.error("发送消息失败");
        throw new Error("create failed");
      }
      chatStreamStore.updateConversation(convId, (prev) => ({
        ...prev,
        streaming: true,
        items: [...prev.items, optimistic],
      }));
      return;
    }

    // Queued follow-ups (while a turn is already running) and offline-WS sends enqueue directly via
    // HTTP `background: true` so they enter the host queue immediately and survive disconnects.
    chatStreamStore.updateConversation(convId, (prev) => ({
      ...prev,
      streaming: true,
      items: [...prev.items, optimistic],
    }));
    try {
      const created = await api.createBackgroundResponse(convId, input);
      const settled =
        created.status === "completed" ||
        created.status === "failed" ||
        created.status === "cancelled" ||
        created.status === "incomplete";
      if (settled) {
        chatStreamStore.updateConversation(convId, (prev) => ({
          ...prev,
          streaming: prev.activeResponseId !== null && prev.activeResponseId !== created.id,
          activeResponseId: prev.activeResponseId === created.id ? null : prev.activeResponseId,
        }));
        void loadConversationItems(convId, false);
        void refreshRuntime(convId);
        void refreshConversations();
      }
    } catch (err) {
      chatStreamStore.updateConversation(convId, (prev) => ({
        ...prev,
        streaming: prev.activeResponseId !== null,
        items: prev.items.filter((item) => item.id !== optimistic.id),
      }));
      toast.error(formatApiErrorZh(err, "发送消息失败"));
      throw err;
    }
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
          runId: activeView === "runs" ? activeRunIdRef.current : null,
          desk: nextDesk,
        },
        "push",
      );
    },
    [
      activeConvIdRef,
      activeRunIdRef,
      activeTaskIdRef,
      activeView,
      conversations,
      selectedDeskFilterRef,
      setActiveConvId,
      setSelectedDeskFilter,
      syncBrowserUrl,
    ],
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
    [activeConvIdRef, refreshConversations, selectConversation],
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
    [activeConvIdRef, loadConversationItems, refreshConversations, refreshRuntime, setComposerPrefill],
  );

  const handleStop = () => {
    const convId = activeConvId;
    if (!convId) return;
    const targetResponseId = chatStreamStore.getConversationStream(convId).activeResponseId ?? undefined;
    void api
      .cancelConversationResponse(convId, targetResponseId)
      .then(() => {
        chatStreamStore.updateConversation(convId, (prev) => ({ ...prev, streaming: false, activeResponseId: null }));
        toast.info("已请求停止当前聊天回合");
        setTimeout(() => {
          void loadConversationItems(convId, false);
          void refreshRuntime(convId);
          void refreshConversations();
        }, 300);
      })
      .catch((err) => {
        toast.error(formatApiErrorZh(err, "停止当前回合失败"));
      });
  };

  return {
    handleCreateConversation,
    openDockTab,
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
  };
}
