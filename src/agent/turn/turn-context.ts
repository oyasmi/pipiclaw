/**
 * The dynamic context that rides a turn rather than the system prompt (so the channels of a desk
 * share one cached prompt prefix): the desk capsule, the task agenda digest, and the first-turn
 * memory bootstrap.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { GroupTurnContext } from "../../channel/ingress.js";
import { TASK_DIGEST_SETTINGS } from "../../config/settings.js";
import type { DeskConversation } from "../../desk/types.js";
import {
	buildJournalBlocksForBootstrap,
	buildMemoryIndexForBootstrap,
	clipWorkspaceMemoryForBootstrap,
} from "../../memory/index-budget.js";
import { readRecentJournalForBootstrap } from "../../memory/journal.js";
import { renderMemoryBootstrap } from "../../memory/render.js";
import { listMemoryEntries } from "../../memory/store.js";
import { localDayKey } from "../../shared/local-time.js";
import { buildTaskDigest, TASK_AGENDA_MAX_UNITS } from "./task-digest.js";

function formatOtherMentions(groupContext: GroupTurnContext): string {
	const ids = groupContext.otherMentionedUserIds?.filter((id) => id.trim().length > 0) ?? [];
	const count = groupContext.otherMentionCount ?? 0;
	if (ids.length > 0) {
		const listed = ids.map((id) => `userId=${id}`).join(", ");
		const extra = Math.max(0, count - ids.length);
		return extra > 0 ? `${listed} + ${extra} other ${extra === 1 ? "member" : "members"}` : listed;
	}
	return count === 1 ? "1 member" : `${count} members`;
}

/**
 * Render one turn-local `GroupChat:` hint tailored to the `(quotedBot, otherMentionCount > 0)`
 * quadrant so the model gets an accurate prior without bloating the cached system prompt (spec 078).
 */
function renderGroupTurnHint(groupContext: GroupTurnContext): string {
	const quotedBot = groupContext.quotedBot === true;
	const hasOthers = (groupContext.otherMentionCount ?? 0) > 0 || (groupContext.otherMentionedUserIds?.length ?? 0) > 0;
	if (quotedBot && hasOthers) {
		return (
			`GroupChat: Triggered in a group chat by quoting your message while also @mentioning others (${formatOtherMentions(groupContext)}). ` +
			"Quoting your message automatically @mentions you in DingTalk, so this is very likely directed at the other mentioned teammate(s) rather than you — " +
			"default to replying with exactly [SILENT] without calling tools unless the message explicitly asks you to answer or act."
		);
	}
	if (quotedBot) {
		return (
			"GroupChat: Triggered in a group chat by quoting your message (no other teammates @mentioned). " +
			"Quoting your message automatically @mentions you in DingTalk; because no one else is @mentioned, this is usually directed at you — " +
			"respond normally unless it is clearly just a side note/acknowledgement for teammates, in which case reply with exactly [SILENT] without calling tools."
		);
	}
	if (hasOthers) {
		return (
			`GroupChat: You were @mentioned in a group chat alongside others (${formatOtherMentions(groupContext)}). ` +
			"Respond normally if addressed to you; if it is clearly teammates discussing among themselves rather than asking you to answer or act, " +
			"reply with exactly [SILENT] without calling tools."
		);
	}
	return (
		"GroupChat: You were @mentioned in a group chat. " +
		"Respond normally when addressed; if it is clearly not asking you to answer or act, reply with exactly [SILENT] without calling tools."
	);
}

/**
 * The per-turn desk capsule (spec 058, D16): which desk this is, where its directory is, and which
 * channel this conversation comes from. Only the current desk and channel — never the desk's other
 * bindings. The memory/task/event tools are already bound to the desk, so the model only needs
 * the directory when it wants to read a file directly.
 */
/** Stable fingerprint of the non-group fields in `<runtime_turn_context>` for change detection. */
export function deskTurnContextFingerprint(
	conversation: DeskConversation,
	channelLabel: string | undefined,
	workspaceDir: string,
): string {
	return JSON.stringify([
		workspaceDir,
		conversation.desk,
		conversation.deskDir,
		conversation.cwd,
		conversation.channelId,
		channelLabel ?? "",
	]);
}

export function renderDeskTurnContext(
	conversation: DeskConversation,
	/** How the channel is named to the user (`Transport.describe`), when it has a name. */
	channelLabel: string | undefined,
	workspaceDir: string,
	groupContext?: GroupTurnContext,
): string {
	return [
		"<runtime_turn_context>",
		`Workspace: ${workspaceDir}`,
		`Desk: ${conversation.desk} (${conversation.deskDir})`,
		`Cwd: ${conversation.cwd}`,
		`Channel: ${conversation.channelId}${channelLabel ? ` (${channelLabel})` : ""}`,
		...(groupContext ? [renderGroupTurnHint(groupContext)] : []),
		"</runtime_turn_context>",
	].join("\n");
}

/** Gated by the same master autonomy switch as the task_* tools and the task lane. */
export function buildTaskDigestForTurn(deskDir: string, channelId: string): Promise<string> {
	return buildTaskDigest({
		deskDir,
		channelId,
		maxTasks: TASK_DIGEST_SETTINGS.maxTasks,
		maxChars: TASK_DIGEST_SETTINGS.maxChars,
		maxUnits: TASK_AGENDA_MAX_UNITS,
	});
}

/**
 * assemble `<memory_bootstrap>` for the first turn of a session — workspace
 * MEMORY.md (whole H2 sections, budgeted) + the desk memory index (full, or budget-tiered) +
 * today's journal tail.
 */
export async function buildFirstTurnMemoryBootstrap(deskDir: string, workspaceDir: string): Promise<string> {
	const readOptionalFile = async (path: string): Promise<string> => {
		try {
			return await readFile(path, "utf-8");
		} catch {
			return "";
		}
	};

	const today = localDayKey();
	const [entries, workspaceMemory, recentJournal] = await Promise.all([
		listMemoryEntries(deskDir).catch(() => []),
		readOptionalFile(join(workspaceDir, "MEMORY.md")),
		readRecentJournalForBootstrap(deskDir, today).catch(
			(): Awaited<ReturnType<typeof readRecentJournalForBootstrap>> => ({ todayText: "" }),
		),
	]);

	const index = buildMemoryIndexForBootstrap(entries);
	const journal = buildJournalBlocksForBootstrap({
		todayDate: today,
		todayText: recentJournal.todayText,
		previous: recentJournal.previous,
	});
	return renderMemoryBootstrap({
		workspaceMemory: clipWorkspaceMemoryForBootstrap(workspaceMemory),
		memoryIndex: entries.length > 0 ? index.text : "",
		journal: journal.length > 0 ? journal : undefined,
	});
}
