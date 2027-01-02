import { type MutableRefObject, useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { api } from "@/lib/api-client";
import { BrowserResumeController, TrailingRefreshCoordinator } from "@/lib/browser-resume";
import { ChatStreamStore } from "@/lib/chat-stream-store";
import { formatApiErrorZh } from "@/lib/labels";
import { subscribeConsoleEvents } from "@/lib/sse-client";
import { mergeFetchedConversationItems, type WsStreamRouteState } from "@/lib/stream-reducer";
import type { ConsoleGlobalEvent, ConversationSummary, WireConversationItem } from "@/lib/types";
import { ResponsesWsClient, type WsConnectionState, type WsServerEvent } from "@/lib/ws-client";

interface WatermarkState {
  epoch: string | null;
  lastSeq: number;
  buffering: boolean;
  buffer: WsServerEvent[];
}

interface UseConsoleSyncOptions {
  authStatus: "loading" | "unauthenticated" | "authenticated";
  activeConvIdRef: MutableRefObject<string | null>;
  deletingConvIdsRef: MutableRefObject<Set<string>>;
  loadItemsRef: MutableRefObject<(convId: string, showSpinner: boolean, replace?: boolean) => Promise<void>>;
  readCatalogIdRef: MutableRefObject<string | null>;
  conversationsRef: MutableRefObject<ConversationSummary[]>;
  onAbortItems: () => void;
  setActiveConvId: (id: string | null) => void;
  refreshDesks: () => Promise<void>;
  refreshConversations: () => Promise<ConversationSummary[] | undefined>;
  refreshRuntime: (convId: string) => Promise<void>;
  onTasksTick: () => void;
  onRunsTick: () => void;
  onMemoryTick: () => void;
  onEventsTick: () => void;
  onSkillsMcpTick: () => void;
  onGlobalEvent?: (event: ConsoleGlobalEvent) => void;
  onRestoreDraft?: (text: string) => void;
  onUnauthorized?: () => void;
  onBootstrapped: (isDisposed: () => boolean) => Promise<void>;
}

function eventConvIdOf(event: WsServerEvent, route: WsStreamRouteState): string | null {
  if (typeof event.stream_id === "string" && event.stream_id.startsWith("conv_")) {
    return event.stream_id;
  }
  const resp = event.response as { id?: unknown; conversation_id?: unknown } | undefined;
  if (resp && typeof resp.conversation_id === "string") return resp.conversation_id;
  if (resp && typeof resp.id === "string") return route.respToConv.get(resp.id) ?? null;
  return null;
}

export function useConsoleSync({
  authStatus,
  activeConvIdRef,
  deletingConvIdsRef,
  loadItemsRef,
  readCatalogIdRef,
  conversationsRef,
  onAbortItems,
  setActiveConvId,
  refreshDesks,
  refreshConversations,
  refreshRuntime,
  onTasksTick,
  onRunsTick,
  onMemoryTick,
  onEventsTick,
  onSkillsMcpTick,
  onGlobalEvent,
  onRestoreDraft,
  onUnauthorized,
  onBootstrapped,
}: UseConsoleSyncOptions) {
  const [chatStreamStore] = useState(() => new ChatStreamStore());
  const [wsState, setWsState] = useState<WsConnectionState>("closed");

  const wsRef = useRef<ResponsesWsClient | null>(null);
  const watermarksRef = useRef<Map<string, WatermarkState>>(new Map());
  const onGlobalEventRef = useRef(onGlobalEvent);
  onGlobalEventRef.current = onGlobalEvent;
  const onRestoreDraftRef = useRef(onRestoreDraft);
  onRestoreDraftRef.current = onRestoreDraft;
  const onUnauthorizedRef = useRef(onUnauthorized);
  onUnauthorizedRef.current = onUnauthorized;
  const lastAuthProbeMsRef = useRef(0);

  const probeAuthOnDisconnect = useCallback(() => {
    const now = Date.now();
    if (now - lastAuthProbeMsRef.current < 3_000) return;
    lastAuthProbeMsRef.current = now;
    void api
      .probeSession()
      .then((res) => {
        if (!res.authenticated) {
          onUnauthorizedRef.current?.();
        }
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    if (authStatus !== "unauthenticated") return;
    watermarksRef.current.clear();
    chatStreamStore.clear();
  }, [authStatus, chatStreamStore]);

  const removeConversationRoute = useCallback(
    (convId: string) => {
      watermarksRef.current.delete(convId);
      chatStreamStore.removeConversation(convId);
    },
    [chatStreamStore],
  );

  const applyWsEvent = useCallback(
    (event: WsServerEvent) => {
      if (event.type === "response.steer.accepted") {
        toast.success("已接收插话引导，将在当前步骤后生效");
        return;
      }
      if (event.type === "response.steer.failed") {
        const errObj = event.error as { message?: string; code?: string } | undefined;
        const convId = eventConvIdOf(event, chatStreamStore.getRouteState()) ?? activeConvIdRef.current;
        let restoredText = "";
        if (convId) {
          const currentItems = chatStreamStore.getConversationStream(convId).items;
          let optIdx = -1;
          for (let i = currentItems.length - 1; i >= 0; i--) {
            if (currentItems[i]?.id.startsWith("opt_user_")) {
              optIdx = i;
              break;
            }
          }
          if (optIdx >= 0) {
            const optItem = currentItems[optIdx]!;
            restoredText = (optItem.content ?? [])
              .filter((p) => p.type === "input_text" && p.text)
              .map((p) => p.text!)
              .join("\n");
            chatStreamStore.updateConversation(convId, (prev) => ({
              ...prev,
              items: prev.items.filter((item) => item.id !== optItem.id),
            }));
          }
        }
        if (restoredText) {
          onRestoreDraftRef.current?.(restoredText);
        }
        const reason = formatApiErrorZh(
          errObj ?? (typeof event.message === "string" ? new Error(event.message) : undefined),
          "插话引导未能送达",
        );
        toast.error(restoredText ? `${reason}，已将消息放回输入框` : reason);
        return;
      }

      const routed = chatStreamStore.applyWsEvent(activeConvIdRef.current, event);

      if (routed.errorMessage) {
        if (!routed.eventConvId || routed.eventConvId === activeConvIdRef.current) {
          toast.error(routed.errorMessage);
        }
        return;
      }

      if (!routed.isTerminal || !routed.eventConvId) return;
      if (routed.eventConvId === activeConvIdRef.current) {
        void loadItemsRef.current(routed.eventConvId, false);
        void refreshRuntime(routed.eventConvId);
        const conv = conversationsRef.current.find((c) => c.id === routed.eventConvId);
        const catalogId = readCatalogIdRef.current;
        void refreshConversations().then((updatedList) => {
          const latest = updatedList?.find((c) => c.id === routed.eventConvId) ?? conv;
          const order = latest?.completionOrder;
          if (catalogId && order !== undefined && order > 0) {
            void api
              .setConversationRead(routed.eventConvId!, "read", { catalogId, throughOrder: order })
              .then(() => refreshConversations())
              .catch(() => undefined);
          } else {
            void api
              .setConversationRead(routed.eventConvId!, "read")
              .then(() => refreshConversations())
              .catch(() => undefined);
          }
        });
      } else {
        void refreshConversations();
      }
    },
    [
      activeConvIdRef,
      chatStreamStore,
      conversationsRef,
      loadItemsRef,
      readCatalogIdRef,
      refreshConversations,
      refreshRuntime,
    ],
  );

  const reconcileConversationSnapshot = useCallback(
    async (convId: string) => {
      if (deletingConvIdsRef.current.has(convId)) return;
      const wm: WatermarkState = watermarksRef.current.get(convId) ?? {
        epoch: null,
        lastSeq: 0,
        buffering: false,
        buffer: [],
      };
      wm.buffering = true;
      wm.buffer = [];
      watermarksRef.current.set(convId, wm);
      try {
        const snap = await api.getConversationSnapshot(convId, 100);
        if (deletingConvIdsRef.current.has(convId) || activeConvIdRef.current !== convId) {
          wm.buffering = false;
          wm.buffer = [];
          return;
        }
        const epochChanged = wm.epoch !== null && wm.epoch !== snap.streamEpoch;
        wm.epoch = snap.streamEpoch;
        wm.lastSeq = snap.streamSeq;
        const chronological = [...(snap.items as WireConversationItem[])].reverse();
        const isLive = snap.activeResponseIds.length > 0;
        chatStreamStore.updateConversation(convId, (prev) => ({
          items: epochChanged
            ? chronological
            : mergeFetchedConversationItems(prev.items, chronological, {
                streaming: isLive || prev.streaming,
                preserveOlder: prev.items.length > 0,
              }),
          activeResponseId: isLive ? (snap.activeResponseIds[0] ?? prev.activeResponseId) : null,
          streaming: isLive,
        }));
        const pending = wm.buffer.splice(0);
        wm.buffering = false;
        for (const bufferedEvent of pending) {
          const evEpoch =
            typeof bufferedEvent.pipiclaw_stream_epoch === "string" ? bufferedEvent.pipiclaw_stream_epoch : null;
          const evSeq =
            typeof bufferedEvent.pipiclaw_stream_seq === "number" ? bufferedEvent.pipiclaw_stream_seq : null;
          if (evEpoch === snap.streamEpoch && evSeq !== null && evSeq <= snap.streamSeq) {
            continue;
          }
          if (evEpoch === snap.streamEpoch && evSeq !== null && evSeq > wm.lastSeq) {
            wm.lastSeq = evSeq;
          }
          applyWsEvent(bufferedEvent);
        }
      } catch {
        const pending = wm.buffer.splice(0);
        wm.buffering = false;
        for (const bufferedEvent of pending) {
          applyWsEvent(bufferedEvent);
        }
        if (activeConvIdRef.current === convId) {
          void loadItemsRef.current(convId, false);
        }
      }
    },
    [activeConvIdRef, applyWsEvent, chatStreamStore, deletingConvIdsRef, loadItemsRef],
  );

  useEffect(() => {
    if (authStatus !== "authenticated") return;

    let disposed = false;
    void onBootstrapped(() => disposed);

    const ws = new ResponsesWsClient();
    wsRef.current = ws;

    const wakeRefresh = new TrailingRefreshCoordinator(async () => {
      if (disposed) return;
      if (ws.getState() !== "open") {
        ws.reconnectNow();
        return;
      }
      await refreshConversations();
      if (activeConvIdRef.current) {
        await Promise.all([
          reconcileConversationSnapshot(activeConvIdRef.current),
          refreshRuntime(activeConvIdRef.current),
        ]);
      }
    });

    const unsubState = ws.onState(setWsState);
    const unsubDisconnect = ws.onDisconnect(() => {
      probeAuthOnDisconnect();
    });
    const unsubReconnect = ws.onReconnect(() => {
      void refreshConversations();
      if (activeConvIdRef.current) {
        void reconcileConversationSnapshot(activeConvIdRef.current);
        void refreshRuntime(activeConvIdRef.current);
      }
    });
    const unsubEvents = ws.onEvent((event: WsServerEvent) => {
      const convId = eventConvIdOf(event, chatStreamStore.getRouteState());
      if (convId) {
        const wm = watermarksRef.current.get(convId);
        if (wm?.buffering) {
          wm.buffer.push(event);
          return;
        }
        const evEpoch = typeof event.pipiclaw_stream_epoch === "string" ? event.pipiclaw_stream_epoch : null;
        const evSeq = typeof event.pipiclaw_stream_seq === "number" ? event.pipiclaw_stream_seq : null;
        if (wm && evEpoch && evSeq !== null) {
          if (wm.epoch === evEpoch && evSeq <= wm.lastSeq) return;
          if (wm.epoch !== evEpoch) wm.epoch = evEpoch;
          wm.lastSeq = evSeq;
        }
      }
      applyWsEvent(event);
    });
    ws.connect();

    const unsubSse = subscribeConsoleEvents({
      onEvent: (event) => {
        onGlobalEventRef.current?.(event);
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
              if (event.reason === "rewound") {
                void loadItemsRef.current(event.conversationId, false, true);
              } else if (event.reason === "cancelled") {
                chatStreamStore.updateConversation(event.conversationId, (prev) => ({
                  ...prev,
                  streaming: false,
                  activeResponseId: null,
                }));
                void reconcileConversationSnapshot(event.conversationId);
              } else if (event.reason === "response_started" || event.reason === "push") {
                void reconcileConversationSnapshot(event.conversationId);
              }
              void refreshRuntime(event.conversationId);
            }
          }
        } else if (event.type === "task.updated") {
          void refreshDesks();
          onTasksTick();
          if (activeConvIdRef.current) void refreshRuntime(activeConvIdRef.current);
        } else if (event.type === "run.updated" || event.type === "job.updated") {
          void refreshDesks();
          onRunsTick();
          if (event.taskId) onTasksTick();
        } else if (event.type === "assets.updated") {
          if (event.kind === "memory" || event.kind === "journal") onMemoryTick();
          else if (event.kind === "events") onEventsTick();
          else onSkillsMcpTick();
        } else if (event.type === "runtime.notice") {
          if (event.level === "error") toast.error(event.message);
          else if (event.level === "warn") toast.warning(event.message);
          else toast.info(event.message);
        }
      },
      onReconnect: () => {
        void refreshDesks();
        void refreshConversations();
        onTasksTick();
        onRunsTick();
        onMemoryTick();
        onEventsTick();
        onSkillsMcpTick();
        if (activeConvIdRef.current) {
          void reconcileConversationSnapshot(activeConvIdRef.current);
          void refreshRuntime(activeConvIdRef.current);
        }
      },
      onError: () => {
        probeAuthOnDisconnect();
      },
    });

    const resumeController = new BrowserResumeController(() => wakeRefresh.trigger());
    const detachResume = resumeController.attach();

    return () => {
      disposed = true;
      detachResume();
      unsubState();
      unsubDisconnect();
      unsubReconnect();
      unsubEvents();
      unsubSse();
      onAbortItems();
      ws.disconnect();
      wsRef.current = null;
    };
  }, [
    activeConvIdRef,
    applyWsEvent,
    authStatus,
    chatStreamStore,
    deletingConvIdsRef,
    loadItemsRef,
    onAbortItems,
    onBootstrapped,
    onEventsTick,
    onMemoryTick,
    onRunsTick,
    onSkillsMcpTick,
    onTasksTick,
    probeAuthOnDisconnect,
    reconcileConversationSnapshot,
    refreshConversations,
    refreshDesks,
    refreshRuntime,
    setActiveConvId,
  ]);

  return {
    wsRef,
    chatStreamStore,
    wsState,
    removeConversationRoute,
    reconcileConversationSnapshot,
  };
}
