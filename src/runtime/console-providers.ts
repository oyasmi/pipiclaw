import { getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import { CredentialSynchronizationError } from "@earendil-works/pi-coding-agent";
import type { BootstrapPaths } from "../app/home.js";
import { retireModelRuntime, trackModelWork } from "../models/credential-work.js";
import { listProviderLoginOptions } from "../models/provider-login.js";
import { createModelRuntime, GOOGLE_AI_ULTRA_PROVIDER_ID } from "../models/runtime.js";
import { serializeFileMutation } from "../shared/atomic-file.js";
import { isPlainObject } from "../shared/type-guards.js";
import type { ConsoleSettingsPort, GatewayModel, ProviderEntry, SaveResult } from "../webapi/console/settings-types.js";
import { notFound, serverError, WebApiError } from "../webapi/errors.js";
import {
	displayAddress,
	EditDocument,
	type Fields,
	fields,
	invalid,
	record,
	requireRevision,
	revisionOf,
	safeName,
	string,
	strings,
	validateAddress,
} from "./console-edit.js";

const protocols = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"];
const builtin = new Set<string>([...getBuiltinProviders(), GOOGLE_AI_ULTRA_PROVIDER_ID]);
// These providers require multi-step interactive prompts (select / accountId / gatewayId)
// that cannot be satisfied by a single Web Console API key field.
const INTERACTIVE_CLI_ONLY_KEY_PROVIDERS = new Set([
	"amazon-bedrock",
	"google-vertex",
	"cloudflare-ai-gateway",
	"cloudflare-workers-ai",
]);
function models(value: unknown): Fields[] {
	if (!Array.isArray(value)) return [];
	return value.map(record);
}
function describe(value: Fields): ProviderEntry["definition"] {
	if (
		!protocols.includes(string(value.api)) ||
		!Array.isArray(value.models) ||
		value.oauth ||
		value.classifierModelOverrides ||
		value.imageModelOverrides
	)
		return;
	const entries: GatewayModel[] = [];
	for (const m of models(value.models)) {
		if (!string(m.id) || m.api || m.baseUrl || (m.type !== undefined && m.type !== "chat")) return;
		entries.push({
			id: string(m.id),
			name: string(m.name) || undefined,
			reasoning: !!m.reasoning,
			input: strings(m.input),
			contextWindow: typeof m.contextWindow === "number" ? m.contextWindow : undefined,
			maxTokens: typeof m.maxTokens === "number" ? m.maxTokens : undefined,
		});
	}
	return {
		name: string(value.name),
		api: string(value.api),
		baseUrl: displayAddress(value.baseUrl),
		hasKey: !!value.apiKey,
		headers: Object.keys(record(value.headers)),
		authHeader: !!value.authHeader,
		models: entries,
	};
}

function validKey(value: unknown): string {
	if (typeof value !== "string" || !value.trim() || value.trim().startsWith("!") || /[\n\r\0]/.test(value))
		invalid("API Key", "请输入密钥或环境变量引用，命令式凭据请使用文件配置。");
	return value.trim();
}
const MODEL_SLOT_LABELS = {
	default: "默认模型",
	fallback: "备用模型",
	subagent: "子智能体模型",
} as const;
type ModelSlot = keyof typeof MODEL_SLOT_LABELS;
function modelReferences(model: Fields, id: string, remaining?: string[]): ModelSlot[] {
	return (["default", "fallback", "subagent"] as const).filter((k) => {
		const ref = string(model[k]).trim();
		if (!ref.startsWith(`${id}/`)) return false;
		return remaining === undefined || !remaining.includes(ref.slice(id.length + 1));
	});
}
function checkReferences(paths: BootstrapPaths, id: string, remaining: string[]) {
	const model = record(new EditDocument(paths.configPath).root.model);
	const keys = modelReferences(model, id, remaining);
	if (keys.length) invalid("model", `请先在「模型」中更改${keys.map((k) => MODEL_SLOT_LABELS[k]).join("、")}的选择。`);
}

function editModels(doc: EditDocument, path: string[], existing: Fields[], value: unknown) {
	if (!Array.isArray(value) || !value.length) invalid("models", "请添加至少一个模型。");
	const used = new Set<number>();
	const ids = new Set<string>();
	const added: Fields[] = [];
	for (const row of value) {
		const data = fields(
			row,
			["originalId", "id", "name", "input", "reasoning", "contextWindow", "maxTokens"],
			"models",
		);
		const { originalId, ...updates } = data;
		if (typeof updates.name === "string" && !updates.name.trim()) updates.name = null;
		const index = originalId === undefined ? -1 : existing.findIndex((m) => m.id === originalId);
		if (originalId !== undefined && (index < 0 || used.has(index))) invalid("models");
		const entry = { ...existing[index], ...updates };
		const id = string(entry.id);
		if (!id || id.trim() !== id || ids.has(id)) invalid("models.id", "模型 ID 不能为空或重复。");
		ids.add(id);
		for (const [k, v] of Object.entries(updates)) {
			if (k === "name" && v !== null && typeof v !== "string") invalid(k);
			if (k === "reasoning" && typeof v !== "boolean") invalid(k);
			if (
				k === "input" &&
				(!Array.isArray(v) || !v.includes("text") || v.some((t) => t !== "text" && t !== "image"))
			)
				invalid(k);
			if ((k === "contextWindow" || k === "maxTokens") && v !== null && (!Number.isSafeInteger(v) || Number(v) <= 0))
				invalid(k, "请输入正整数。");
			if (index !== -1) doc.set([...path, index, k], v ?? undefined);
		}
		if (index !== -1) used.add(index);
		else added.push(Object.fromEntries(Object.entries(updates).filter(([, v]) => v !== null)));
	}
	for (let i = existing.length - 1; i >= 0; i--) if (!used.has(i)) doc.set([...path, i], undefined);
	for (const entry of added) doc.set([...path, -1], entry);
	return [...ids];
}

export function providerActions(
	paths: BootstrapPaths,
): Pick<ConsoleSettingsPort, "providers" | "writeProvider" | "credentials"> {
	const { modelsConfigPath, authConfigPath } = paths;
	let pending = Promise.resolve();
	async function changeCredential(id: string, input: unknown, remove: boolean): Promise<SaveResult> {
		const body = fields(input, ["revision", "apiKey"]);
		if (!safeName(id)) invalid("provider");
		const runtime = await createModelRuntime(paths);
		try {
			const key = remove ? undefined : validKey(body.apiKey);
			if (!remove && INTERACTIVE_CLI_ONLY_KEY_PROVIDERS.has(id))
				invalid("provider", `此供应商需要多步交互认证，请在终端执行 pipiclaw auth login ${id}。`);
			if (!remove && !listProviderLoginOptions(runtime, "api_key").some((p) => p.id === id))
				invalid("provider", "此供应商不支持 API Key。");
			requireRevision(authConfigPath, body.revision);
			if (remove && !(await runtime.listCredentials()).some((c) => c.providerId === id)) {
				throw notFound("credential");
			}
			try {
				if (key) {
					let promptCount = 0;
					await trackModelWork(runtime, () =>
						runtime.login(id, "api_key", {
							prompt: async (request) => {
								if (request.type !== "secret" || ++promptCount > 1) {
									invalid("provider", `此供应商需要多步交互认证，请在终端执行 pipiclaw auth login ${id}。`);
								}
								return key;
							},
							notify: () => {},
						}),
					);
				} else await trackModelWork(runtime, () => runtime.logout(id));
				await runtime.settleCredentialWrites();
			} catch (e) {
				if (e instanceof WebApiError) throw e;
				if (e instanceof CredentialSynchronizationError) return { saved: true, retry: "models" };
				throw serverError("凭据操作失败，请检查文件权限或使用 pipiclaw auth login 完成交互认证。");
			}
			return { saved: true };
		} finally {
			await retireModelRuntime(runtime);
		}
	}
	return {
		async providers() {
			let doc: EditDocument | undefined;
			let invalidModelsFile = false;
			try {
				doc = new EditDocument(modelsConfigPath, undefined, true);
			} catch {
				invalidModelsFile = true;
			}
			const revision = doc?.revision ?? revisionOf(modelsConfigPath);
			const authRevision = revisionOf(authConfigPath);
			const runtime = await createModelRuntime(paths);
			try {
				const options = listProviderLoginOptions(runtime);
				const available = runtime.getAvailableSnapshot();
				const entries = doc ? record(doc.root.providers) : {};
				const ids = new Set([
					...options.map((p) => p.id),
					...Object.keys(entries),
					...(await runtime.listCredentials()).map((c) => c.providerId),
				]);
				let modelConfig: Fields = {};
				try {
					modelConfig = record(new EditDocument(paths.configPath).root.model);
				} catch {
					modelConfig = {};
				}
				const providers: ProviderEntry[] = [];
				for (const id of ids) {
					const definition = record(entries[id]);
					const methods = options.filter((o) => o.id === id);
					const status = runtime.getProviderAuthStatus(id);
					const custom = !builtin.has(id) && Object.hasOwn(entries, id);
					const referencedBy = modelReferences(modelConfig, id);
					providers.push({
						id,
						name: string(definition.name) || methods[0]?.name || id,
						custom,
						definition: custom ? describe(definition) : undefined,
						configured: status.configured,
						source: status.source,
						oauth: runtime.isUsingOAuth(id),
						supportsKey:
							!INTERACTIVE_CLI_ONLY_KEY_PROVIDERS.has(id) && methods.some((o) => o.authType === "api_key"),
						supportsOAuth: methods.some((o) => o.authType === "oauth"),
						count: available.filter((m) => m.provider === id).length,
						...(referencedBy.length ? { referencedBy } : {}),
					});
				}
				return { revision, authRevision, providers, invalid: invalidModelsFile || !!runtime.getError() };
			} finally {
				await retireModelRuntime(runtime);
			}
		},
		credentials(id, input, remove) {
			const action = pending.then(() => changeCredential(id, input, remove));
			pending = action.then(
				() => {},
				() => {},
			);
			return action;
		},
		writeProvider(id, input, remove) {
			return serializeFileMutation(modelsConfigPath, async () => {
				if (!safeName(id) || !/^[a-zA-Z0-9][\w.-]*$/.test(id) || builtin.has(id))
					invalid("provider", "请使用独立的供应商 ID，限字母、数字、点、横线与下划线。");
				const body = fields(input, ["revision", "changes", "create"]);
				if (body.create !== undefined && typeof body.create !== "boolean") invalid("create");
				const doc = new EditDocument(modelsConfigPath, body.revision, true);
				const entries = record(doc.root.providers);
				const exists = Object.hasOwn(entries, id);
				const old = record(entries[id]);
				const path = ["providers", id];
				if (remove) {
					if (!exists) throw notFound("provider");
					checkReferences(paths, id, []);
					doc.set(path, undefined);
				} else {
					if (exists && body.create) invalid("provider", "该 ID 已存在。");
					if (exists && !describe(old)) invalid("provider", "请在 models.json 中调整此自定义结构。");
					const patch = fields(body.changes, [
						"name",
						"baseUrl",
						"api",
						"apiKey",
						"authHeader",
						"headers",
						"models",
					]);
					for (const [k, v] of Object.entries(patch)) {
						if (k === "headers") doc.map([...path, k], v, true);
						else if (k === "models") {
							const remaining = editModels(doc, [...path, k], models(old.models), v);
							if (exists) checkReferences(paths, id, remaining);
						} else {
							if (
								k === "authHeader"
									? typeof v !== "boolean"
									: typeof v !== "string" && !(k === "apiKey" && v === null)
							)
								invalid(k);
							const value =
								k === "name"
									? string(v).trim() || undefined
									: k === "apiKey" && v !== null
										? validKey(v)
										: (v ?? undefined);
							doc.set([...path, k], value);
						}
					}
					const next = record(record(doc.root.providers)[id]);
					validateAddress(next.baseUrl, "baseUrl");
					if (!protocols.includes(string(next.api))) invalid("api");
					if (!models(next.models).length) invalid("models", "请添加至少一个模型。");
					const auth = new EditDocument(authConfigPath, undefined, true);
					if (!next.apiKey && !isPlainObject(auth.root[id])) invalid("API Key", "请填写 API Key 或环境变量引用。");
					if (patch.apiKey && auth.root[id]) invalid("API Key", "请先管理 auth.json 中的同名凭据。");
				}
				doc.commit();
				return { saved: true };
			});
		},
	};
}
