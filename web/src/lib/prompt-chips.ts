/**
 * Immutable per-conversation file reference chips attached in the Composer.
 *
 * Kept strictly in memory (never written to localStorage/sessionStorage). On accepted submit,
 * chips are consumed by object identity so any chip added while a request was in flight survives.
 */

export interface PromptFileChip {
  readonly id: string;
  readonly path: string;
  readonly name: string;
}

let chipSeq = 1;

export function createFileChip(path: string): PromptFileChip {
  const normalized = path.trim().replace(/^\.\//, "");
  const name = normalized.split("/").pop() || normalized;
  return { id: `chip_${chipSeq++}`, path: normalized, name };
}

export function addChipIfAbsent(list: readonly PromptFileChip[], path: string): PromptFileChip[] {
  const normalized = path.trim().replace(/^\.\//, "");
  if (!normalized || list.some((c) => c.path === normalized)) return [...list];
  return [...list, createFileChip(normalized)];
}

export function removeChipById(list: readonly PromptFileChip[], id: string): PromptFileChip[] {
  return list.filter((c) => c.id !== id);
}

/** Remove only chips whose object references were included in the accepted submit snapshot. */
export function consumeSubmittedChips(
  current: readonly PromptFileChip[],
  submittedSnapshot: readonly PromptFileChip[],
): PromptFileChip[] {
  if (submittedSnapshot.length === 0) return [...current];
  const consumed = new Set(submittedSnapshot);
  return current.filter((chip) => !consumed.has(chip));
}

export function formatPromptWithFileChips(text: string, chips: readonly PromptFileChip[]): string {
  if (chips.length === 0) return text;
  const refs = chips.map((c) => `@${c.path.includes(" ") ? `"${c.path}"` : c.path}`).join(" ");
  const trimmed = text.trim();
  return trimmed ? `${refs}\n${text}` : refs;
}
