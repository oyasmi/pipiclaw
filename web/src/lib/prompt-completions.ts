/**
 * Pure parser for Composer prompt completion triggers:
 * - `/` at the start of the input opens slash commands.
 * - `@` or `@"` opens tracked workspace file suggestions.
 * - `!@` or `@ ` opens all-file suggestions (including hidden/ignored non-sensitive files).
 */

export type PromptCompletionTrigger =
  | { kind: "slash"; start: number; end: number; query: string }
  | { kind: "file"; mode: "tracked" | "all"; start: number; end: number; query: string; quoted: boolean };

function isBoundaryBefore(text: string, index: number): boolean {
  if (index <= 0) return true;
  const prev = text[index - 1]!;
  return /\s|[([{,;:，。（「【]/.test(prev);
}

export function detectPromptCompletion(text: string, caret: number): PromptCompletionTrigger | null {
  const safeCaret = Math.max(0, Math.min(text.length, caret));
  const before = text.slice(0, safeCaret);

  // Slash command completion only when `/` is the first non-whitespace token on the first line.
  const slashMatch = /^\/([^\s/]*)$/.exec(before);
  if (slashMatch) {
    return {
      kind: "slash",
      start: 0,
      end: safeCaret,
      query: slashMatch[1] ?? "",
    };
  }

  // `!@<query>` for all files (including ignored/hidden non-sensitive).
  const allBangIdx = before.lastIndexOf("!@");
  if (allBangIdx !== -1 && isBoundaryBefore(before, allBangIdx)) {
    const rest = before.slice(allBangIdx + 2);
    if (!/\n/.test(rest)) {
      const quoted = rest.startsWith('"');
      const query = quoted ? rest.slice(1) : rest;
      if (quoted || !/\s/.test(query)) {
        return { kind: "file", mode: "all", start: allBangIdx, end: safeCaret, query, quoted };
      }
    }
  }

  // `@"<query>`, `@ <query>` (all mode), or `@<query>` (tracked mode).
  for (let i = before.length - 1; i >= 0; i--) {
    const ch = before[i]!;
    if (ch === "\n") break;
    if (ch !== "@") continue;
    if (i > 0 && before[i - 1] === "!") continue;
    if (!isBoundaryBefore(before, i)) continue;
    const rest = before.slice(i + 1);
    if (rest.startsWith(" ")) {
      const query = rest.slice(1);
      if (!/\s/.test(query)) {
        return { kind: "file", mode: "all", start: i, end: safeCaret, query, quoted: false };
      }
      return null;
    }
    if (rest.startsWith('"')) {
      const query = rest.slice(1);
      if (!query.includes('"')) {
        return { kind: "file", mode: "tracked", start: i, end: safeCaret, query, quoted: true };
      }
      return null;
    }
    if (!/\s/.test(rest)) {
      return { kind: "file", mode: "tracked", start: i, end: safeCaret, query: rest, quoted: false };
    }
    return null;
  }

  return null;
}

export function removeTriggerRange(text: string, trigger: PromptCompletionTrigger): { text: string; caret: number } {
  const before = text.slice(0, trigger.start);
  const after = text.slice(trigger.end);
  const merged = before + after;
  return { text: merged, caret: before.length };
}
