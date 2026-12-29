/**
 * Browser-local desktop notification preferences and deduplicated dispatcher.
 *
 * Stored strictly in `localStorage` (default off). Fires only when the tab is hidden
 * (`document.visibilityState !== "visible"`), deduplicating repeated `(eventType, entityId, state)`
 * notifications so background updates never spam the user.
 */

const STORAGE_KEY = "pipiclaw.console.browserNotifications.enabled";

export function isBrowserNotificationSupported(): boolean {
  return typeof window !== "undefined" && typeof Notification !== "undefined";
}

export function getBrowserNotificationPermission(): NotificationPermission | "unsupported" {
  if (!isBrowserNotificationSupported()) return "unsupported";
  return Notification.permission;
}

export function readBrowserNotificationsEnabled(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeBrowserNotificationsEnabled(enabled: boolean): void {
  try {
    if (enabled) localStorage.setItem(STORAGE_KEY, "1");
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore storage quota/privacy failures.
  }
}

export async function requestBrowserNotificationPermission(): Promise<NotificationPermission | "unsupported"> {
  if (!isBrowserNotificationSupported()) return "unsupported";
  try {
    return await Notification.requestPermission();
  } catch {
    return Notification.permission;
  }
}

export interface ConsoleNotificationPayload {
  eventType: string;
  entityId: string;
  state: string;
  title: string;
  body: string;
  onClick?: () => void;
}

export class ConsoleNotificationDispatcher {
  private readonly seenKeys = new Set<string>();

  shouldNotify(key: string): boolean {
    if (!readBrowserNotificationsEnabled()) return false;
    if (!isBrowserNotificationSupported() || Notification.permission !== "granted") return false;
    if (typeof document !== "undefined" && document.visibilityState === "visible") return false;
    if (this.seenKeys.has(key)) return false;
    return true;
  }

  dispatch(payload: ConsoleNotificationPayload): boolean {
    const key = `${payload.eventType}\0${payload.entityId}\0${payload.state}`;
    if (!this.shouldNotify(key)) return false;
    this.seenKeys.add(key);
    if (this.seenKeys.size > 256) {
      const oldest = this.seenKeys.values().next().value;
      if (oldest !== undefined) this.seenKeys.delete(oldest);
    }
    try {
      const notification = new Notification(payload.title, {
        body: payload.body,
        tag: key,
      });
      notification.onclick = () => {
        window.focus();
        payload.onClick?.();
        notification.close();
      };
      return true;
    } catch {
      return false;
    }
  }

  clear(): void {
    this.seenKeys.clear();
  }
}
