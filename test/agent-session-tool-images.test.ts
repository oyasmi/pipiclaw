import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import {
	AgentSession,
	convertToLlm,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { beforeAll, describe, expect, it } from "vitest";
import {
	cycleThinkingLevelWithConditionalPersist,
	initializeThinkingLevelCompat,
	setModelWithThinkingPreservation,
	setThinkingLevelWithConditionalPersist,
} from "../src/agent/session/session-adapter.js";
import { useTempDirs } from "./helpers/fixtures.js";

const tempDir = useTempDirs("pipiclaw-image-");
let sharedRuntime: ModelRuntime;

beforeAll(async () => {
	sharedRuntime = await ModelRuntime.create({ refreshOnCreate: false });
});

async function createSession(
	modelId: "gpt-4o-mini" | "gpt-5.4-mini" = "gpt-4o-mini",
	defaultThinkingLevel: "medium" | undefined = "medium",
) {
	const cwd = tempDir();
	const settingsManager = SettingsManager.inMemory({ defaultThinkingLevel });
	const sessionDir = join(cwd, "sessions");
	await mkdir(sessionDir, { recursive: true });
	const sessionManager = SessionManager.create(cwd, sessionDir);
	const model = getBuiltinModel("openai", modelId);
	if (!model) throw new Error("test model unavailable");
	const agent = new Agent({
		initialState: { systemPrompt: "", model, thinkingLevel: "off", tools: [] },
		convertToLlm,
		streamFn: sharedRuntime.streamSimple.bind(sharedRuntime),
	});
	const resourceLoader = new DefaultResourceLoader({ cwd, agentDir: cwd, noExtensions: true });
	const session = new AgentSession({
		agent,
		sessionManager,
		settingsManager,
		cwd,
		resourceLoader,
		modelRuntime: sharedRuntime,
	});
	return session;
}

describe("pi 0.83 thinking compatibility on real AgentSession", () => {
	it("reopens persisted thinking history with resolved defaults and no temporary entries", async () => {
		const cwd = tempDir();
		const sessionDir = join(cwd, "sessions");
		await mkdir(sessionDir, { recursive: true });
		const model = getBuiltinModel("openai", "gpt-5.4-mini");
		if (!model) throw new Error("test model unavailable");
		const make = (
			manager: SessionManager,
			settings: SettingsManager,
			initialThinkingLevel: "off" | "high" = "off",
		) => {
			const agent = new Agent({
				initialState: { systemPrompt: "", model, thinkingLevel: initialThinkingLevel, tools: [] },
				convertToLlm,
				streamFn: sharedRuntime.streamSimple.bind(sharedRuntime),
			});
			initializeThinkingLevelCompat(agent, model, manager, settings.getDefaultThinkingLevel());
			return new AgentSession({
				agent,
				sessionManager: manager,
				settingsManager: settings,
				cwd,
				resourceLoader: new DefaultResourceLoader({ cwd, agentDir: cwd, noExtensions: true }),
				modelRuntime: sharedRuntime,
			});
		};
		for (const configured of ["medium", undefined] as const) {
			const manager = SessionManager.create(cwd, sessionDir);
			const settings = SettingsManager.inMemory({ defaultThinkingLevel: configured });
			make(manager, settings);
			manager.appendThinkingLevelChange("high");
			const persistedHistory = manager.getBranch().filter((entry) => entry.type === "thinking_level_change");
			const file = manager.getSessionFile();
			if (!file) throw new Error("session file unavailable");
			const reopenedManager = SessionManager.open(file, sessionDir, cwd);
			const reopenedSettings = SettingsManager.inMemory({ defaultThinkingLevel: configured });
			const reopened = make(reopenedManager, reopenedSettings);
			await reopened.reload();
			expect(reopenedSettings.getDefaultThinkingLevel() ?? "medium").toBe("medium");
			expect(reopened.thinkingLevel).toBe(persistedHistory[0]?.thinkingLevel);
			expect(persistedHistory).toHaveLength(2);
			expect(reopenedManager.getBranch().filter((entry) => entry.type === "model_change")).toHaveLength(0);
		}
	});

	it("covers reasoning-to-reasoning and conditional cycle persistence without temporary entries", async () => {
		const session = await createSession("gpt-5.4-mini", "medium");
		Object.defineProperty(sharedRuntime, "checkAuth", { value: async () => true, configurable: true });
		setThinkingLevelWithConditionalPersist(session, "high");
		const beforeSame = session.sessionManager.getBranch().length;
		setThinkingLevelWithConditionalPersist(session, "high");
		expect(session.sessionManager.getBranch()).toHaveLength(beforeSame);
		const model = session.model;
		if (!model) throw new Error("test model unavailable");
		await setModelWithThinkingPreservation(session, session.settingsManager, model);
		expect(session.thinkingLevel).toBe("high");
		expect(session.settingsManager.getDefaultThinkingLevel()).toBe("high");
		expect(session.sessionManager.getBranch()).toHaveLength(beforeSame + 1);
		const beforeCycle = session.sessionManager.getBranch().length;
		cycleThinkingLevelWithConditionalPersist(session);
		expect(session.sessionManager.getBranch().length).toBeGreaterThan(beforeCycle);
	});

	it("restores the manager default after reasoning-to-nonreasoning model switch and failure", async () => {
		const session = await createSession("gpt-5.4-mini", "medium");
		Object.defineProperty(sharedRuntime, "checkAuth", { value: async () => true, configurable: true });
		const target = getBuiltinModel("openai", "gpt-4o-mini");
		if (!target) throw new Error("test target model unavailable");
		session.setThinkingLevel("high", { persist: true });
		const beforeEntries = session.sessionManager.getBranch().length;
		await setModelWithThinkingPreservation(session, session.settingsManager, target);
		expect(session.thinkingLevel).toBe("off");
		expect(session.settingsManager.getDefaultThinkingLevel()).toBe("high");
		expect(session.sessionManager.getBranch().length).toBe(beforeEntries + 2);
		const reasoningTarget = getBuiltinModel("openai", "gpt-5.4-mini");
		if (!reasoningTarget) throw new Error("test reasoning model unavailable");
		const beforeRestore = session.sessionManager.getBranch().length;
		await setModelWithThinkingPreservation(session, session.settingsManager, reasoningTarget);
		expect(session.thinkingLevel).toBe("high");
		expect(session.settingsManager.getDefaultThinkingLevel()).toBe("high");
		expect(session.sessionManager.getBranch().length).toBe(beforeRestore + 2);
		const failingSession = await createSession("gpt-5.4-mini", "medium");
		failingSession.setThinkingLevel("high", { persist: true });
		Object.defineProperty(failingSession, "setModel", {
			value: async () => {
				throw new Error("switch failed");
			},
			configurable: true,
		});
		await expect(
			setModelWithThinkingPreservation(failingSession, failingSession.settingsManager, target),
		).rejects.toThrow("switch failed");
		expect(failingSession.settingsManager.getDefaultThinkingLevel()).toBe("high");
	});
});
