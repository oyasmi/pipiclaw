/**
 * Persistent single WebSocket client over same-origin `/v1/responses` (authenticated via HttpOnly Cookie).
 *
 * Manages conversation subscriptions, response streaming, mid-turn steering (`response.steer`),
 * cancellation (`response.cancel`), and exponential backoff reconnection.
 */

export type WsConnectionState = "connecting" | "open" | "reconnecting" | "closed";

export interface WsServerEvent {
  type: string;
  [key: string]: unknown;
}

type EventListener = (event: WsServerEvent) => void;
type StateListener = (state: WsConnectionState) => void;
type ReconnectListener = () => void;

export class ResponsesWsClient {
  private ws: WebSocket | undefined;
  private state: WsConnectionState = "closed";
  private destroyed = false;
  private hasOpenedOnce = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly subscribedConversations = new Set<string>();
  private readonly sentSubscriptions = new Set<string>();
  private readonly ackedConversations = new Set<string>();
  private readonly subscribeWaiters = new Map<string, Set<(acked: boolean) => void>>();
  private readonly eventListeners = new Set<EventListener>();
  private readonly stateListeners = new Set<StateListener>();
  private readonly reconnectListeners = new Set<ReconnectListener>();

  getState(): WsConnectionState {
    return this.state;
  }

  connect(): void {
    if (this.destroyed) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    this.setState(this.reconnectAttempt > 0 ? "reconnecting" : "connecting");
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const url = `${proto}//${window.location.host}/v1/responses`;
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      const isReconnect = this.hasOpenedOnce;
      this.hasOpenedOnce = true;
      this.reconnectAttempt = 0;
      this.sentSubscriptions.clear();
      this.ackedConversations.clear();
      this.setState("open");
      for (const convId of this.subscribedConversations) {
        if (this.sendRaw({ type: "conversation.subscribe", conversation: convId })) {
          this.sentSubscriptions.add(convId);
        }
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
          if (parsed.type === "conversation.subscribed" && typeof parsed.conversation === "string") {
            if (this.subscribedConversations.has(parsed.conversation)) {
              this.ackedConversations.add(parsed.conversation);
              this.resolveSubscribeWaiters(parsed.conversation, true);
            }
          } else if (parsed.type === "conversation.unsubscribed" && typeof parsed.conversation === "string") {
            this.ackedConversations.delete(parsed.conversation);
            this.sentSubscriptions.delete(parsed.conversation);
          }
          for (const listener of [...this.eventListeners]) listener(parsed);
        }
      } catch {
        // Ignore malformed frames.
      }
    };

    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = undefined;
      this.sentSubscriptions.clear();
      this.ackedConversations.clear();
      this.resolveAllSubscribeWaiters(false);
      if (this.destroyed) {
        this.setState("closed");
        return;
      }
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
    this.sentSubscriptions.clear();
    this.ackedConversations.clear();
    this.resolveAllSubscribeWaiters(false);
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

  subscribeConversation(conversationId: string): void {
    this.subscribedConversations.add(conversationId);
    if (this.ws?.readyState === WebSocket.OPEN && !this.sentSubscriptions.has(conversationId)) {
      if (this.sendRaw({ type: "conversation.subscribe", conversation: conversationId })) {
        this.sentSubscriptions.add(conversationId);
      }
    }
  }

  /**
   * Ensure the server has acknowledged `conversation.subscribe` before starting a turn on a newly
   * created or freshly switched conversation so token #1 streams directly without late-snapshot bursts.
   * Returns synchronously-resolved `true` on already-subscribed conversations and degrades gracefully
   * when the socket is offline so background HTTP sends never stall.
   */
  ensureConversationSubscribed(conversationId: string, timeoutMs = 1500): Promise<boolean> {
    this.subscribeConversation(conversationId);
    if (this.ws?.readyState === WebSocket.OPEN && this.ackedConversations.has(conversationId)) {
      return Promise.resolve(true);
    }
    if (!this.ws || (this.ws.readyState !== WebSocket.OPEN && this.ws.readyState !== WebSocket.CONNECTING)) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (acked: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const set = this.subscribeWaiters.get(conversationId);
        set?.delete(finish);
        if (set && set.size === 0) this.subscribeWaiters.delete(conversationId);
        resolve(acked);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      let set = this.subscribeWaiters.get(conversationId);
      if (!set) {
        set = new Set();
        this.subscribeWaiters.set(conversationId, set);
      }
      set.add(finish);
    });
  }

  unsubscribeConversation(conversationId: string): void {
    const wasSubscribed = this.subscribedConversations.delete(conversationId);
    this.sentSubscriptions.delete(conversationId);
    this.ackedConversations.delete(conversationId);
    this.resolveSubscribeWaiters(conversationId, false);
    if (!wasSubscribed) return;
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

  private resolveSubscribeWaiters(conversationId: string, acked: boolean): void {
    const set = this.subscribeWaiters.get(conversationId);
    if (!set) return;
    for (const finish of [...set]) finish(acked);
  }

  private resolveAllSubscribeWaiters(acked: boolean): void {
    for (const convId of [...this.subscribeWaiters.keys()]) {
      this.resolveSubscribeWaiters(convId, acked);
    }
  }

  private setState(next: WsConnectionState): void {
    if (this.state === next) return;
    this.state = next;
    for (const listener of [...this.stateListeners]) listener(next);
  }
}
