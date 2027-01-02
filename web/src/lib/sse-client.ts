import { resolveAppUrl } from "./app-url";
import type { ConsoleGlobalEvent } from "./types";

/**
 * Subscribe to the daemon's global `/v1/console/events` SSE stream.
 * Automatically reconnects via browser-native EventSource and invokes `onReconnect` so views
 * can refresh their baseline state without polling.
 */
export function subscribeConsoleEvents(options: {
  onEvent: (event: ConsoleGlobalEvent) => void;
  onReconnect?: () => void;
  onError?: () => void;
}): () => void {
  if (typeof EventSource === "undefined") return () => undefined;
  let openedOnce = false;
  const source = new EventSource(resolveAppUrl("/v1/console/events"), { withCredentials: true });

  const forward = (raw: MessageEvent) => {
    try {
      const parsed = JSON.parse(String(raw.data)) as ConsoleGlobalEvent;
      if (parsed && typeof parsed.type === "string") options.onEvent(parsed);
    } catch {
      // Ignore invalid payloads.
    }
  };

  source.addEventListener("ready", () => {
    if (openedOnce) options.onReconnect?.();
    openedOnce = true;
  });
  source.onerror = () => {
    options.onError?.();
  };
  source.addEventListener("conversation.updated", forward as EventListener);
  source.addEventListener("desk.updated", forward as EventListener);
  source.addEventListener("task.updated", forward as EventListener);
  source.addEventListener("run.updated", forward as EventListener);
  source.addEventListener("job.updated", forward as EventListener);
  source.addEventListener("assets.updated", forward as EventListener);
  source.addEventListener("runtime.notice", forward as EventListener);

  return () => {
    source.close();
  };
}
