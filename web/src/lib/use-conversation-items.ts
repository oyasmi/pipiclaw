import { type MutableRefObject, useCallback, useRef, useState } from "react";
import { toast } from "sonner";
import { api } from "./api-client";
import { formatApiErrorZh } from "./labels";
import { type ChatStreamState, mergeFetchedConversationItems } from "./stream-reducer";

/**
 * Manages paginated conversation item fetching, older-page loading, and abort lifecycle
 * for the active Web Console conversation.
 */
export function useConversationItems(options: {
  activeConvIdRef: MutableRefObject<string | null>;
  updateStreamForConv: (convId: string, updater: (prev: ChatStreamState) => ChatStreamState) => void;
}) {
  const { activeConvIdRef, updateStreamForConv } = options;
  const [itemsLoading, setItemsLoading] = useState(false);
  const [hasOlderItems, setHasOlderItems] = useState(false);
  const [oldestItemCursor, setOldestItemCursor] = useState<string | null>(null);
  const [loadingOlderItems, setLoadingOlderItems] = useState(false);
  const itemsAbortRef = useRef<AbortController | null>(null);

  const abortItems = useCallback(() => itemsAbortRef.current?.abort(), []);

  const resetPagination = useCallback(() => {
    setHasOlderItems(false);
    setOldestItemCursor(null);
  }, []);

  const loadConversationItems = useCallback(
    async (convId: string, showSpinner: boolean, replace = false) => {
      if (showSpinner) {
        itemsAbortRef.current?.abort();
        itemsAbortRef.current = new AbortController();
        setItemsLoading(true);
      }
      const signal = showSpinner ? itemsAbortRef.current?.signal : undefined;
      try {
        // Load the latest page newest-first so conversations exceeding 100 items never hide recent replies.
        const page = await api.listConversationItems(convId, { order: "desc", limit: 100, signal });
        if (activeConvIdRef.current !== convId || signal?.aborted) return;
        const latestChronological = [...page.data].reverse();
        if (showSpinner || replace) {
          setHasOlderItems(page.has_more);
          setOldestItemCursor(page.last_id ?? page.data.at(-1)?.id ?? null);
        }
        updateStreamForConv(convId, (prev) => {
          const preserveOlder = !(showSpinner || replace) && prev.items.length > 0;
          return {
            items: mergeFetchedConversationItems(prev.items, latestChronological, {
              streaming: prev.streaming,
              preserveOlder,
            }),
            activeResponseId: prev.streaming ? prev.activeResponseId : null,
            streaming: prev.streaming,
          };
        });
      } catch (err) {
        if (signal?.aborted) return;
        if (showSpinner) toast.error(formatApiErrorZh(err, "加载历史消息失败"));
      } finally {
        if (showSpinner && activeConvIdRef.current === convId && !signal?.aborted) setItemsLoading(false);
      }
    },
    [activeConvIdRef, updateStreamForConv],
  );

  const handleLoadOlderItems = useCallback(async () => {
    const convId = activeConvIdRef.current;
    if (!convId || !oldestItemCursor || loadingOlderItems) return;
    setLoadingOlderItems(true);
    try {
      const page = await api.listConversationItems(convId, {
        order: "desc",
        limit: 100,
        after: oldestItemCursor,
      });
      if (activeConvIdRef.current !== convId) return;
      const olderChronological = [...page.data].reverse();
      setHasOlderItems(page.has_more);
      setOldestItemCursor(page.last_id ?? page.data.at(-1)?.id ?? null);
      if (olderChronological.length > 0) {
        updateStreamForConv(convId, (prev) => {
          const existingIds = new Set(prev.items.map((item) => item.id));
          const uniqueOlder = olderChronological.filter((item) => !existingIds.has(item.id));
          return { ...prev, items: [...uniqueOlder, ...prev.items] };
        });
      }
    } catch (err) {
      toast.error(formatApiErrorZh(err, "加载更早消息失败"));
    } finally {
      setLoadingOlderItems(false);
    }
  }, [activeConvIdRef, loadingOlderItems, oldestItemCursor, updateStreamForConv]);

  return {
    itemsLoading,
    hasOlderItems,
    loadingOlderItems,
    abortItems,
    resetPagination,
    loadConversationItems,
    handleLoadOlderItems,
  };
}
