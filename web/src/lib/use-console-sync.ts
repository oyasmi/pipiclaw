import { type MutableRefObject, useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { api } from "@/lib/api-client";
import { subscribeConsoleEvents } from "@/lib/sse-client";
import { type ChatStreamState, EMPTY_CHAT_STREAM, routeWsEvent, type WsStreamRouteState } from "@/lib/stream-reducer";
import type { ConversationSummary } from "@/lib/types";
import { ResponsesWsClient, type WsConnectionState, type WsServerEvent } from "@/lib/ws-client";

interface UseConsoleSyncOptions {
  authStatus: "loading" | "unauthenticated" | "authenticated";
  activeConvIdRef: MutableRefObject<string | null>;
  deletingConvIdsRef: MutableRefObject<Set<string>>;
  loadItemsRef: MutableRefObject<(convId: string, showSpinner: boolean, replace?: boolean) => Promise<void>>;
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
  onBootstrapped: (isDisposed: () => boolean) => Promise<void>;
}

export function useConsoleSync({
  authStatus,
  activeConvIdRef,
  deletingConvIdsRef,
  loadItemsRef,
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
  onBootstrapped,
}: UseConsoleSyncOptions) {
  const [wsRoute, setWsRoute] = useState<WsStreamRouteState>(() => ({
    streamsByConv: new Map(),
    respToConv: new Map(),
  }));
  const [wsState, setWsState] = useState<WsConnectionState>("closed");

  const wsRef = useRef<ResponsesWsClient | null>(null);
  const wsRouteRef = useRef<WsStreamRouteState>(wsRoute);
  const endedRespIdsRef = useRef<Set<string>>(new Set());

  const hasResponseEnded = useCallback((respId: string) => endedRespIdsRef.current.has(respId), []);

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

  useEffect(() => {
    if (authStatus !== "authenticated") return;

    let disposed = false;

    void onBootstrapped(() => disposed);

    const ws = new ResponsesWsClient();
    wsRef.current = ws;
    const unsubState = ws.onState(setWsState);
    const unsubReconnect = ws.onReconnect(() => {
      void refreshConversations();
      if (activeConvIdRef.current) {
        void loadItemsRef.current(activeConvIdRef.current, false);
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
      if (routed.responseId) {
        endedRespIdsRef.current.add(routed.responseId);
        if (endedRespIdsRef.current.size > 64) {
          const oldest = endedRespIdsRef.current.values().next().value;
          if (oldest) endedRespIdsRef.current.delete(oldest);
        }
      }
      if (routed.eventConvId === activeConvIdRef.current) {
        void loadItemsRef.current(routed.eventConvId, false);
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
            const currentStream = wsRouteRef.current.streamsByConv.get(event.conversationId);
            // Skip redundant HTTP refetches during the first-token window for turns this tab itself
            // just initiated; WS delivers deltas directly and terminal sync reconciles persisted IDs.
            const locallyInitiatedStart =
              event.reason === "response_started" &&
              event.conversationId === activeConvIdRef.current &&
              Boolean(currentStream?.streaming || currentStream?.items.some((item) => item.id.startsWith("opt_user_")));
            if (!locallyInitiatedStart) {
              void refreshConversations();
            }
            if (event.conversationId === activeConvIdRef.current) {
              if (event.reason === "rewound") {
                void loadItemsRef.current(event.conversationId, false, true);
              } else if (event.reason === "cancelled") {
                updateStreamForConv(event.conversationId, (prev) => ({
                  ...prev,
                  streaming: false,
                  activeResponseId: null,
                }));
                void loadItemsRef.current(event.conversationId, false);
              } else if (event.reason === "response_started" && !locallyInitiatedStart) {
                void loadItemsRef.current(event.conversationId, false);
              }
              if (!locallyInitiatedStart) {
                void refreshRuntime(event.conversationId);
              }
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
          void loadItemsRef.current(activeConvIdRef.current, false);
          void refreshRuntime(activeConvIdRef.current);
        }
      },
    });

    // Resume immediately after laptop lid-open / tab focus or network recovery instead of waiting on backoff.
    const handleWakeSync = () => {
      if (ws.getState() !== "open") {
        ws.reconnectNow();
        return;
      }
      void refreshConversations();
      if (activeConvIdRef.current) {
        void loadItemsRef.current(activeConvIdRef.current, false);
        void refreshRuntime(activeConvIdRef.current);
      }
    };
    const onOnline = () => handleWakeSync();
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") handleWakeSync();
    };
    window.addEventListener("online", onOnline);
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      disposed = true;
      window.removeEventListener("online", onOnline);
      document.removeEventListener("visibilitychange", onVisibilityChange);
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
    hasResponseEnded,
  };
}
