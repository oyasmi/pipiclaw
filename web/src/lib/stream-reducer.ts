import type { WireConversationItem } from "./types";
import type { WsServerEvent } from "./ws-client";

export interface ChatStreamState {
  items: WireConversationItem[];
  activeResponseId: string | null;
  streaming: boolean;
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
      return {
        ...state,
        activeResponseId: typeof resp?.id === "string" ? resp.id : state.activeResponseId,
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
      const resp = event.response as { id?: string; output?: WireConversationItem[] } | undefined;
      let items = state.items;
      if (Array.isArray(resp?.output)) {
        for (const outItem of resp.output) {
          if (outItem && typeof outItem.id === "string") {
            items = upsertItem(items, outItem);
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
