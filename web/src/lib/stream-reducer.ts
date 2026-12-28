import type { WireConversationItem } from "./types";
import type { WsServerEvent } from "./ws-client";

export interface ChatStreamState {
  items: WireConversationItem[];
  activeResponseId: string | null;
  streaming: boolean;
}

export const EMPTY_CHAT_STREAM: ChatStreamState = { items: [], activeResponseId: null, streaming: false };

export interface WsStreamRouteState {
  streamsByConv: Map<string, ChatStreamState>;
  respToConv: Map<string, string>;
}

export interface WsStreamRouteResult {
  nextState: WsStreamRouteState;
  eventConvId: string | undefined;
  responseId: string | undefined;
  isTerminal: boolean;
  errorMessage?: string;
}

function extractConversationId(value: unknown): string | undefined {
  if (typeof value === "string" && value) return value;
  if (value && typeof value === "object" && "id" in value && typeof (value as { id?: unknown }).id === "string") {
    return (value as { id: string }).id;
  }
  return undefined;
}

/**
 * Pure multi-conversation router for Responses WebSocket events.
 * Routes deltas strictly to their owning conversation so background turns never bleed into the
 * active timeline, reads both nested and flat error shapes, and prunes `respToConv` on settlement.
 */
export function routeWsEvent(
  state: WsStreamRouteState,
  activeConvId: string | null,
  event: WsServerEvent,
): WsStreamRouteResult {
  if (event.type === "error") {
    const errObj = event.error as { message?: string } | undefined;
    const message =
      (typeof errObj?.message === "string" && errObj.message) ||
      (typeof event.message === "string" && event.message) ||
      "请求执行失败";
    const respId = typeof event.response_id === "string" ? event.response_id : undefined;
    const streamId = typeof event.stream_id === "string" ? event.stream_id : undefined;
    const eventConvId =
      extractConversationId(event.conversation) ??
      (respId ? state.respToConv.get(respId) : undefined) ??
      streamId ??
      activeConvId ??
      undefined;
    if (!eventConvId) {
      return { nextState: state, eventConvId: undefined, responseId: respId, isTerminal: true, errorMessage: message };
    }
    const streamsByConv = new Map(state.streamsByConv);
    const respToConv = new Map(state.respToConv);
    if (respId) respToConv.delete(respId);
    const prev = streamsByConv.get(eventConvId) ?? EMPTY_CHAT_STREAM;
    streamsByConv.set(eventConvId, { ...prev, streaming: false, activeResponseId: null });
    return {
      nextState: { streamsByConv, respToConv },
      eventConvId,
      responseId: respId,
      isTerminal: true,
      errorMessage: message,
    };
  }

  const resp = event.response as
    | { id?: string; conversation?: { id?: string } | string | null; incomplete_details?: { reason?: string } }
    | undefined;
  const respId =
    typeof resp?.id === "string" ? resp.id : typeof event.response_id === "string" ? event.response_id : undefined;
  const streamId = typeof event.stream_id === "string" ? event.stream_id : undefined;
  const convFromResp = extractConversationId(resp?.conversation);
  const eventConvId = convFromResp ?? (respId ? state.respToConv.get(respId) : undefined) ?? streamId;

  if (!eventConvId) {
    return { nextState: state, eventConvId: undefined, responseId: respId, isTerminal: false };
  }

  const streamsByConv = new Map(state.streamsByConv);
  const respToConv = new Map(state.respToConv);
  const prev = streamsByConv.get(eventConvId) ?? EMPTY_CHAT_STREAM;
  const updated = reduceStreamEvent(prev, event);
  streamsByConv.set(eventConvId, updated);

  const isSteered = event.type === "response.incomplete" && resp?.incomplete_details?.reason === "steered";
  const isTerminal =
    event.type === "response.completed" ||
    event.type === "response.failed" ||
    (event.type === "response.incomplete" && !isSteered);

  if (respId) {
    if (isTerminal) respToConv.delete(respId);
    else respToConv.set(respId, eventConvId);
  }

  return {
    nextState: { streamsByConv, respToConv },
    eventConvId,
    responseId: respId,
    isTerminal,
  };
}

function upsertItem(items: WireConversationItem[], incoming: WireConversationItem): WireConversationItem[] {
  const index = items.findIndex((item) => item.id === incoming.id);
  if (index === -1) return [...items, incoming];
  const next = [...items];
  next[index] = incoming;
  return next;
}

function updateItemById(
  items: WireConversationItem[],
  itemId: string,
  updater: (item: WireConversationItem) => WireConversationItem,
): WireConversationItem[] {
  const index = items.findIndex((item) => item.id === itemId);
  if (index === -1) return items;
  const next = [...items];
  next[index] = updater(next[index]!);
  return next;
}

/**
 * Pure reducer that merges OpenAI Responses stream events into the active conversation's item list.
 * Idempotent on item IDs so replayed or duplicate events never create duplicate bubbles.
 */
export function reduceStreamEvent(state: ChatStreamState, event: WsServerEvent): ChatStreamState {
  switch (event.type) {
    case "response.created":
    case "response.queued":
    case "response.in_progress": {
      const resp = event.response as { id?: string; status?: string } | undefined;
      const incomingId = typeof resp?.id === "string" ? resp.id : null;
      const isActive = event.type === "response.in_progress" || resp?.status === "in_progress";
      // Never let a queued follow-up steal `activeResponseId` from a response currently in progress.
      const nextActiveId = incomingId
        ? isActive || state.activeResponseId === null
          ? incomingId
          : state.activeResponseId
        : state.activeResponseId;
      return {
        ...state,
        activeResponseId: nextActiveId,
        streaming: true,
      };
    }

    case "response.output_item.added":
    case "response.output_item.done": {
      const item = event.item as WireConversationItem | undefined;
      if (!item || typeof item.id !== "string") return state;
      return {
        ...state,
        items: upsertItem(state.items, item),
      };
    }

    case "response.output_text.delta": {
      const itemId = typeof event.item_id === "string" ? event.item_id : "";
      const delta = typeof event.delta === "string" ? event.delta : "";
      if (!itemId || !delta) return state;
      return {
        ...state,
        items: updateItemById(state.items, itemId, (item) => {
          const prevText = item.content?.[0]?.text ?? "";
          return {
            ...item,
            content: [{ type: "output_text", text: prevText + delta }],
          };
        }),
      };
    }

    case "response.output_text.done": {
      const itemId = typeof event.item_id === "string" ? event.item_id : "";
      const text = typeof event.text === "string" ? event.text : undefined;
      if (!itemId || text === undefined) return state;
      return {
        ...state,
        items: updateItemById(state.items, itemId, (item) => ({
          ...item,
          content: [{ type: "output_text", text }],
        })),
      };
    }

    case "response.reasoning_summary_text.delta": {
      const itemId = typeof event.item_id === "string" ? event.item_id : "";
      const delta = typeof event.delta === "string" ? event.delta : "";
      if (!itemId || !delta) return state;
      return {
        ...state,
        items: updateItemById(state.items, itemId, (item) => {
          const prev = item.summary?.[0]?.text ?? "";
          return {
            ...item,
            summary: [{ type: "summary_text", text: prev + delta }],
          };
        }),
      };
    }

    case "response.reasoning_summary_text.done": {
      const itemId = typeof event.item_id === "string" ? event.item_id : "";
      const text = typeof event.text === "string" ? event.text : undefined;
      if (!itemId || text === undefined) return state;
      return {
        ...state,
        items: updateItemById(state.items, itemId, (item) => ({
          ...item,
          summary: [{ type: "summary_text", text }],
        })),
      };
    }

    case "response.mcp_call_arguments.done": {
      const itemId = typeof event.item_id === "string" ? event.item_id : "";
      const args = typeof event.arguments === "string" ? event.arguments : undefined;
      if (!itemId || args === undefined) return state;
      return {
        ...state,
        items: updateItemById(state.items, itemId, (item) => ({
          ...item,
          arguments: args,
        })),
      };
    }

    case "response.completed":
    case "response.failed": {
      const resp = event.response as
        | { id?: string; created_at?: number; completed_at?: number | null; output?: WireConversationItem[] }
        | undefined;
      const respTs =
        typeof resp?.completed_at === "number"
          ? resp.completed_at
          : typeof resp?.created_at === "number"
            ? resp.created_at
            : Math.floor(Date.now() / 1000);
      let items = state.items;
      if (Array.isArray(resp?.output)) {
        for (const outItem of resp.output) {
          if (outItem && typeof outItem.id === "string") {
            items = upsertItem(items, {
              ...outItem,
              ...(resp.id && !outItem.pipiclaw_response_id ? { pipiclaw_response_id: resp.id } : {}),
              ...(outItem.pipiclaw_created_at === undefined ? { pipiclaw_created_at: respTs } : {}),
            });
          }
        }
      }
      const sameResp = !resp?.id || resp.id === state.activeResponseId;
      return {
        items,
        activeResponseId: sameResp ? null : state.activeResponseId,
        streaming: sameResp ? false : state.streaming,
      };
    }

    case "response.incomplete": {
      const resp = event.response as { id?: string; incomplete_details?: { reason?: string } } | undefined;
      const steered = resp?.incomplete_details?.reason === "steered";
      return {
        ...state,
        activeResponseId: steered ? state.activeResponseId : null,
        streaming: steered,
      };
    }

    default:
      return state;
  }
}

function itemLiveTextLength(item: WireConversationItem): number {
  if (item.type === "reasoning") {
    return (item.summary ?? []).reduce((sum, part) => sum + (part.text?.length ?? 0), 0);
  }
  if (item.type === "message") {
    return (item.content ?? []).reduce((sum, part) => sum + (part.text?.length ?? 0), 0);
  }
  return 0;
}

function isTerminalItemStatus(status: string | undefined): boolean {
  return status === "completed" || status === "failed" || status === "incomplete";
}

/**
 * Merge newly fetched conversation items with existing in-memory items monotonically without
 * clobbering live in-progress streaming deltas or regressing completed items to stale snapshots.
 */
export function mergeFetchedConversationItems(
  prevItems: readonly WireConversationItem[],
  fetchedItems: readonly WireConversationItem[],
  options: { streaming: boolean; preserveOlder: boolean },
): WireConversationItem[] {
  const prevById = new Map<string, WireConversationItem>();
  for (const item of prevItems) prevById.set(item.id, item);

  const fetchedIds = new Set(fetchedItems.map((item) => item.id));
  const mergedLatest = fetchedItems.map((incoming) => {
    const existing = prevById.get(incoming.id);
    if (!existing) return incoming;
    if (incoming.status === "in_progress" && isTerminalItemStatus(existing.status)) {
      return existing;
    }
    if (existing.status === "in_progress" && incoming.status === "in_progress") {
      return itemLiveTextLength(existing) > itemLiveTextLength(incoming) ? existing : incoming;
    }
    return incoming;
  });

  // Preserve in-progress live stream items (reasoning/tools/assistant text) that arrived over WS
  // after this HTTP snapshot was captured so concurrent refreshes never flicker or drop live output.
  if (options.streaming && prevItems.length > 0) {
    let lastKnownIdx = -1;
    for (let i = prevItems.length - 1; i >= 0; i--) {
      if (fetchedIds.has(prevItems[i]!.id)) {
        lastKnownIdx = i;
        break;
      }
    }
    const trailingLive = prevItems
      .slice(lastKnownIdx + 1)
      .filter((item) => !fetchedIds.has(item.id) && !item.id.startsWith("opt_user_") && item.role !== "user");
    if (trailingLive.length > 0) {
      mergedLatest.push(...trailingLive);
    }
  }

  if (!options.preserveOlder || prevItems.length === 0) {
    return mergedLatest;
  }

  const latestIds = new Set(mergedLatest.map((item) => item.id));
  const firstLatestId = mergedLatest[0]?.id;
  const firstLatestIndex = firstLatestId ? prevItems.findIndex((item) => item.id === firstLatestId) : -1;
  const preservedOlder =
    firstLatestIndex > 0 ? prevItems.slice(0, firstLatestIndex).filter((item) => !latestIds.has(item.id)) : [];
  return preservedOlder.length > 0 ? [...preservedOlder, ...mergedLatest] : mergedLatest;
}
