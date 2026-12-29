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
