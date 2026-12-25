import type { DocumentPreviewTarget } from "./types";

export const MAX_INSPECTOR_DOCK_TABS = 8;

export type InspectorDockTab =
  | { id: "context"; kind: "context"; title: string }
  | { id: "background"; kind: "background"; title: string }
  | { id: string; kind: "document"; title: string; doc: DocumentPreviewTarget }
  | { id: string; kind: "diff"; title: string; desk: string; taskId: string; source?: string; rev?: string }
  | {
      id: string;
      kind: "log";
      title: string;
      desk: string;
      targetKind: "run" | "job";
      targetId: string;
      stream?: "output" | "stderr";
    };

export interface InspectorDockState {
  tabs: InspectorDockTab[];
  activeTabId: string;
}

export const INITIAL_INSPECTOR_DOCK_STATE: InspectorDockState = {
  tabs: [
    { id: "context", kind: "context", title: "上下文与用量" },
    { id: "background", kind: "background", title: "后台速览" },
  ],
  activeTabId: "context",
};

/**
 * Open or focus a tab in the right inspector dock, capping total tabs at `MAX_INSPECTOR_DOCK_TABS`
 * by evicting the oldest non-pinned (closable) tab first.
 */
export function openInspectorDockTab(state: InspectorDockState, tab: InspectorDockTab): InspectorDockState {
  const existingIdx = state.tabs.findIndex((t) => t.id === tab.id);
  if (existingIdx !== -1) {
    const nextTabs = [...state.tabs];
    nextTabs[existingIdx] = tab;
    return { tabs: nextTabs, activeTabId: tab.id };
  }
  const nextTabs = [...state.tabs, tab];
  while (nextTabs.length > MAX_INSPECTOR_DOCK_TABS) {
    const evictIdx = nextTabs.findIndex((t) => t.kind !== "context" && t.kind !== "background" && t.id !== tab.id);
    if (evictIdx === -1) break;
    nextTabs.splice(evictIdx, 1);
  }
  return { tabs: nextTabs, activeTabId: tab.id };
}

export function closeInspectorDockTab(state: InspectorDockState, tabId: string): InspectorDockState {
  const idx = state.tabs.findIndex((t) => t.id === tabId);
  if (idx === -1) return state;
  const target = state.tabs[idx]!;
  if (target.kind === "context" || target.kind === "background") return state;
  const nextTabs = state.tabs.filter((t) => t.id !== tabId);
  const nextActive =
    state.activeTabId === tabId
      ? (nextTabs[Math.min(idx, nextTabs.length - 1)]?.id ?? nextTabs[0]?.id ?? "context")
      : state.activeTabId;
  return { tabs: nextTabs, activeTabId: nextActive };
}
