import { useCallback, useSyncExternalStore } from "react";
import {
  type ChatStreamState,
  EMPTY_CHAT_STREAM,
  routeWsEvent,
  type WsStreamRouteResult,
  type WsStreamRouteState,
} from "@/lib/stream-reducer";
import type { WsServerEvent } from "@/lib/ws-client";

type Listener = () => void;

const NOOP_UNSUBSCRIBE: () => void = () => undefined;

function createEmptyRouteState(): WsStreamRouteState {
  return {
    streamsByConv: new Map(),
    respToConv: new Map(),
  };
}

/**
 * Per-conversation external store for Responses WebSocket stream state.
 * Keeps token-delta updates isolated to the active chat timeline so top-level layout, sidebar,
 * inspector, and command palette only re-render on streaming boolean transitions.
 */
export class ChatStreamStore {
  private routeState: WsStreamRouteState = createEmptyRouteState();
  private readonly convListeners = new Map<string, Set<Listener>>();
  private readonly streamingListeners = new Map<string, Set<Listener>>();

  getRouteState(): WsStreamRouteState {
    return this.routeState;
  }

  getConversationStream(convId: string | null | undefined): ChatStreamState {
    if (!convId) return EMPTY_CHAT_STREAM;
    return this.routeState.streamsByConv.get(convId) ?? EMPTY_CHAT_STREAM;
  }

  subscribeConversation(convId: string, listener: Listener): () => void {
    let set = this.convListeners.get(convId);
    if (!set) {
      set = new Set();
      this.convListeners.set(convId, set);
    }
    set.add(listener);
    return () => {
      const current = this.convListeners.get(convId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.convListeners.delete(convId);
    };
  }

  subscribeConversationStreaming(convId: string, listener: Listener): () => void {
    let set = this.streamingListeners.get(convId);
    if (!set) {
      set = new Set();
      this.streamingListeners.set(convId, set);
    }
    set.add(listener);
    return () => {
      const current = this.streamingListeners.get(convId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.streamingListeners.delete(convId);
    };
  }

  applyWsEvent(activeConvId: string | null, event: WsServerEvent): WsStreamRouteResult {
    const prevRoute = this.routeState;
    const routed = routeWsEvent(prevRoute, activeConvId, event);
    if (routed.nextState === prevRoute) {
      return routed;
    }
    this.routeState = routed.nextState;
    const convId = routed.eventConvId;
    if (convId) {
      const prevStream = prevRoute.streamsByConv.get(convId) ?? EMPTY_CHAT_STREAM;
      const nextStream = routed.nextState.streamsByConv.get(convId) ?? EMPTY_CHAT_STREAM;
      this.notifyConversation(convId, prevStream, nextStream);
    }
    return routed;
  }

  updateConversation(convId: string, updater: (prev: ChatStreamState) => ChatStreamState): void {
    const prevRoute = this.routeState;
    const prevStream = prevRoute.streamsByConv.get(convId) ?? EMPTY_CHAT_STREAM;
    const nextStream = updater(prevStream);
    if (nextStream === prevStream) return;
    const streamsByConv = new Map(prevRoute.streamsByConv);
    streamsByConv.set(convId, nextStream);
    this.routeState = { streamsByConv, respToConv: prevRoute.respToConv };
    this.notifyConversation(convId, prevStream, nextStream);
  }

  removeConversation(convId: string): void {
    const prevRoute = this.routeState;
    const hadStream = prevRoute.streamsByConv.has(convId);
    const prevStream = prevRoute.streamsByConv.get(convId) ?? EMPTY_CHAT_STREAM;
    let removedResp = false;
    const respToConv = new Map(prevRoute.respToConv);
    for (const [respId, mappedConv] of respToConv) {
      if (mappedConv === convId) {
        respToConv.delete(respId);
        removedResp = true;
      }
    }
    if (!hadStream && !removedResp) return;
    const streamsByConv = new Map(prevRoute.streamsByConv);
    streamsByConv.delete(convId);
    this.routeState = { streamsByConv, respToConv };
    if (hadStream) {
      this.notifyConversation(convId, prevStream, EMPTY_CHAT_STREAM);
    }
  }

  clear(): void {
    const prevRoute = this.routeState;
    if (prevRoute.streamsByConv.size === 0 && prevRoute.respToConv.size === 0) return;
    this.routeState = createEmptyRouteState();
    for (const [convId, prevStream] of prevRoute.streamsByConv) {
      this.notifyConversation(convId, prevStream, EMPTY_CHAT_STREAM);
    }
  }

  private notifyConversation(convId: string, prevStream: ChatStreamState, nextStream: ChatStreamState): void {
    if (prevStream === nextStream) return;
    const listeners = this.convListeners.get(convId);
    if (listeners) {
      for (const listener of [...listeners]) listener();
    }
    if (prevStream.streaming !== nextStream.streaming) {
      const streamingListeners = this.streamingListeners.get(convId);
      if (streamingListeners) {
        for (const listener of [...streamingListeners]) listener();
      }
    }
  }
}

export function useConversationStream(store: ChatStreamStore, convId: string | null): ChatStreamState {
  const subscribe = useCallback(
    (onStoreChange: Listener) => (convId ? store.subscribeConversation(convId, onStoreChange) : NOOP_UNSUBSCRIBE),
    [store, convId],
  );
  const getSnapshot = useCallback(() => store.getConversationStream(convId), [store, convId]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useConversationStreaming(store: ChatStreamStore, convId: string | null): boolean {
  const subscribe = useCallback(
    (onStoreChange: Listener) =>
      convId ? store.subscribeConversationStreaming(convId, onStoreChange) : NOOP_UNSUBSCRIBE,
    [store, convId],
  );
  const getSnapshot = useCallback(() => store.getConversationStream(convId).streaming, [store, convId]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
