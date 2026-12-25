/**
 * Config normalization, `$ENV_VAR` expansion, fingerprinting, and safe display target formatting
 * for `tools.mcp.servers`. Never includes raw header/env secret values in logs or statuses.
 */
import { createHash } from "node:crypto";
import type { McpServerEntry, PipiclawMcpToolsConfig } from "../config/tools.js";
import { expandEnvTemplate } from "../shared/env-expand.js";

export interface ResolvedMcpServer {
	name: string;
	entry: McpServerEntry;
	enabled: boolean;
	transport: "stdio" | "http";
	description?: string;
	/** Resolved `env` (stdio) or `headers` (http) after `$ENV_VAR` expansion. */
	resolvedEnv?: Record<string, string>;
	resolvedHeaders?: Record<string, string>;
	/** Non-empty when one or more referenced env vars are missing; such servers stay disabled safely. */
	missingEnvVars: string[];
	/** Non-empty when URL/cwd validation fails before connect. */
	configError?: string;
	/** Deterministic hash of the resolved server config for incremental `/reload`. */
	fingerprint: string;
	/** Redacted display string (command or URL without userinfo/query). */
	target: string;
}

function redactUrlTarget(rawUrl: string): string {
	try {
		const parsed = new URL(rawUrl);
		parsed.username = "";
		parsed.password = "";
		parsed.search = "";
		return parsed.toString();
	} catch {
		return rawUrl;
	}
}

function expandRecord(
	input: Record<string, string> | undefined,
	env: NodeJS.ProcessEnv,
): { resolved?: Record<string, string>; missing: string[] } {
	if (!input) return { missing: [] };
	const resolved: Record<string, string> = {};
	const missing = new Set<string>();
	for (const [key, value] of Object.entries(input)) {
		const expanded = expandEnvTemplate(value, env);
		if (!expanded.ok) {
			for (const name of expanded.missingEnvVars) missing.add(name);
		} else {
			resolved[key] = expanded.value;
		}
	}
	return { resolved, missing: [...missing].sort() };
}

function validateHttpUrl(rawUrl: string): string | undefined {
	try {
		const parsed = new URL(rawUrl);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			return `unsupported protocol ${parsed.protocol || "unknown"} (use http or https)`;
		}
		if (parsed.username || parsed.password) {
			return "embedded credentials in URL are forbidden (use headers with $ENV_VAR)";
		}
		if (!parsed.hostname) return "missing hostname";
		return undefined;
	} catch {
		return "invalid URL";
	}
}

function computeFingerprint(input: unknown): string {
	return createHash("sha256").update(JSON.stringify(input), "utf8").digest("hex");
}

export function resolveMcpServers(
	config: PipiclawMcpToolsConfig,
	env: NodeJS.ProcessEnv = process.env,
): ResolvedMcpServer[] {
	const results: ResolvedMcpServer[] = [];
	for (const name of Object.keys(config.servers).sort()) {
		const entry = config.servers[name]!;
		const effectiveEnabled = config.enabled && entry.enabled;
		if (entry.transport === "stdio") {
			const args = entry.args ?? [];
			const expanded = expandRecord(entry.env, env);
			const target = args.length > 0 ? `${entry.command} ${args.join(" ")}` : entry.command;
			results.push({
				name,
				entry,
				enabled: effectiveEnabled,
				transport: "stdio",
				description: entry.description,
				resolvedEnv: expanded.resolved,
				missingEnvVars: expanded.missing,
				fingerprint: computeFingerprint({
					enabled: effectiveEnabled,
					transport: "stdio",
					command: entry.command,
					args,
					cwd: entry.cwd ?? null,
					env: expanded.resolved ?? null,
					missing: expanded.missing,
				}),
				target,
			});
		} else {
			const expanded = expandRecord(entry.headers, env);
			const urlError = validateHttpUrl(entry.url);
			results.push({
				name,
				entry,
				enabled: effectiveEnabled,
				transport: "http",
				description: entry.description,
				resolvedHeaders: expanded.resolved,
				missingEnvVars: expanded.missing,
				...(urlError ? { configError: urlError } : {}),
				fingerprint: computeFingerprint({
					enabled: effectiveEnabled,
					transport: "http",
					url: entry.url,
					headers: expanded.resolved ?? null,
					missing: expanded.missing,
					urlError: urlError ?? null,
				}),
				target: redactUrlTarget(entry.url),
			});
		}
	}
	return results;
}
