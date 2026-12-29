import { type MutableRefObject, useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { api } from "@/lib/api-client";
import { BrowserResumeController, TrailingRefreshCoordinator } from "@/lib/browser-resume";
import { subscribeConsoleEvents } from "@/lib/sse-client";
import {
  type ChatStreamState,
  EMPTY_CHAT_STREAM,
  mergeFetchedConversationItems,
  routeWsEvent,
  type WsStreamRouteState,
} from "@/lib/stream-reducer";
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
  onBootstrapped,
}: UseConsoleSyncOptions) {
  const [wsRoute, setWsRoute] = useState<WsStreamRouteState>(() => ({
    streamsByConv: new Map(),
    respToConv: new Map(),
  }));
  const [wsState, setWsState] = useState<WsConnectionState>("closed");

  const wsRef = useRef<ResponsesWsClient | null>(null);
  const wsRouteRef = useRef<WsStreamRouteState>(wsRoute);
  const watermarksRef = useRef<Map<string, WatermarkState>>(new Map());
  const onGlobalEventRef = useRef(onGlobalEvent);
  onGlobalEventRef.current = onGlobalEvent;

  const updateStreamForConv = useCallback((convId: string, updater: (prev: ChatStreamState) => ChatStreamState) => {
    const prevRoute = wsRouteRef.current;
    const streamsByConv = new Map(prevRoute.streamsByConv);
    const prevStream = streamsByConv.get(convId) ?? EMPTY_CHAT_STREAM;
    streamsByConv.set(convId, updater(prevStream));
    const nextRoute: WsStreamRouteState = { streamsByConv, respToConv: prevRoute.respToConv };
    wsRouteRef.current = nextRoute;
    setWsRoute(nextRoute);
  }, []);

  const removeConversationRoute = useCallback((convId: string) => {
    watermarksRef.current.delete(convId);
    const prevRoute = wsRouteRef.current;
    const streamsByConv = new Map(prevRoute.streamsByConv);
    const respToConv = new Map(prevRoute.respToConv);
    streamsByConv.delete(convId);
    for (const [respId, mappedConv] of respToConv) {
      if (mappedConv === convId) respToConv.delete(respId);
    }
    const nextRoute: WsStreamRouteState = { streamsByConv, respToConv };
    wsRouteRef.current = nextRoute;
    setWsRoute(nextRoute);
  }, []);

  const applyWsEvent = useCallback(
    (event: WsServerEvent) => {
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
    [activeConvIdRef, conversationsRef, loadItemsRef, readCatalogIdRef, refreshConversations, refreshRuntime],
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
        updateStreamForConv(convId, (prev) => ({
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
    [activeConvIdRef, applyWsEvent, deletingConvIdsRef, loadItemsRef, updateStreamForConv],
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
    const unsubReconnect = ws.onReconnect(() => {
      void refreshConversations();
      if (activeConvIdRef.current) {
        void reconcileConversationSnapshot(activeConvIdRef.current);
        void refreshRuntime(activeConvIdRef.current);
      }
    });
    const unsubEvents = ws.onEvent((event: WsServerEvent) => {
      const convId = eventConvIdOf(event, wsRouteRef.current);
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
                updateStreamForConv(event.conversationId, (prev) => ({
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
    });

    const resumeController = new BrowserResumeController(() => wakeRefresh.trigger());
    const detachResume = resumeController.attach();

    return () => {
      disposed = true;
      detachResume();
      unsubState();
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
    deletingConvIdsRef,
    loadItemsRef,
    onAbortItems,
    onBootstrapped,
    onEventsTick,
    onMemoryTick,
    onRunsTick,
    onSkillsMcpTick,
    onTasksTick,
    reconcileConversationSnapshot,
    refreshConversations,
    refreshDesks,
    refreshRuntime,
    setActiveConvId,
    updateStreamForConv,
  ]);

  return {
    wsRef,
    wsRoute,
    wsRouteRef,
    wsState,
    updateStreamForConv,
    removeConversationRoute,
    reconcileConversationSnapshot,
  };
}
