/**
 * Transport-neutral provider login/logout/status orchestration. Imports no
 * terminal code — the human-machine interface is the injected `LoginUi`, so a
 * future TUI `/login` can supply a different implementation without touching
 * this file (see dev-docs/specs/archive/039-provider-login-cli/design.md §10).
 */
import {
	type Api,
	type AuthEvent,
	type AuthPrompt,
	type AuthType,
	type Model,
	ModelsError,
} from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { trackModelWork } from "./credential-work.js";
import { getLoginInstallationId } from "./login-identity.js";
import {
	GOOGLE_AI_ULTRA_CLIENT_REQUIRED_MESSAGE,
	GOOGLE_AI_ULTRA_PROVIDER_ID,
	resolveGoogleAiUltraClient,
} from "./runtime.js";

export class LoginCancelledError extends Error {
	constructor(message = "登录已取消") {
		super(message);
		this.name = "LoginCancelledError";
	}
}

/** Human-machine interface for a login flow. Readline is the only implementation today. */
export interface LoginUi {
	/** Resolves to the entered/selected value; `select` resolves to the option id. Rejects with `LoginCancelledError` on cancel. */
	ask(prompt: AuthPrompt): Promise<string>;
	notify(event: AuthEvent): void;
	/** Aborts the whole login flow (SIGINT). */
	signal: AbortSignal;
}

export interface ProviderLoginOption {
	id: string;
	name: string;
	authType: AuthType;
	/** OAuth subscription login label, e.g. "OpenAI (ChatGPT Plus/Pro)". */
	loginLabel?: string;
	configured: boolean;
	configuredAs?: AuthType;
	source?: string;
}

export interface ProviderLoginResult {
	providerId: string;
	credentialType: AuthType;
	/** Provider-supplied OAuth sign-in confirmation label, e.g. "Google AI Ultra plan connected". */
	signedInLabel?: string;
	/** Models newly available after login (before/after `getAvailableSnapshot()` diff). */
	newModels: Model<Api>[];
}

function modelKey(model: Model<Api>): string {
	return `${model.provider}/${model.id}`;
}

/** List every provider x auth-type combination the provider supports (not just ones with an interactive `login`). */
export function listProviderLoginOptions(runtime: ModelRuntime, authType?: AuthType): ProviderLoginOption[] {
	const googleAiUltraEnabled = Boolean(resolveGoogleAiUltraClient());
	const options: ProviderLoginOption[] = [];
	for (const provider of runtime.getProviders()) {
		if (provider.id === GOOGLE_AI_ULTRA_PROVIDER_ID && !googleAiUltraEnabled) continue;
		const status = runtime.getProviderAuthStatus(provider.id);
		const configuredAs: AuthType | undefined = status.configured
			? runtime.isUsingOAuth(provider.id)
				? "oauth"
				: "api_key"
			: undefined;

		if (provider.auth.oauth && (!authType || authType === "oauth")) {
			options.push({
				id: provider.id,
				name: provider.name,
				authType: "oauth",
				loginLabel: provider.auth.oauth.loginLabel ?? provider.auth.oauth.name,
				configured: status.configured,
				configuredAs,
				source: status.source,
			});
		}
		if (provider.auth.apiKey && (!authType || authType === "api_key")) {
			options.push({
				id: provider.id,
				name: provider.name,
				authType: "api_key",
				configured: status.configured,
				configuredAs,
				source: status.source,
			});
		}
	}

	return options.sort((a, b) => a.name.localeCompare(b.name) || a.authType.localeCompare(b.authType));
}

/** Turn an SDK-level failure into a message with an actionable next step. Cancellation passes through untouched. */
function humanizeLoginError(providerId: string, error: unknown): Error {
	if (error instanceof LoginCancelledError) return error;

	if (error instanceof ModelsError) {
		const hint =
			error.code === "oauth"
				? "OAuth 流程失败，请重新执行 `pipiclaw auth login` 并在有效期内完成授权（device code 有效期 15 分钟）。"
				: error.code === "auth"
					? "认证失败，请确认输入的凭据正确后重试。"
					: error.code === "provider"
						? `provider "${providerId}" 配置有误，请检查 models.json。`
						: "请重试；如反复失败可改用 --api-key 或 --oauth 明确认证方式。";
		return new Error(`${error.message}\n${hint}`, { cause: error });
	}

	if (error instanceof Error) {
		return new Error(`登录失败：${error.message}\n请检查网络连接后重试；如配置了 PIPICLAW_PROXY，确认代理可达。`, {
			cause: error,
		});
	}

	return new Error(`登录失败：${String(error)}`);
}

export async function loginProvider(
	runtime: ModelRuntime,
	providerId: string,
	authType: AuthType,
	ui: LoginUi,
	context: { appHomeDir: string },
): Promise<ProviderLoginResult> {
	ui.signal.throwIfAborted();
	if (providerId === GOOGLE_AI_ULTRA_PROVIDER_ID && authType === "oauth" && !resolveGoogleAiUltraClient()) {
		throw new Error(GOOGLE_AI_ULTRA_CLIENT_REQUIRED_MESSAGE);
	}
	const installationId =
		providerId === "openai" && authType === "oauth"
			? await getLoginInstallationId(context.appHomeDir, ui.signal)
			: undefined;
	ui.signal.throwIfAborted();
	const before = runtime.getAvailableSnapshot();

	let credential: Awaited<ReturnType<ModelRuntime["login"]>>;
	try {
		credential = await trackModelWork(runtime, () =>
			runtime.login(
				providerId,
				authType,
				{
					signal: ui.signal,
					prompt: (prompt) => ui.ask(prompt),
					notify: (event) => ui.notify(event),
				},
				installationId ? { getDeviceId: () => installationId, agentName: "pipiclaw" } : undefined,
			),
		);
	} catch (error) {
		throw humanizeLoginError(providerId, error);
	}

	const after = runtime.getAvailableSnapshot();
	const beforeKeys = new Set(before.map(modelKey));
	const newModels = after.filter((model) => !beforeKeys.has(modelKey(model)));
	const signedInLabel =
		credential.type === "oauth" ? runtime.getProvider?.(providerId)?.auth.oauth?.signedInLabel : undefined;

	return {
		providerId,
		credentialType: credential.type,
		...(signedInLabel ? { signedInLabel } : {}),
		newModels,
	};
}

export async function logoutProvider(runtime: ModelRuntime, providerId: string): Promise<void> {
	await trackModelWork(runtime, () => runtime.logout(providerId));
}

/** Render the `pipiclaw auth status` report: one row per provider, plus the auth.json path and any models.json error. */
export async function renderAuthStatus(runtime: ModelRuntime, authPath: string): Promise<string> {
	const googleAiUltraEnabled = Boolean(resolveGoogleAiUltraClient());
	const providers = runtime
		.getProviders()
		.filter((provider) => {
			if (provider.id !== GOOGLE_AI_ULTRA_PROVIDER_ID || googleAiUltraEnabled) return true;
			const status = runtime.getProviderAuthStatus(provider.id);
			return status.configured || status.source === "stored";
		})
		.sort((a, b) => a.name.localeCompare(b.name));

	const rows = providers.map((provider) => {
		const status = runtime.getProviderAuthStatus(provider.id);
		const type = status.configured ? (runtime.isUsingOAuth(provider.id) ? "oauth" : "api_key") : "-";
		const unresolvedStored = !status.configured && status.source === "stored";
		return {
			name: provider.name,
			configured: status.configured ? "yes" : "no",
			type,
			source: unresolvedStored ? "stored (key did not resolve)" : (status.source ?? status.label ?? "-"),
		};
	});

	const nameWidth = Math.max(8, ...rows.map((row) => row.name.length));
	const configuredWidth = Math.max(10, ...rows.map((row) => row.configured.length));
	const typeWidth = Math.max(4, ...rows.map((row) => row.type.length));

	const lines: string[] = [
		`${"Provider".padEnd(nameWidth)}  ${"Configured".padEnd(configuredWidth)}  ${"Type".padEnd(typeWidth)}  Source`,
	];
	for (const row of rows) {
		lines.push(
			`${row.name.padEnd(nameWidth)}  ${row.configured.padEnd(configuredWidth)}  ${row.type.padEnd(typeWidth)}  ${row.source}`,
		);
	}

	lines.push("");
	lines.push(`凭据文件：${authPath}`);

	const modelsError = runtime.getError();
	if (modelsError) {
		lines.push(`⚠️ models.json 配置错误：${modelsError}`);
	}

	lines.push("提示：已运行的会话可发送 `/reload` 或重启服务以加载新凭据。");

	return lines.join("\n");
}
