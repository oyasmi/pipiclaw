import type { Api, Model } from "@earendil-works/pi-ai";
import { getBuiltinModel as getModel } from "@earendil-works/pi-ai/providers/all";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import type { PipiclawSettingsManager } from "../src/config/settings.js";
import { findExactModelReferenceMatch, findModelReferenceMatch, formatModelList } from "../src/models/reference.js";
import { resolveInitialModel } from "../src/models/runtime.js";

const anthropicModel = getModel("anthropic", "claude-sonnet-4-6");
const openaiModel = getModel("openai", "gpt-4o-mini");

if (!anthropicModel || !openaiModel) {
	throw new Error("Expected built-in models to exist for tests");
}

function makeRegistry(availableModels: Model<Api>[], findResult?: Model<Api>): ModelRegistry {
	return {
		getAvailable: () => availableModels,
		find: () => findResult,
	} as unknown as ModelRegistry;
}

function makeSettings(defaultProvider?: string, defaultModel?: string): PipiclawSettingsManager {
	return {
		getDefaultModelParts: () =>
			defaultProvider && defaultModel ? { provider: defaultProvider, modelId: defaultModel } : null,
	} as unknown as PipiclawSettingsManager;
}

describe("model-utils", () => {
	it("reports ambiguous and missing bare model references", () => {
		expect(findExactModelReferenceMatch("anthropic/claude-sonnet-4-6", [anthropicModel, openaiModel])).toEqual({
			match: anthropicModel,
			ambiguous: false,
		});
		expect(findExactModelReferenceMatch("gpt-4o-mini", [anthropicModel, openaiModel])).toEqual({
			match: openaiModel,
			ambiguous: false,
		});
		const duplicateOpenAi = { ...openaiModel, provider: "openrouter" as Api } as Model<Api>;
		expect(findExactModelReferenceMatch("gpt-4o-mini", [openaiModel, duplicateOpenAi])).toEqual({
			ambiguous: true,
		});
		expect(findExactModelReferenceMatch("missing-model", [anthropicModel, openaiModel])).toEqual({
			ambiguous: false,
		});
	});

	it("supports unique substring matches without fuzzy normalization", () => {
		const bailianGlm = { provider: "bailian", id: "glm-5", name: "GLM 5" } as Model<Api>;
		const bailianKimi = { provider: "bailian", id: "kimi-k2.5", name: "Kimi K2.5" } as Model<Api>;
		const zpaiTurbo = { provider: "zpai", id: "glm-5-turbo", name: "GLM 5 Turbo" } as Model<Api>;

		expect(findModelReferenceMatch("turbo", [bailianGlm, bailianKimi, zpaiTurbo])).toEqual({
			match: zpaiTurbo,
			ambiguous: false,
		});
		expect(findModelReferenceMatch("zpai", [bailianGlm, bailianKimi, zpaiTurbo])).toEqual({
			match: zpaiTurbo,
			ambiguous: false,
		});
		expect(findModelReferenceMatch("k2.5", [bailianGlm, bailianKimi, zpaiTurbo])).toEqual({
			match: bailianKimi,
			ambiguous: false,
		});
		expect(findModelReferenceMatch("glm", [bailianGlm, bailianKimi, zpaiTurbo])).toEqual({
			ambiguous: true,
		});
		expect(findModelReferenceMatch("glm5", [bailianGlm, bailianKimi, zpaiTurbo])).toEqual({
			ambiguous: false,
		});

		// Pi 1.9.0 rank/label: lower rank breaks substring ties (e.g. preset over draft) and sorts/labels lists.
		const llamaPreset = {
			provider: "llama",
			id: "qwen3.8",
			name: "Qwen 3.8",
			rank: 0,
			label: "preset",
		} as Model<Api>;
		const llamaDraft = {
			provider: "llama",
			id: "qwen3.8-draft",
			name: "Qwen 3.8 Draft",
			rank: 2,
			label: "draft for qwen3.8",
		} as Model<Api>;
		expect(findModelReferenceMatch("qwen3.8", [llamaDraft, llamaPreset])).toEqual({
			match: llamaPreset,
			ambiguous: false,
		});
		expect(findModelReferenceMatch("qwen", [llamaDraft, llamaPreset])).toEqual({
			match: llamaPreset,
			ambiguous: false,
		});
		expect(formatModelList([llamaDraft, llamaPreset], llamaPreset)).toBe(
			"- `llama/qwen3.8` [preset] (current)\n- `llama/qwen3.8-draft` [draft for qwen3.8]",
		);
	});

	it("resolves initial model from saved settings, lowest-rank available model, or fallback default", () => {
		expect(
			resolveInitialModel(
				makeRegistry([openaiModel, anthropicModel], anthropicModel),
				makeSettings("anthropic", "claude-sonnet-4-6"),
			),
		).toBe(anthropicModel);

		expect(resolveInitialModel(makeRegistry([openaiModel]), makeSettings("anthropic", "missing"))).toBe(openaiModel);

		const demoted = { ...openaiModel, id: "gpt-4o-draft", rank: 2 } as Model<Api>;
		const primary = { ...anthropicModel, rank: 0 } as Model<Api>;
		expect(resolveInitialModel(makeRegistry([demoted, primary]), makeSettings())).toBe(primary);

		// Provider.getDefaultModelId() wins among equal lowest-rank models, while saved settings stay first.
		const radiusAlpha = { ...anthropicModel, provider: "radius" as Api, id: "alpha", rank: 0 } as Model<Api>;
		const radiusRecommended = {
			...anthropicModel,
			provider: "radius" as Api,
			id: "recommended",
			rank: 0,
		} as Model<Api>;
		const runtimeWithRec = {
			getProvider: (id: string) => (id === "radius" ? { getDefaultModelId: () => "recommended" } : undefined),
		} as never;
		expect(resolveInitialModel(makeRegistry([radiusAlpha, radiusRecommended]), makeSettings(), runtimeWithRec)).toBe(
			radiusRecommended,
		);
		expect(
			resolveInitialModel(
				makeRegistry([radiusAlpha, radiusRecommended], radiusAlpha),
				makeSettings("radius", "alpha"),
				runtimeWithRec,
			),
		).toBe(radiusAlpha);

		expect(resolveInitialModel(makeRegistry([]), makeSettings())).toEqual(
			expect.objectContaining({ provider: "anthropic", id: "claude-sonnet-4-6" }),
		);
	});
});
