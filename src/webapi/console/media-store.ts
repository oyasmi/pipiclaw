/**
 * Persistent outbound media attachment store (`state/webapi/media/`) for `WebApiTransport.sendMedia`.
 *
 * Copies files atomically under `state/webapi/media/` with SHA-256 checksums and prunes oldest
 * attachments when count or total bytes exceed hard bounds. Serves all files with `nosniff` and
 * `Content-Security-Policy: default-src 'none'; sandbox`, downgrading `.html`/`.svg` so attachments
 * can never execute scripts on the Web Console origin.
 */
import { createHash, randomBytes } from "node:crypto";
import { appendFile, chmod, mkdir, readFile, rm } from "node:fs/promises";
import { extname, join } from "node:path";
import * as log from "../../log.js";
import { writeFileAtomically } from "../../shared/atomic-file.js";
import { createSerialQueue } from "../../shared/serial-queue.js";
import { errorMessage } from "../../shared/text-utils.js";
import { isPlainObject } from "../../shared/type-guards.js";
import { buildContentDisposition, encodeHeaderFilename } from "./file-policy.js";

export const MAX_MEDIA_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_MEDIA_FILES = 500;
export const MAX_MEDIA_TOTAL_BYTES = 512 * 1024 * 1024;
const MEDIA_ID_PATTERN = /^med_[0-9a-f]{24}$/;

export interface MediaAttachmentMeta {
	id: string;
	conversationId: string;
	owner: string;
	fileName: string;
	kind: "image" | "file";
	mimeType: string;
	bytes: number;
	sha256: string;
	createdAt: number;
	ext: string;
	relativeSourcePath?: string;
}

export interface MediaStoreOptions {
	maxFiles?: number;
	maxTotalBytes?: number;
	maxFileBytes?: number;
}

const EXTENSION_MIME: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
	".bmp": "image/bmp",
	".md": "text/markdown; charset=utf-8",
	".markdown": "text/markdown; charset=utf-8",
	".txt": "text/plain; charset=utf-8",
	".log": "text/plain; charset=utf-8",
	".csv": "text/csv; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".pdf": "application/pdf",
	".zip": "application/zip",
	".tar": "application/x-tar",
	".gz": "application/gzip",
};

const ACTIVE_CONTENT_EXTENSIONS = new Set([".html", ".htm", ".xhtml", ".svg", ".svgz"]);

function sanitizeExtension(rawExt: string): string {
	const lower = rawExt.toLowerCase();
	return /^\.[a-z0-9]{1,12}$/.test(lower) ? lower : "";
}

function detectMimeType(ext: string): string {
	if (ACTIVE_CONTENT_EXTENSIONS.has(ext)) return "text/plain; charset=utf-8";
	if (EXTENSION_MIME[ext]) return EXTENSION_MIME[ext];
	return "application/octet-stream";
}

export function isMediaId(value: string): boolean {
	return MEDIA_ID_PATTERN.test(value);
}

/** Defensive response headers that prevent same-origin HTML/SVG script execution. */
export function buildMediaResponseHeaders(meta: MediaAttachmentMeta, download: boolean): Record<string, string> {
	const isActive = ACTIVE_CONTENT_EXTENSIONS.has(meta.ext);
	const contentType = isActive ? "text/plain; charset=utf-8" : meta.mimeType;
	const forceAttachment =
		download ||
		(!contentType.startsWith("image/") && !contentType.startsWith("text/") && contentType !== "application/pdf");
	return {
		"content-type": contentType,
		"x-content-type-options": "nosniff",
		"content-security-policy": "default-src 'none'; sandbox",
		"cache-control": "private, max-age=86400, immutable",
		"x-pipiclaw-document-title": encodeHeaderFilename(meta.fileName),
		"content-disposition": buildContentDisposition(forceAttachment ? "attachment" : "inline", meta.fileName),
	};
}

export class WebApiMediaStore {
	private readonly items = new Map<string, MediaAttachmentMeta>();
	private readonly order: string[] = [];
	private totalBytes = 0;
	private readonly writes = createSerialQueue<"media">();
	private readonly mediaDir: string;
	private readonly indexPath: string;
	private readonly maxFiles: number;
	private readonly maxTotalBytes: number;
	private readonly maxFileBytes: number;

	private constructor(stateDir: string, options: MediaStoreOptions = {}) {
		this.mediaDir = join(stateDir, "media");
		this.indexPath = join(this.mediaDir, "index.jsonl");
		this.maxFiles = options.maxFiles ?? MAX_MEDIA_FILES;
		this.maxTotalBytes = options.maxTotalBytes ?? MAX_MEDIA_TOTAL_BYTES;
		this.maxFileBytes = options.maxFileBytes ?? MAX_MEDIA_FILE_BYTES;
	}

	static async open(stateDir: string, options?: MediaStoreOptions): Promise<WebApiMediaStore> {
		const store = new WebApiMediaStore(stateDir, options);
		await mkdir(store.mediaDir, { recursive: true, mode: 0o700 });
		await chmod(store.mediaDir, 0o700).catch(() => undefined);
		await store.load();
		return store;
	}

	private filePathFor(meta: Pick<MediaAttachmentMeta, "id" | "ext">): string {
		return join(this.mediaDir, `${meta.id}${meta.ext}`);
	}

	private async load(): Promise<void> {
		let raw: string;
		try {
			raw = await readFile(this.indexPath, "utf-8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			log.logWarn("webapi.media.index_read_failed", "Web API media index read failed", {
				reason: errorMessage(error),
			});
			return;
		}
		for (const line of raw.split("\n")) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			try {
				const parsed: unknown = JSON.parse(trimmed);
				if (
					!isPlainObject(parsed) ||
					typeof parsed.id !== "string" ||
					!isMediaId(parsed.id) ||
					typeof parsed.conversationId !== "string" ||
					typeof parsed.owner !== "string" ||
					typeof parsed.fileName !== "string" ||
					(parsed.kind !== "image" && parsed.kind !== "file") ||
					typeof parsed.mimeType !== "string" ||
					typeof parsed.bytes !== "number" ||
					typeof parsed.sha256 !== "string" ||
					typeof parsed.createdAt !== "number"
				) {
					continue;
				}
				const meta: MediaAttachmentMeta = {
					id: parsed.id,
					conversationId: parsed.conversationId,
					owner: parsed.owner,
					fileName: parsed.fileName,
					kind: parsed.kind,
					mimeType: parsed.mimeType,
					bytes: parsed.bytes,
					sha256: parsed.sha256,
					createdAt: parsed.createdAt,
					ext: sanitizeExtension(typeof parsed.ext === "string" ? parsed.ext : extname(parsed.fileName)),
					...(typeof parsed.relativeSourcePath === "string"
						? { relativeSourcePath: parsed.relativeSourcePath }
						: {}),
				};
				if (!this.items.has(meta.id)) {
					this.items.set(meta.id, meta);
					this.order.push(meta.id);
					this.totalBytes += meta.bytes;
				}
			} catch {
				// Skip damaged trailing line.
			}
		}
	}

	async saveBuffer(input: {
		data: Buffer;
		conversationId: string;
		owner: string;
		kind: "image" | "file";
		fileName: string;
		relativeSourcePath?: string;
	}): Promise<MediaAttachmentMeta> {
		if (input.data.byteLength > this.maxFileBytes) {
			throw new Error(
				`Attachment exceeds the ${Math.round(this.maxFileBytes / (1024 * 1024))} MiB limit (${input.data.byteLength} bytes).`,
			);
		}
		const bytes = input.data;
		const fileName = (input.fileName.trim() || "attachment").replace(/[\r\n/\\]/g, "_");
		const ext = sanitizeExtension(extname(fileName));
		const id = `med_${randomBytes(12).toString("hex")}`;
		const sha256 = createHash("sha256").update(bytes).digest("hex");
		const meta: MediaAttachmentMeta = {
			id,
			conversationId: input.conversationId,
			owner: input.owner,
			fileName,
			kind: input.kind,
			mimeType: detectMimeType(ext),
			bytes: bytes.byteLength,
			sha256,
			createdAt: Date.now(),
			ext,
			...(input.relativeSourcePath ? { relativeSourcePath: input.relativeSourcePath } : {}),
		};

		return this.writes.run("media", async () => {
			const dest = this.filePathFor(meta);
			await writeFileAtomically(dest, bytes);
			await chmod(dest, 0o600).catch(() => undefined);
			const needsPrune = this.order.length + 1 > this.maxFiles || this.totalBytes + meta.bytes > this.maxTotalBytes;
			if (!needsPrune) {
				await appendFile(this.indexPath, `${JSON.stringify(meta)}\n`, "utf-8");
				await chmod(this.indexPath, 0o600).catch(() => undefined);
			}
			this.items.set(meta.id, meta);
			this.order.push(meta.id);
			this.totalBytes += meta.bytes;
			if (needsPrune) {
				await this.pruneLocked();
			}
			return meta;
		});
	}

	getMeta(id: string): MediaAttachmentMeta | undefined {
		return isMediaId(id) ? this.items.get(id) : undefined;
	}

	resolveFilePath(meta: MediaAttachmentMeta): string {
		return this.filePathFor(meta);
	}

	/** Duplicate an existing media attachment into a target conversation so forked threads stay isolated. */
	async cloneMediaForConversation(
		mediaId: string,
		targetConversationId: string,
		owner: string,
	): Promise<MediaAttachmentMeta | undefined> {
		const source = this.getMeta(mediaId);
		if (!source) return undefined;
		let data: Buffer;
		try {
			data = await readFile(this.filePathFor(source));
		} catch {
			return undefined;
		}
		return this.saveBuffer({
			data,
			conversationId: targetConversationId,
			owner,
			kind: source.kind,
			fileName: source.fileName,
			relativeSourcePath: source.relativeSourcePath,
		});
	}

	async deleteConversationMedia(conversationId: string): Promise<void> {
		await this.pruneConversationMedia(conversationId, new Set());
	}

	/** Remove all attachments owned by `conversationId` that are not referenced in `keepIds`. */
	async pruneConversationMedia(conversationId: string, keepIds: ReadonlySet<string>): Promise<void> {
		await this.writes.run("media", async () => {
			let removed = false;
			for (let i = this.order.length - 1; i >= 0; i--) {
				const id = this.order[i]!;
				const meta = this.items.get(id);
				if (meta?.conversationId !== conversationId) continue;
				if (keepIds.has(id)) continue;
				this.order.splice(i, 1);
				this.items.delete(id);
				this.totalBytes = Math.max(0, this.totalBytes - meta.bytes);
				await rm(this.filePathFor(meta), { force: true }).catch(() => undefined);
				removed = true;
			}
			if (removed) await this.rewriteIndexLocked();
		});
	}

	private async pruneLocked(): Promise<void> {
		while (this.order.length > 1 && (this.order.length > this.maxFiles || this.totalBytes > this.maxTotalBytes)) {
			const oldestId = this.order.shift();
			if (!oldestId) break;
			const meta = this.items.get(oldestId);
			this.items.delete(oldestId);
			if (!meta) continue;
			this.totalBytes = Math.max(0, this.totalBytes - meta.bytes);
			await rm(this.filePathFor(meta), { force: true }).catch(() => undefined);
		}
		await this.rewriteIndexLocked();
	}

	private async rewriteIndexLocked(): Promise<void> {
		const lines = this.order
			.map((id) => this.items.get(id))
			.filter((meta): meta is MediaAttachmentMeta => Boolean(meta))
			.map((meta) => JSON.stringify(meta))
			.join("\n");
		await writeFileAtomically(this.indexPath, lines ? `${lines}\n` : "");
		await chmod(this.indexPath, 0o600).catch(() => undefined);
	}
}
