import { describe, expect, it, vi } from "vitest";
import {
  getAppBasePath,
  resetAppBasePathForTest,
  resolveAppUrl,
  stripAppBasePath,
  withAppBasePath,
} from "@/lib/app-url";
import { TrailingRefreshCoordinator } from "@/lib/browser-resume";
import { ConsoleNotificationDispatcher } from "@/lib/notifications";
import { ResponsesWsClient } from "@/lib/ws-client";

describe("subpath URL resolution", () => {
  it("strips and prepends mounted subpath prefixes cleanly", () => {
    expect(stripAppBasePath("/pipiclaw", "/pipiclaw/")).toBe("/");
    expect(stripAppBasePath("/pipiclaw/", "/pipiclaw/")).toBe("/");
    expect(stripAppBasePath("/pipiclaw/c/conv_1", "/pipiclaw/")).toBe("/c/conv_1");
    expect(withAppBasePath("/tasks/t1", "/pipiclaw/")).toBe("/pipiclaw/tasks/t1");
    expect(withAppBasePath("/", "/pipiclaw/")).toBe("/pipiclaw/");
    expect(withAppBasePath("/tasks", "/")).toBe("/tasks");
    expect(resolveAppUrl("/v1/console/models")).toContain("/v1/console/models");
  });

  it("freezes mount prefix across SPA pushState transitions when <base href='./'> is injected", () => {
    const baseEl = document.createElement("base");
    baseEl.setAttribute("href", "./");
    document.head.appendChild(baseEl);
    window.history.replaceState(null, "", "/pipiclaw/");
    try {
      resetAppBasePathForTest();
      expect(getAppBasePath()).toBe("/pipiclaw/");
      expect(baseEl.getAttribute("href")).toBe("/pipiclaw/");
      window.history.pushState(null, "", "/pipiclaw/c/conv_1");
      expect(getAppBasePath()).toBe("/pipiclaw/");
      expect(resolveAppUrl("/v1/console/models")).toBe("/pipiclaw/v1/console/models");
      expect(resolveAppUrl("/brand-mark.svg")).toBe("/pipiclaw/brand-mark.svg");
    } finally {
      window.history.replaceState(null, "", "/");
      baseEl.remove();
      resetAppBasePathForTest();
    }
  });
});

describe("trailing refresh coordinator", () => {
  it("coalesces overlapping triggers into at most one trailing rerun", async () => {
    let runs = 0;
    let releaseFirst!: () => void;
    const firstDone = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const coordinator = new TrailingRefreshCoordinator(async () => {
      runs += 1;
      if (runs === 1) await firstDone;
    });

    coordinator.trigger();
    coordinator.trigger();
    coordinator.trigger();
    await Promise.resolve();
    expect(runs).toBe(1);
    releaseFirst();
    await new Promise((r) => setTimeout(r, 20));
    expect(runs).toBe(2);
  });
});

describe("browser notification dispatcher", () => {
  it("stays off by default and skips visible tabs", () => {
    const spy = vi.fn();
    const dispatcher = new ConsoleNotificationDispatcher();
    expect(
      dispatcher.dispatch({
        eventType: "task.updated",
        entityId: "t1",
        state: "waiting",
        title: "等待回复",
        body: "test",
        onClick: spy,
      }),
    ).toBe(false);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("ResponsesWsClient reconnection", () => {
  it("reconnects immediately on graceful server connection_rotate and backs off exponentially on abnormal closes", () => {
    vi.useFakeTimers();
    const origWs = globalThis.WebSocket;
    const sockets: MockWs[] = [];

    class MockWs {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      readyState = MockWs.CONNECTING;
      onopen: (() => void) | null = null;
      onclose: ((ev: CloseEvent) => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      readonly sent: string[] = [];

      constructor(public readonly url: string) {
        sockets.push(this);
      }

      send(data: string) {
        this.sent.push(data);
      }

      close() {
        this.readyState = MockWs.CLOSED;
      }

      open() {
        this.readyState = MockWs.OPEN;
        this.onopen?.();
      }

      triggerClose(code: number, reason = "") {
        this.readyState = MockWs.CLOSED;
        this.onclose?.({ code, reason } as CloseEvent);
      }
    }

    globalThis.WebSocket = MockWs as unknown as typeof WebSocket;
    try {
      const client = new ResponsesWsClient();
      const onReconnect = vi.fn();
      client.onReconnect(onReconnect);
      client.subscribeConversation("conv_1");
      client.connect();

      expect(sockets).toHaveLength(1);
      sockets[0]!.open();
      expect(client.getState()).toBe("open");

      // Server graceful rotation closes with 1000/"connection_rotate" -> immediate 0ms reconnect
      sockets[0]!.triggerClose(1000, "connection_rotate");
      expect(sockets).toHaveLength(2);
      expect(client.getState()).toBe("connecting");
      sockets[1]!.open();
      expect(client.getState()).toBe("open");
      expect(onReconnect).toHaveBeenCalledTimes(1);

      // Abnormal close uses exponential backoff (500ms -> 1000ms)
      sockets[1]!.triggerClose(1006, "");
      expect(client.getState()).toBe("reconnecting");
      expect(sockets).toHaveLength(2);
      vi.advanceTimersByTime(499);
      expect(sockets).toHaveLength(2);
      vi.advanceTimersByTime(1);
      expect(sockets).toHaveLength(3);

      sockets[2]!.triggerClose(1006, "");
      vi.advanceTimersByTime(999);
      expect(sockets).toHaveLength(3);
      vi.advanceTimersByTime(1);
      expect(sockets).toHaveLength(4);

      client.disconnect();
      expect(client.getState()).toBe("closed");
    } finally {
      globalThis.WebSocket = origWs;
      vi.useRealTimers();
    }
  });
});
