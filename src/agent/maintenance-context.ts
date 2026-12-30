import { statSync } from "node:fs";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { type SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { peekActiveSessionFile } from "../channel/active-session-store.js";
import type { PipiclawSettingsManager } from "../config/settings.js";
import type { DeskConversation } from "../desk/types.js";
import * as log from "../log.js";
import { enqueueBoundaryReflectEntries } from "../memory/boundary-work.js";
import type { MemoryMaintenanceRuntimeContext } from "../memory/scheduler.js";
import type { TaskArchiveReflectRuntime } from "../memory/task-archive-digest.js";
import { retireModelRuntime } from "../models/credential-work.js";
import { findExactModelReferenceMatch } from "../models/reference.js";
import { createModelRequests } from "../models/requests.js";
import { createModelRuntime, refreshModelRegistry, resolveInitialModel, wrapModelRegistry } from "../models/runtime.js";
import { errorMessage } from "../shared/text-utils.js";

/** /new's local persistence path: no runner, credentials, inference, or memory queue. Fail-open so /new always recovers. */
export async function preserveMemoryBeforeNewSession(conversation: DeskConversation): Promise<void> {
	const file = join(conversation.conversationDir, peekActiveSessionFile(conversation.conversationDir));
	try {
		statSync(file);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		log.logWarn("memory.boundary.preserve_failed", "Boundary memory snapshot before /new failed", {
			channelId: conversation.channelId,
			reason: errorMessage(error),
		});
		return;
	}
	try {
		const session = SessionManager.open(file, conversation.conversationDir, conversation.cwd);
		await enqueueBoundaryReflectEntries(conversation, session.getBranch());
	} catch (error) {
		log.logWarn("memory.boundary.preserve_failed", "Boundary memory snapshot before /new failed", {
			channelId: conversation.channelId,
			reason: errorMessage(error),
		});
	}
}

export interface DetachedMaintenanceContextOptions {
	conversation: DeskConversation;
	workspaceDir: string;
	authConfigPath: string;
	modelsConfigPath: string;
	settingsManager: PipiclawSettingsManager;
}

interface CachedTranscript {
	mtimeMs: number;
	size: number;
	messages: AgentMessage[];
	sessionEntries: SessionEntry[];
}

// The maintenance scheduler visits idle conversations every tick; re-parsing an
// unchanged session file each time would be pure I/O waste for long-dead
// conversations. Keyed by session file, replaced whenever the file changes.
const transcriptCache = new Map<string, CachedTranscript>();

/** Test hook: drop cached transcripts so a fresh read is forced. */
export function clearDetachedMaintenanceCache(): void {
	transcriptCache.clear();
}

/**
 * Build a MemoryMaintenanceRuntimeContext for a conversation with no live runner,
 * straight from its active session on disk (the same file a runner would open). This is deliberately much lighter than a ChannelRunner:
 * no Agent, no AgentSession, no tool set, no sub-agent discovery — just the
 * persisted transcript, the resolved model, and current settings. Channels
 * that spoke this boot keep using their runner's in-memory context instead.
 *
 * Returns null when the conversation has no persisted transcript (nothing for the
 * memory pipeline to work with) or the transcript cannot be read.
 */
export interface DeskReflectRuntimeOptions {
	workspaceDir: string;
	authConfigPath: string;
	modelsConfigPath: string;
	settingsManager: PipiclawSettingsManager;
}

/**
 * Lightweight desk-level model runtime for background reflection that does not need a session
 * transcript (such as closed task archive digestion).
 */
export async function loadDeskReflectRuntime(options: DeskReflectRuntimeOptions): Promise<TaskArchiveReflectRuntime> {
	const modelRuntime = await createModelRuntime({
		authConfigPath: options.authConfigPath,
		modelsConfigPath: options.modelsConfigPath,
	});
	const modelRegistry = wrapModelRegistry(modelRuntime);
	const model = resolveInitialModel(modelRegistry, options.settingsManager, modelRuntime);
	const modelRequests = createModelRequests(modelRuntime);

	return {
		workspaceDir: options.workspaceDir,
		model,
		modelRequests,
		resolveFallbackModel: async () => {
			options.settingsManager.reload();
			const reference = options.settingsManager.getFallbackModelReference();
			if (!reference) return null;
			await refreshModelRegistry(modelRuntime);
			const { match } = findExactModelReferenceMatch(reference, modelRegistry.getAvailable());
			if (!match) return null;
			try {
				await modelRequests.ensureAuth(match);
				return match;
			} catch {
				return null;
			}
		},
		dispose: () => {
			void retireModelRuntime(modelRuntime);
		},
	};
}

export async function loadDetachedMaintenanceContext(
	options: DetachedMaintenanceContextOptions,
): Promise<MemoryMaintenanceRuntimeContext | null> {
	const { conversation } = options;
	const contextFile = join(conversation.conversationDir, peekActiveSessionFile(conversation.conversationDir));
	let stats: { mtimeMs: number; size: number };
	try {
		stats = statSync(contextFile);
	} catch {
		return null;
	}

	let cached = transcriptCache.get(contextFile);
	if (!cached || cached.mtimeMs !== stats.mtimeMs || cached.size !== stats.size) {
		try {
			const sessionManager = SessionManager.open(contextFile, conversation.conversationDir, conversation.cwd);
			cached = {
				mtimeMs: stats.mtimeMs,
				size: stats.size,
				messages: sessionManager.buildSessionContext().messages,
				sessionEntries: sessionManager.getBranch(),
			};
		} catch {
			return null;
		}
		transcriptCache.set(contextFile, cached);
	}
	const cachedTranscript = cached;
	const reflectRuntime = await loadDeskReflectRuntime(options);

	options.settingsManager.reload();
	return {
		conversation,
		...reflectRuntime,
		messages: () => [...cachedTranscript.messages],
		sessionEntries: () => [...cachedTranscript.sessionEntries],
		settings: { memoryMaintenance: options.settingsManager.getMemoryMaintenanceSettings() },
	};
}
