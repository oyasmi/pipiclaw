/**
 * The model runtime: the default model, construction of the async model/auth runtime and its
 * registry shell, and the initial model choice from settings.
 */
import { isAbsolute } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { getBuiltinModel as getModel } from "@earendil-works/pi-ai/providers/all";
import { type GoogleAiUltraClient, googleAiUltraProvider } from "@earendil-works/pi-ai/providers/google-ai-ultra";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { PipiclawSettingsManager } from "../config/settings.js";
import { registerModelRuntime, trackModelWork } from "./credential-work.js";

/** Provider id for Google AI Ultra plan OAuth (pi-coding-agent bundles pi's own Google client by default). */
export const GOOGLE_AI_ULTRA_PROVIDER_ID = "google-ai-ultra";

export const GOOGLE_AI_ULTRA_CLIENT_REQUIRED_MESSAGE =
	"Google AI Ultra 订阅登录需要您自己的 Google OAuth 客户端。" +
	"请先设置环境变量 `PIPICLAW_GOOGLE_AI_ULTRA_CLIENT_ID` 与 `PIPICLAW_GOOGLE_AI_ULTRA_CLIENT_SECRET` 后重试。";

/**
 * Resolve an operator-supplied Google Desktop App OAuth client for `google-ai-ultra`.
 * Google approves each application's OAuth client separately, so Pipiclaw never exposes
 * pi's bundled client for interactive login unless the deployer supplies their own.
 */
export function resolveGoogleAiUltraClient(env: NodeJS.ProcessEnv = process.env): GoogleAiUltraClient | undefined {
	const clientId = env.PIPICLAW_GOOGLE_AI_ULTRA_CLIENT_ID?.trim();
	const clientSecret = env.PIPICLAW_GOOGLE_AI_ULTRA_CLIENT_SECRET?.trim();
	if (!clientId || !clientSecret) return undefined;
	return { clientId, clientSecret };
}

// Default model - will be overridden by ModelRegistry if custom models are configured
export const defaultModel = getModel("anthropic", "claude-sonnet-4-6");

/**
 * Construct the canonical async model/auth runtime (replaces the old
 * `AuthStorage.create` + `ModelRegistry` pairing). pi 0.80.8+ folded auth and
 * model resolution into a single async `ModelRuntime`.
 *
 * `authConfigPath` must always be given explicitly and be absolute: pipiclaw
 * never wants `AuthStorage`'s undefined-path fallback to `~/.pi/agent/auth.json`
 *. Do not call the SDK's `getAuthPath()` / `getAgentDir()` /
 * no-arg `readStoredCredential()`, and do not set `PI_CODING_AGENT_DIR` —
 * all three can silently move credential I/O away from `APP_HOME_DIR`.
 */
export async function createModelRuntime(options: {
	authConfigPath: string;
	modelsConfigPath: string;
}): Promise<ModelRuntime> {
	if (!options.authConfigPath || !isAbsolute(options.authConfigPath)) {
		throw new Error(
			`createModelRuntime: authConfigPath must be a non-empty absolute path, got ${JSON.stringify(options.authConfigPath)}`,
		);
	}
	const runtime = await ModelRuntime.create({
		authPath: options.authConfigPath,
		modelsPath: options.modelsConfigPath,
	});
	const googleAiUltraClient = resolveGoogleAiUltraClient();
	if (googleAiUltraClient) {
		runtime.registerNativeProvider(googleAiUltraProvider(googleAiUltraClient));
		await runtime.refresh({ allowNetwork: false });
	}
	registerModelRuntime(runtime, options.authConfigPath);
	return runtime;
}

/** Includes refreshes whose caller timed out before the SDK's auth work finished. */
export async function refreshModelRegistry(runtime: ModelRuntime): Promise<void> {
	await trackModelWork(runtime, () => runtime.refresh());
}

/**
 * Wrap a ModelRuntime in the synchronous extension-facing ModelRegistry shell so
 * synchronous catalog readers (`getAvailable`/`find`) share the canonical runtime.
 */
export function wrapModelRegistry(modelRuntime: ModelRuntime): ModelRegistry {
	return new ModelRegistry(modelRuntime);
}

export function getProviderRecommendedModelId(
	runtime: Pick<ModelRuntime, "getProvider"> | undefined,
	providerId: string,
): string | undefined {
	try {
		return runtime?.getProvider(providerId)?.getDefaultModelId?.() || undefined;
	} catch {
		return undefined;
	}
}

export function resolveInitialModel(
	modelRegistry: ModelRegistry,
	settingsManager?: PipiclawSettingsManager,
	modelRuntime?: Pick<ModelRuntime, "getProvider">,
): Model<Api> {
	const saved = settingsManager?.getDefaultModelParts();
	const availableModels = modelRegistry.getAvailable();
	if (saved) {
		const savedModel = modelRegistry.find(saved.provider, saved.modelId);
		if (
			savedModel &&
			availableModels.some((model) => model.provider === savedModel.provider && model.id === savedModel.id)
		) {
			return savedModel;
		}
	}

	if (availableModels.length > 0) {
		let bestRank = availableModels[0].rank ?? 0;
		for (let i = 1; i < availableModels.length; i++) {
			const candidateRank = availableModels[i].rank ?? 0;
			if (candidateRank < bestRank) {
				bestRank = candidateRank;
			}
		}
		const lowestRanked = availableModels.filter((model) => (model.rank ?? 0) === bestRank);
		if (modelRuntime) {
			const recommended = lowestRanked.find(
				(model) => model.id === getProviderRecommendedModelId(modelRuntime, model.provider),
			);
			if (recommended) return recommended;
		}
		return lowestRanked[0];
	}

	return defaultModel;
}
