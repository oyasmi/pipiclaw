import { existsSync } from "node:fs";
import { homedir } from "os";
import { join, resolve } from "path";
import { fileURLToPath } from "url";

export const APP_NAME = "pipiclaw";
/**
 * Agent-facing playbooks bundled inside the installed package (src/playbooks
 * in a checkout, dist/playbooks when built). Read-only runtime self-docs: the
 * system prompt carries a small index and the agent reads them on demand.
 */
const bundledPlaybooksDir = fileURLToPath(new URL("./playbooks", import.meta.url));
const checkoutPlaybooksDir = fileURLToPath(new URL("../src/playbooks", import.meta.url));
/** Prefer live source docs in a checkout; installed packages fall back to dist/playbooks. */
export const PLAYBOOKS_DIR = existsSync(checkoutPlaybooksDir) ? checkoutPlaybooksDir : bundledPlaybooksDir;
/** Bundled example sub-agent role templates shipped with the package (`examples/sub-agents/`). */
export const SUBAGENT_EXAMPLES_DIR = fileURLToPath(new URL("../examples/sub-agents", import.meta.url));
/** Bundled JSON Schema for `config.jsonc`, generated from the TypeBox schema SSOT. */
export const BUNDLED_CONFIG_SCHEMA_PATH = fileURLToPath(new URL("../schemas/config.schema.json", import.meta.url));
/** Bundled Web Console static assets (`dist/web-ui/`, separate from compiled `dist/web/` backend modules). */
export const BUNDLED_WEB_DIR = fileURLToPath(new URL("../dist/web-ui", import.meta.url));

/**
 * Where user- and deployer-facing text points for documentation. An npm install has no local
 * `docs/`, so a bare `docs/x.md` reference leads nowhere; this is the one base URL.
 */
const DOCS_BASE_URL = "https://github.com/oyasmi/pipiclaw/blob/master/docs";

/** `docsUrl("configuration.md")` → the published copy of `docs/configuration.md`. */
export function docsUrl(relativePath: string): string {
	return `${DOCS_BASE_URL}/${relativePath}`;
}

export const CONFIG_FILENAME = "config.jsonc";
/** Pre-unified filenames detected by startup integrity checks and path-guard deny rules. */
export const LEGACY_CONFIG_FILENAMES = ["channel.json", "settings.json", "tools.json", "security.json"] as const;

/** The built-in default app home, independent of any `PIPICLAW_HOME` override. */
export const DEFAULT_APP_HOME_DIR = join(homedir(), `.${APP_NAME}`);
const rawAppHome = process.env.PIPICLAW_HOME?.trim();
export const APP_HOME_DIR = rawAppHome ? resolve(rawAppHome) : DEFAULT_APP_HOME_DIR;
export const WORKSPACE_DIR = join(APP_HOME_DIR, "workspace");
export const STATE_DIR = join(APP_HOME_DIR, "state");

/** Path to the unified user config file (`<appHomeDir>/config.jsonc`). */
export const configPath = (appHomeDir: string): string => join(appHomeDir, CONFIG_FILENAME);
/** Local offline copy of `config.schema.json` synced into `<appHomeDir>/state/config.schema.json`. */
export const syncedConfigSchemaPath = (appHomeDir: string): string => join(appHomeDir, "state", "config.schema.json");
/** Machine-managed Web API bearer key hashes (`<appHomeDir>/state/webapi/keys.json`). */
export const webapiKeysPath = (appHomeDir: string): string => join(appHomeDir, "state", "webapi", "keys.json");
/** HMAC signing secret for Web Console browser session cookies (`<appHomeDir>/state/webapi/web-session.secret`). */
export const webSessionSecretPath = (appHomeDir: string): string =>
	join(appHomeDir, "state", "webapi", "web-session.secret");
/** Where the daemon's Web API listens on this machine: the terminal connects here. */
export const webapiSocketPath = (appHomeDir: string): string => join(appHomeDir, "state", "webapi", "api.sock");
/** Single-runtime advisory lock for an app home. */
export const daemonLockPath = (appHomeDir: string): string => join(appHomeDir, "state", "daemon.lock");
/** Background daemon stdout/stderr log written by `pipiclaw start`. */
export const daemonLogPath = (appHomeDir: string): string => join(appHomeDir, "state", "logs", "daemon.log");
/** Structured JSONL runtime log for an app home. */
export const runtimeLogPath = (appHomeDir: string): string => join(appHomeDir, "state", "logs", "runtime.jsonl");
/** Structured JSONL security audit log for an app home. */
export const securityLogPath = (appHomeDir: string): string => join(appHomeDir, "state", "logs", "security.jsonl");

export const EVENT_STATE_DIR = join(STATE_DIR, "events");
export const EVENT_HISTORY_PATH = join(EVENT_STATE_DIR, "history.jsonl");
export const LOG_STATE_DIR = join(STATE_DIR, "logs");
export const RUNTIME_LOG_PATH = runtimeLogPath(APP_HOME_DIR);
export const USAGE_STATE_DIR = join(STATE_DIR, "usage");
export const SUB_AGENTS_DIR_NAME = "sub-agents";

export const CONFIG_PATH = configPath(APP_HOME_DIR);
export const AUTH_CONFIG_PATH = join(APP_HOME_DIR, "auth.json");
export const MODELS_CONFIG_PATH = join(APP_HOME_DIR, "models.json");
