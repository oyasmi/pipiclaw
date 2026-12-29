import type { DocumentPreviewTarget } from "./types";

export const MAX_INSPECTOR_DOCK_TABS = 8;

export type InspectorDockTab =
  | { id: "context"; kind: "context"; title: string }
  | { id: "files"; kind: "files"; title: string }
  | { id: "changes"; kind: "changes"; title: string }
  | { id: "background"; kind: "background"; title: string }
  | { id: string; kind: "document"; title: string; doc: DocumentPreviewTarget }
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

export function isPinnedInspectorTab(tab: InspectorDockTab): boolean {
  return tab.kind === "context" || tab.kind === "files" || tab.kind === "changes" || tab.kind === "background";
}

export const INITIAL_INSPECTOR_DOCK_STATE: InspectorDockState = {
  tabs: [
    { id: "context", kind: "context", title: "上下文" },
    { id: "files", kind: "files", title: "文件" },
    { id: "changes", kind: "changes", title: "变更" },
    { id: "background", kind: "background", title: "后台" },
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
    const evictIdx = nextTabs.findIndex((t) => !isPinnedInspectorTab(t) && t.id !== tab.id);
    if (evictIdx === -1) break;
    nextTabs.splice(evictIdx, 1);
  }
  return { tabs: nextTabs, activeTabId: tab.id };
}

export function closeInspectorDockTab(state: InspectorDockState, tabId: string): InspectorDockState {
  const idx = state.tabs.findIndex((t) => t.id === tabId);
  if (idx === -1) return state;
  const target = state.tabs[idx]!;
  if (isPinnedInspectorTab(target)) return state;
  const nextTabs = state.tabs.filter((t) => t.id !== tabId);
  const nextActive =
    state.activeTabId === tabId
      ? (nextTabs[Math.min(idx, nextTabs.length - 1)]?.id ?? nextTabs[0]?.id ?? "context")
      : state.activeTabId;
  return { tabs: nextTabs, activeTabId: nextActive };
}

/** Close all closable tabs except the currently active one (if closable). */
export function closeOtherInspectorDockTabs(state: InspectorDockState): InspectorDockState {
  const nextTabs = state.tabs.filter((t) => isPinnedInspectorTab(t) || t.id === state.activeTabId);
  return { tabs: nextTabs, activeTabId: state.activeTabId };
}

/** Close every closable document/log tab and fall back to the context tab if the active tab closed. */
export function closeAllClosableInspectorDockTabs(state: InspectorDockState): InspectorDockState {
  const nextTabs = state.tabs.filter((t) => isPinnedInspectorTab(t));
  const stillExists = nextTabs.some((t) => t.id === state.activeTabId);
  return { tabs: nextTabs, activeTabId: stillExists ? state.activeTabId : (nextTabs[0]?.id ?? "context") };
}
