/**
 * Safe read-only workspace/desk raw file and Markdown serving (`GET /v1/console/desks/:desk/raw/:scope/*`).
 *
 * Preserves `.md` path suffixes and browser-native relative link resolution while enforcing four
 * security layers:
 * 1. Principal `allowedDesks` authorization;
 * 2. Strict URL segment decoding + `realpath` root containment (no `..` or symlink escape);
 * 3. Internal desk runtime/conversation path, dotenv secret, and `guardPath` read-policy checks;
 * 4. Anti-XSS response headers (`nosniff`, `CSP: default-src 'none'; sandbox`, active HTML/SVG downgrade).
 */
import { realpath, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { guardPath } from "../../security/path-guard.js";
import type { SecurityConfig, SecurityLogEvent } from "../../security/types.js";
import { isBlockedDotenvFile } from "./file-policy.js";
import type { ConsoleDeskPaths } from "./port.js";

export const MAX_RAW_FILE_BYTES = 10 * 1024 * 1024;

const TEXT_PLAIN_EXTENSIONS = new Set([
	".txt",
	".log",
	".json",
	".jsonc",
	".jsonl",
	".yaml",
	".yml",
	".toml",
	".ini",
	".csv",
	".tsv",
	".ts",
	".tsx",
	".mts",
	".cts",
	".js",
	".jsx",
	".mjs",
	".cjs",
	".py",
	".go",
	".rs",
	".java",
	".kt",
	".c",
	".cc",
	".cpp",
	".h",
	".hpp",
	".rb",
	".php",
	".sh",
	".bash",
	".zsh",
	".fish",
	".sql",
	".css",
	".scss",
	".less",
	".xml",
	".dockerfile",
	".gitignore",
]);

const IMAGE_MIME: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
	".bmp": "image/bmp",
	".ico": "image/x-icon",
};

const ACTIVE_EXTENSIONS = new Set([".html", ".htm", ".xhtml", ".svg", ".svgz"]);

export type ResolveRawFileResult =
	| {
			kind: "ok";
			resolvedPath: string;
			bytes: number;
			fileName: string;
			headers: Record<string, string>;
	  }
	| { kind: "bad_request"; message: string }
	| { kind: "forbidden"; message: string; category: string }
	| { kind: "not_found"; message: string }
	| { kind: "too_large"; message: string };

function decodeRelativeSegments(rawWildcard: string): string[] | undefined {
	if (!rawWildcard || rawWildcard.includes("\0")) return undefined;
	const parts = rawWildcard.split("/").filter((seg) => seg.length > 0);
	if (parts.length === 0) return undefined;
	const decoded: string[] = [];
	for (const part of parts) {
		let segment: string;
		try {
			segment = decodeURIComponent(part);
		} catch {
			return undefined;
		}
		if (
			!segment ||
			segment === "." ||
			segment === ".." ||
			segment.includes("/") ||
			segment.includes("\\") ||
			segment.includes("\0")
		) {
			return undefined;
		}
		decoded.push(segment);
	}
	return decoded;
}

const BLOCKED_DESK_INTERNAL_PREFIXES = [
	"desk.json",
	"conversations",
	"tasks/.sessions",
	"tasks/.delivery",
	"tasks/.closing",
	".memory-work",
	".locks",
	"inbox",
] as const;

function isBlockedDeskInternalPath(targetReal: string, deskDirReal: string, workspaceDirReal?: string): boolean {
	if (isWithinRoot(targetReal, deskDirReal)) {
		const rel = relative(deskDirReal, targetReal).split(sep).join("/");
		if (BLOCKED_DESK_INTERNAL_PREFIXES.some((prefix) => rel === prefix || rel.startsWith(`${prefix}/`))) {
			return true;
		}
	}
	if (workspaceDirReal && isWithinRoot(targetReal, workspaceDirReal)) {
		const wsRel = relative(workspaceDirReal, targetReal).split(sep).join("/");
		if (wsRel === "desk-bindings.json") return true;
		const slashIdx = wsRel.indexOf("/");
		if (slashIdx > 0 && wsRel.startsWith("desk-")) {
			const deskSubRel = wsRel.slice(slashIdx + 1);
			if (BLOCKED_DESK_INTERNAL_PREFIXES.some((p) => deskSubRel === p || deskSubRel.startsWith(`${p}/`))) {
				return true;
			}
		}
	}
	return false;
}

function isWithinRoot(targetReal: string, rootReal: string): boolean {
	const rel = relative(rootReal, targetReal);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel) && !rel.startsWith(`..${sep}`));
}

export function buildRawFileHeaders(fileName: string, download: boolean): Record<string, string> {
	const ext = extname(fileName).toLowerCase();
	let contentType = "application/octet-stream";
	let inline = false;

	if (ext === ".md" || ext === ".markdown") {
		contentType = "text/markdown; charset=utf-8";
		inline = true;
	} else if (ACTIVE_EXTENSIONS.has(ext)) {
		// Never serve HTML or SVG as executable same-origin content.
		contentType = "text/plain; charset=utf-8";
		inline = !download;
	} else if (TEXT_PLAIN_EXTENSIONS.has(ext)) {
		contentType = "text/plain; charset=utf-8";
		inline = true;
	} else if (IMAGE_MIME[ext]) {
		contentType = IMAGE_MIME[ext];
		inline = true;
	} else if (ext === ".pdf") {
		contentType = "application/pdf";
		inline = true;
	}

	const safeName = fileName.replace(/[\r\n"\\]/g, "_");
	const encodedName = encodeURIComponent(fileName);
	const headers: Record<string, string> = {
		"content-type": contentType,
		"x-content-type-options": "nosniff",
		"content-security-policy": "default-src 'none'; sandbox",
		"cache-control": "private, no-cache",
		"x-pipiclaw-document-title": encodedName,
		"content-disposition":
			download || !inline
				? `attachment; filename="${safeName}"; filename*=UTF-8''${encodedName}`
				: `inline; filename="${safeName}"; filename*=UTF-8''${encodedName}`,
	};
	return headers;
}

export async function resolveDeskRawFile(options: {
	deskPaths: ConsoleDeskPaths;
	scope: string;
	wildcardPath: string;
	download: boolean;
	securityConfig: SecurityConfig;
	audit?: (event: SecurityLogEvent) => void;
	channelId?: string;
}): Promise<ResolveRawFileResult> {
	if (options.scope !== "cwd" && options.scope !== "desk") {
		return { kind: "bad_request", message: "Invalid file scope; expected `cwd` or `desk`." };
	}
	const segments = decodeRelativeSegments(options.wildcardPath);
	if (!segments) {
		return { kind: "bad_request", message: "Invalid relative file path." };
	}

	const rootDir = options.scope === "cwd" ? options.deskPaths.cwd : options.deskPaths.deskDir;
	let rootReal: string;
	try {
		rootReal = await realpath(rootDir);
	} catch {
		return { kind: "not_found", message: "The desk directory does not exist." };
	}

	const candidate = resolve(rootReal, ...segments);
	if (!isWithinRoot(candidate, rootReal)) {
		return { kind: "bad_request", message: "Path escapes the requested desk root." };
	}

	let targetReal: string;
	try {
		targetReal = await realpath(candidate);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") {
			return { kind: "not_found", message: "File not found." };
		}
		return { kind: "forbidden", message: "Unable to access file.", category: "stat-error" };
	}

	if (!isWithinRoot(targetReal, rootReal)) {
		options.audit?.({
			type: "path",
			tool: "webconsole-raw",
			channelId: options.channelId,
			operation: "read",
			rawPath: candidate,
			resolvedPath: targetReal,
			category: "symlink-escape",
			reason: "Resolved path escapes desk root",
		});
		return { kind: "forbidden", message: "Path escapes the requested desk root.", category: "symlink-escape" };
	}

	const deskDirReal = await realpath(options.deskPaths.deskDir).catch(() => resolve(options.deskPaths.deskDir));
	const workspaceDirReal = await realpath(options.deskPaths.workspaceDir).catch(() =>
		resolve(options.deskPaths.workspaceDir),
	);
	if (isBlockedDeskInternalPath(targetReal, deskDirReal, workspaceDirReal)) {
		options.audit?.({
			type: "path",
			tool: "webconsole-raw",
			channelId: options.channelId,
			operation: "read",
			rawPath: candidate,
			resolvedPath: targetReal,
			category: "desk-internal",
			reason: "Internal desk runtime and conversation files are not served by the raw endpoint",
		});
		return {
			kind: "forbidden",
			message: "Access to this path is blocked by path security policy.",
			category: "desk-internal",
		};
	}

	const targetFileName = basename(targetReal);
	if (isBlockedDotenvFile(targetFileName)) {
		options.audit?.({
			type: "path",
			tool: "webconsole-raw",
			channelId: options.channelId,
			operation: "read",
			rawPath: candidate,
			resolvedPath: targetReal,
			category: "secret-file",
			reason: "Environment secret files are not served by the raw endpoint",
		});
		return {
			kind: "forbidden",
			message: "Access to this path is blocked by path security policy.",
			category: "secret-file",
		};
	}

	const guardResult = guardPath(targetReal, "read", {
		config: {
			...options.securityConfig.pathGuard,
			enabled: options.securityConfig.enabled && options.securityConfig.pathGuard.enabled,
		},
		agentWorkspaceDir: options.deskPaths.workspaceDir,
		cwd: options.deskPaths.cwd,
		appHomeDir: options.deskPaths.appHomeDir,
	});
	if (!guardResult.allowed) {
		options.audit?.({
			type: "path",
			tool: "webconsole-raw",
			channelId: options.channelId,
			operation: "read",
			rawPath: candidate,
			resolvedPath: guardResult.resolvedPath,
			category: guardResult.category ?? "path-guard",
			reason: guardResult.reason ?? "Blocked by path guard",
		});
		return {
			kind: "forbidden",
			message: "Access to this path is blocked by path security policy.",
			category: guardResult.category ?? "path-guard",
		};
	}

	const info = await stat(targetReal).catch(() => undefined);
	if (!info || !info.isFile()) {
		return { kind: "not_found", message: "File not found." };
	}
	if (info.size > MAX_RAW_FILE_BYTES) {
		return {
			kind: "too_large",
			message: `File exceeds the ${Math.round(MAX_RAW_FILE_BYTES / (1024 * 1024))} MiB preview limit.`,
		};
	}

	const fileName = basename(targetReal);
	return {
		kind: "ok",
		resolvedPath: targetReal,
		bytes: info.size,
		fileName,
		headers: buildRawFileHeaders(fileName, options.download),
	};
}
