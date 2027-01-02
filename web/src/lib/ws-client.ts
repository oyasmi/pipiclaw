import { resolveAppWsUrl } from "./app-url";

/**
 * Persistent single WebSocket client over same-origin `/v1/console/responses` (authenticated via
 * HttpOnly Cookie). Server detaches active turns on disconnect instead of cancelling them so
 * closing a laptop lid or losing network lets the host finish cleanly while keeping native WS streaming.
 */

export type WsConnectionState = "connecting" | "open" | "reconnecting" | "closed";

export interface WsServerEvent {
  type: string;
  [key: string]: unknown;
}

type EventListener = (event: WsServerEvent) => void;
type StateListener = (state: WsConnectionState) => void;
type ReconnectListener = () => void;
type DisconnectListener = (code: number) => void;

export class ResponsesWsClient {
  private ws: WebSocket | undefined;
  private state: WsConnectionState = "closed";
  private destroyed = false;
  private hasOpenedOnce = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly subscribedConversations = new Set<string>();
  private readonly eventListeners = new Set<EventListener>();
  private readonly stateListeners = new Set<StateListener>();
  private readonly reconnectListeners = new Set<ReconnectListener>();
  private readonly disconnectListeners = new Set<DisconnectListener>();

  getState(): WsConnectionState {
    return this.state;
  }

  connect(): void {
    if (this.destroyed) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    this.setState(this.reconnectAttempt > 0 ? "reconnecting" : "connecting");
    const url = resolveAppWsUrl("/v1/console/responses");
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      const isReconnect = this.hasOpenedOnce;
      this.hasOpenedOnce = true;
      this.reconnectAttempt = 0;
      this.setState("open");
      for (const convId of this.subscribedConversations) {
        this.sendRaw({ type: "conversation.subscribe", conversation: convId });
      }
      if (isReconnect) {
        for (const listener of [...this.reconnectListeners]) listener();
      }
    };

    ws.onmessage = (msg) => {
      if (this.ws !== ws) return;
      try {
        const parsed = JSON.parse(String(msg.data)) as WsServerEvent;
        if (parsed && typeof parsed === "object" && typeof parsed.type === "string") {
          for (const listener of [...this.eventListeners]) listener(parsed);
        }
      } catch {
        // Ignore malformed frames.
      }
    };

    ws.onclose = (event: CloseEvent) => {
      if (this.ws !== ws) return;
      this.ws = undefined;
      if (this.destroyed) {
        this.setState("closed");
        return;
      }
      // Graceful 60-minute server rotation closes cleanly with code 1000 and reason "connection_rotate";
      // reconnect immediately with zero backoff so live streaming resumes seamlessly.
      if (event?.code === 1000 && event?.reason === "connection_rotate") {
        this.reconnectAttempt = 0;
        this.connect();
        return;
      }
      for (const listener of [...this.disconnectListeners]) listener(event?.code ?? 1006);
      this.scheduleReconnect();
    };

    ws.onerror = () => {
      // onclose drives reconnection.
    };
  }

  /** Immediately cancel backoff and reconnect (used after sleep/resume or network recovery). */
  reconnectNow(): void {
    if (this.destroyed) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.reconnectAttempt = 0;
    this.connect();
  }

  disconnect(): void {
    this.destroyed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    if (this.ws) {
      const socket = this.ws;
      this.ws = undefined;
      socket.close(1000, "client disconnect");
    }
    this.setState("closed");
  }

  onEvent(listener: EventListener): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  onState(listener: StateListener): () => void {
    this.stateListeners.add(listener);
    listener(this.state);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  onReconnect(listener: ReconnectListener): () => void {
    this.reconnectListeners.add(listener);
    return () => {
      this.reconnectListeners.delete(listener);
    };
  }

  onDisconnect(listener: DisconnectListener): () => void {
    this.disconnectListeners.add(listener);
    return () => {
      this.disconnectListeners.delete(listener);
    };
  }

  subscribeConversation(conversationId: string): void {
    if (this.subscribedConversations.has(conversationId)) return;
    this.subscribedConversations.add(conversationId);
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.sendRaw({ type: "conversation.subscribe", conversation: conversationId });
    }
  }

  unsubscribeConversation(conversationId: string): void {
    if (!this.subscribedConversations.delete(conversationId)) return;
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.sendRaw({ type: "conversation.unsubscribe", conversation: conversationId });
    }
  }

  createResponse(params: { conversation: string; input: unknown; streamId?: string }): boolean {
    return this.sendRaw({
      type: "response.create",
      conversation: params.conversation,
      input: params.input,
      ...(params.streamId ? { stream_id: params.streamId } : {}),
    });
  }

  steerResponse(params: { previousResponseId: string; input: unknown }): boolean {
    return this.sendRaw({
      type: "response.steer",
      previous_response_id: params.previousResponseId,
      input: params.input,
    });
  }

  cancelResponse(responseId?: string): boolean {
    return this.sendRaw({
      type: "response.cancel",
      ...(responseId ? { response_id: responseId } : {}),
    });
  }

  private sendRaw(payload: Record<string, unknown>): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(payload));
    return true;
  }

  private scheduleReconnect(): void {
    this.setState("reconnecting");
    const delayMs = Math.min(15_000, 500 * 2 ** Math.min(this.reconnectAttempt, 5));
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, delayMs);
  }

  private setState(next: WsConnectionState): void {
    if (this.state === next) return;
    this.state = next;
    for (const listener of [...this.stateListeners]) listener(next);
  }
}
