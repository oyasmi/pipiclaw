import { useCallback, useEffect, useState } from "react";
import { getAppBasePath, resolveAppUrl } from "./app-url";

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  readonly userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

let deferredInstallPrompt: BeforeInstallPromptEvent | null = null;
const promptListeners = new Set<() => void>();
let installEventsBound = false;

function notifyInstallListeners(): void {
  for (const listener of promptListeners) listener();
}

function bindInstallEvents(): void {
  if (installEventsBound || typeof window === "undefined") return;
  installEventsBound = true;
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    deferredInstallPrompt = event as BeforeInstallPromptEvent;
    notifyInstallListeners();
  });
  window.addEventListener("appinstalled", () => {
    deferredInstallPrompt = null;
    notifyInstallListeners();
  });
}

function isRunningStandalone(): boolean {
  if (typeof window === "undefined") return false;
  if (window.matchMedia?.("(display-mode: standalone)").matches) return true;
  const nav = navigator as Navigator & { standalone?: boolean };
  return Boolean(nav.standalone);
}

/** Register the lightweight App Shell service worker in production builds. */
export function registerConsoleServiceWorker(): void {
  bindInstallEvents();
  if (typeof window === "undefined" || !("serviceWorker" in navigator)) return;
  if (!import.meta.env.PROD) return;
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register(resolveAppUrl("sw.js"), { scope: getAppBasePath() }).catch(() => undefined);
  });
}

export function usePwaInstall() {
  const [installed, setInstalled] = useState(isRunningStandalone);
  const [canPrompt, setCanPrompt] = useState(() => Boolean(deferredInstallPrompt));
  const [installing, setInstalling] = useState(false);

  useEffect(() => {
    bindInstallEvents();
    const sync = () => {
      setCanPrompt(Boolean(deferredInstallPrompt));
      setInstalled(isRunningStandalone());
    };
    promptListeners.add(sync);
    sync();

    const mq = typeof window !== "undefined" ? window.matchMedia?.("(display-mode: standalone)") : undefined;
    mq?.addEventListener?.("change", sync);
    return () => {
      promptListeners.delete(sync);
      mq?.removeEventListener?.("change", sync);
    };
  }, []);

  const promptInstall = useCallback(async (): Promise<"accepted" | "dismissed" | "unavailable"> => {
    const prompt = deferredInstallPrompt;
    if (!prompt) return "unavailable";
    setInstalling(true);
    try {
      await prompt.prompt();
      const choice = await prompt.userChoice;
      if (choice.outcome === "accepted") {
        deferredInstallPrompt = null;
        notifyInstallListeners();
      }
      return choice.outcome;
    } finally {
      setInstalling(false);
    }
  }, []);

  return { installed, canPrompt, installing, promptInstall };
}
