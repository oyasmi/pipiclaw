/**
 * Optional zero-cache sidecar generator for short Web Console conversation titles.
 *
 * Strictly opt-in (`channels.web.autoTitle: true`). Runs off the critical response path with
 * `thinkingLevel: "off"`, `cacheRetention: "none"`, `tools: []`, and an 8s hard `Promise.race`
 * deadline so providers that ignore `AbortSignal` can never hang background naming.
 */
import type { PipiclawSettingsManager } from "../config/settings.js";
import { runSidecarTask } from "../memory/sidecar-worker.js";
import { createModelRequests } from "../models/requests.js";
import { createModelRuntime, resolveInitialModel, wrapModelRegistry } from "../models/runtime.js";

const AUTO_TITLE_TIMEOUT_MS = 8_000;
const AUTO_TITLE_MAX_CHARS = 60;

function sanitizeTitle(raw: string): string | undefined {
	let withoutCtrl = "";
	for (let i = 0; i < raw.length; i++) {
		const code = raw.charCodeAt(i);
		withoutCtrl += code < 0x20 || code === 0x7f ? " " : raw[i]!;
	}
	const cleaned = withoutCtrl
		.replace(/^[\s"'`“”‘’#*-]+|[\s"'`“”‘’。！!.]+$/g, "")
		.replace(/\s+/g, " ")
		.trim();
	if (!cleaned) return undefined;
	return cleaned.length > AUTO_TITLE_MAX_CHARS ? cleaned.slice(0, AUTO_TITLE_MAX_CHARS).trim() : cleaned;
}

export async function generateConsoleConversationTitle(input: {
	authConfigPath: string;
	modelsConfigPath: string;
	settingsManager: PipiclawSettingsManager;
	channelId: string;
	desk: string;
	userText: string;
	assistantText: string;
}): Promise<string | undefined> {
	const userSnippet = input.userText.trim().slice(0, 600);
	const assistantSnippet = input.assistantText.trim().slice(0, 400);
	if (!userSnippet) return undefined;

	input.settingsManager.reload();
	const runtime = await createModelRuntime({
		authConfigPath: input.authConfigPath,
		modelsConfigPath: input.modelsConfigPath,
	});
	try {
		const registry = wrapModelRegistry(runtime);
		const model = resolveInitialModel(registry, input.settingsManager, runtime);
		const modelRequests = createModelRequests(runtime);
		const controller = new AbortController();
		let hardTimer: ReturnType<typeof setTimeout> | undefined;
		try {
			const result = await Promise.race([
				runSidecarTask({
					name: "console-auto-title",
					model,
					modelRequests,
					systemPrompt:
						"Generate a concise conversation title (4 to 16 Chinese characters or 3 to 7 English words) matching the user's language. Return only the plain title text without quotes, markdown, or trailing punctuation.",
					prompt: `User:\n${userSnippet}\n\nAssistant:\n${assistantSnippet}`,
					parse: (text) => sanitizeTitle(text),
					timeoutMs: AUTO_TITLE_TIMEOUT_MS,
					signal: controller.signal,
					usageContext: { channelId: input.channelId, desk: input.desk },
				}),
				new Promise<never>((_resolve, reject) => {
					hardTimer = setTimeout(() => {
						controller.abort();
						reject(new Error("auto-title hard timeout"));
					}, AUTO_TITLE_TIMEOUT_MS + 250);
					hardTimer.unref?.();
				}),
			]);
			return result.output;
		} finally {
			if (hardTimer) clearTimeout(hardTimer);
		}
	} finally {
		runtime.dispose();
	}
}
