/** JSON responses shared by the daemon and the browser. Secrets are represented by presence only. */
export interface SearchChoice {
	provider?: string;
	hasKey: boolean;
	baseUrl: string;
	mode: string;
}
export interface McpDefinition {
	name: string;
	enabled: boolean;
	description: string;
	transport: string;
	url: string;
	command: string;
	args: string[];
	cwd: string;
	headers: string[];
	env: string[];
}
export interface SettingsInstanceSnapshot {
	startedAt: string;
	pid: number;
	nodeVersion: string;
	platform: string;
	arch: string;
	appHomeDir: string;
	webapi: { tcp: string | null; socket: boolean };
	securityEnabled: boolean;
	deskCount: number;
	activeRunnerCount: number;
	mcp: {
		enabled: boolean;
		total: number;
		enabledCount: number;
		connected: number;
		failed: number;
		missingEnv: number;
	};
}
export interface SettingsSnapshot {
	revision: string;
	model: { default: string | null; thinking: string; fallback: string | null; subagent: string | null };
	tools: {
		web: {
			enabled: boolean;
			proxy: string | null;
			search: SearchChoice & { fallback?: SearchChoice | null; fallbackChainCount?: number };
			fetch: { enableJinaFallback: boolean };
		};
		mcp: { enabled: boolean; servers: McpDefinition[] };
		tasks: { enabled: boolean };
	};
	channels: {
		dingtalk: {
			enabled: boolean;
			clientId: string;
			hasSecret: boolean;
			robotCode: string;
			cardTemplateId: string;
			cardTemplateKey: string;
			allowFrom: string[];
			allowFromGroup: string[];
			busyMessageDefault: string;
		};
		web?: {
			autoTitle: boolean;
		};
	};
	delegation: { notices: string };
	memoryMaintenance: { enabled: boolean };
	logging: { level: string; file: { enabled: boolean } };
	active: {
		webEnabled: boolean;
		dingtalkEnabled: boolean;
		dingtalkPendingRestart?: boolean;
		version: string;
		search: string;
		fallback: string | null;
		fallbacks?: string[];
		logging: { level: string; fileEnabled: boolean; levelOverride: boolean; fileOverride: boolean };
		instance: SettingsInstanceSnapshot;
	};
}
export interface GatewayModel {
	id: string;
	name?: string;
	reasoning?: boolean;
	input?: string[];
	contextWindow?: number;
	maxTokens?: number;
}
export interface ProviderEntry {
	id: string;
	name: string;
	source?: string;
	configured: boolean;
	oauth: boolean;
	supportsKey: boolean;
	supportsOAuth: boolean;
	count: number;
	custom: boolean;
	referencedBy?: ("default" | "fallback" | "subagent")[];
	definition?: {
		name: string;
		api: string;
		baseUrl: string;
		hasKey: boolean;
		authHeader: boolean;
		headers: string[];
		models: GatewayModel[];
	};
}
export interface ProviderSnapshot {
	revision: string;
	authRevision: string;
	providers: ProviderEntry[];
	invalid: boolean;
}
export interface SaveResult {
	saved: true;
	retry?: "mcp" | "models";
}
export type ConsoleDoctorSeverity = "ok" | "warn" | "error" | "info";
export interface ConsoleDoctorCheckItem {
	severity: ConsoleDoctorSeverity;
	message: string;
	hint?: string;
}
export interface ConsoleDoctorSectionReport {
	id: string;
	title: string;
	items: ConsoleDoctorCheckItem[];
}
export interface ConsoleDoctorReport {
	version: string;
	appHomeDir: string;
	ok: boolean;
	summary: Record<ConsoleDoctorSeverity, number>;
	sections: ConsoleDoctorSectionReport[];
}
export interface ConsoleReloadAllResult {
	reloaded: number;
	deferred: number;
	warnings: string[];
}
export interface ConsoleSettingsPort {
	read(): SettingsSnapshot;
	update(body: unknown): Promise<SaveResult>;
	providers(): Promise<ProviderSnapshot>;
	writeProvider(id: string, body: unknown, remove: boolean): Promise<SaveResult>;
	credentials(id: string, body: unknown, remove: boolean): Promise<SaveResult>;
	writeMcp(name: string, body: unknown, remove: boolean): Promise<SaveResult>;
	check(name: string): Promise<{ count: number; cached: boolean }>;
	verify(body: unknown): Promise<{ verified: boolean }>;
	doctor?(): Promise<ConsoleDoctorReport>;
	reloadAll?(): Promise<ConsoleReloadAllResult>;
}
