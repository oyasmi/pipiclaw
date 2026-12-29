/**
 * Pure scroll state machine & sessionStorage anchor cache for `MessageTimeline`.
 *
 * Priority per animation frame: `restoration > prepend > follow > layout`.
 * Keeps 2px tail-follow tolerance so user upward scrolling immediately cancels auto-follow
 * without fighting layout reflows or Safari overscroll clamping.
 */

export const TAIL_FOLLOW_TOLERANCE_PX = 2;
export const AUTO_LOAD_OLDER_THRESHOLD_PX = 64;
export const MAX_SAVED_SCROLL_CONVERSATIONS = 64;

const STORAGE_KEY = "pipiclaw.console.scrollAnchors.v1";

export interface ScrollAnchor {
  anchorId: string;
  offsetPx: number;
}

export interface ScrollSnapshot {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export function distanceFromBottom(snap: ScrollSnapshot): number {
  return Math.max(0, snap.scrollHeight - snap.scrollTop - snap.clientHeight);
}

export function isNearBottom(snap: ScrollSnapshot, tolerancePx = TAIL_FOLLOW_TOLERANCE_PX): boolean {
  return distanceFromBottom(snap) <= tolerancePx;
}

export function clampScrollTop(scrollTop: number, scrollHeight: number, clientHeight: number): number {
  const maxTop = Math.max(0, scrollHeight - clientHeight);
  return Math.max(0, Math.min(maxTop, scrollTop));
}

export type ScrollCommitKind = "restoration" | "prepend" | "follow" | "layout" | "none";

export interface PendingScrollState {
  restoration: ScrollAnchor | null;
  prependPrevHeight: number | null;
  followBottom: boolean;
  layoutDirty: boolean;
}

export function selectHighestPriorityCommit(pending: PendingScrollState): ScrollCommitKind {
  if (pending.restoration) return "restoration";
  if (pending.prependPrevHeight !== null) return "prepend";
  if (pending.followBottom) return "follow";
  if (pending.layoutDirty) return "layout";
  return "none";
}

function readAnchorMap(): Map<string, ScrollAnchor> {
  const map = new Map<string, ScrollAnchor>();
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return map;
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return map;
    for (const entry of parsed) {
      if (
        Array.isArray(entry) &&
        entry.length === 2 &&
        typeof entry[0] === "string" &&
        entry[1] &&
        typeof entry[1] === "object" &&
        typeof (entry[1] as ScrollAnchor).anchorId === "string" &&
        typeof (entry[1] as ScrollAnchor).offsetPx === "number" &&
        Number.isFinite((entry[1] as ScrollAnchor).offsetPx)
      ) {
        map.set(entry[0], {
          anchorId: (entry[1] as ScrollAnchor).anchorId,
          offsetPx: (entry[1] as ScrollAnchor).offsetPx,
        });
      }
    }
  } catch {
    // Ignore storage errors (private mode / quota).
  }
  return map;
}

function writeAnchorMap(map: Map<string, ScrollAnchor>): void {
  try {
    const entries = [...map.entries()].slice(-MAX_SAVED_SCROLL_CONVERSATIONS);
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(entries));
  } catch {
    // Ignore storage errors.
  }
}

export function loadSavedScrollAnchor(conversationId: string): ScrollAnchor | null {
  if (!conversationId) return null;
  const map = readAnchorMap();
  return map.get(conversationId) ?? null;
}

export function saveScrollAnchor(conversationId: string, anchor: ScrollAnchor | null): void {
  if (!conversationId) return;
  const map = readAnchorMap();
  if (!anchor) {
    if (!map.delete(conversationId)) return;
  } else {
    map.delete(conversationId);
    map.set(conversationId, anchor);
  }
  writeAnchorMap(map);
}
