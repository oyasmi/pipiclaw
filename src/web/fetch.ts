import { addAbortListener } from "node:events";
import type { ImageContent, ModelImageResizeOptions, TextContent } from "@earendil-works/pi-ai";
import type { PipiclawWebToolsConfig } from "../config/tools.js";
import * as log from "../log.js";
import { NetworkGuardError } from "../security/network.js";
import type { SecurityConfig } from "../security/types.js";
import { expandEnvTemplate } from "../shared/env-expand.js";
import {
	base64ByteLength,
	DEFAULT_MAX_IMAGE_BASE64_BYTES,
	prepareImageForModel,
	sniffImageMimeType,
} from "../shared/image-prepare.js";
import { RecoverableToolError } from "../shared/recoverable-error.js";
import { errorMessage } from "../shared/text-utils.js";
import { createWebHttpClient, WebResponseError } from "./client.js";
import { WEB_FETCH_TIMEOUT_MS } from "./config.js";
import { extractReadableContent } from "./extract.js";
import { buildFetchedImageContent, buildFetchedTextContent, type FormattedFetchDetails } from "./format.js";

export interface WebFetchExecutionContext {
	webConfig: PipiclawWebToolsConfig;
	securityConfig: SecurityConfig;
	workspaceDir: string;
	appHomeDir?: string;
	channelId?: string;
	getImageResizeOptions?: () => ModelImageResizeOptions | undefined;
}

export interface WebFetchOutput {
	content: Array<TextContent | ImageContent>;
	details: FormattedFetchDetails;
}

function trimToMaxChars(text: string, maxChars: number): { text: string; truncated: boolean } {
	if (text.length <= maxChars) {
		return { text, truncated: false };
	}
	return {
		text: text.slice(0, maxChars),
		truncated: true,
	};
}

/** Thrown when a URL serves a binary payload `web_fetch` should not try to render as text. */
export class WebFetchBinaryError extends RecoverableToolError {
	constructor(url: string, contentType: string) {
		super(
			`${url} is a binary download (${contentType.split(";")[0]}), not a readable page. ` +
				"Download it with bash (curl -L -o <file>), then open it with the read tool.",
		);
		this.name = "WebFetchBinaryError";
	}
}

const BINARY_CONTENT_TYPE_HINTS = [
	"application/pdf",
	"application/zip",
	"application/gzip",
	"application/x-tar",
	"application/octet-stream",
	"application/x-7z-compressed",
	"application/vnd.openxmlformats-officedocument",
	"application/msword",
	"application/vnd.ms-excel",
	"audio/",
	"video/",
	"font/",
];

function isBinaryContentType(contentType: string): boolean {
	return BINARY_CONTENT_TYPE_HINTS.some((hint) => contentType.includes(hint));
}

function decodeUtf8(body: Buffer): string {
	return new TextDecoder("utf-8", { fatal: false }).decode(body);
}

function isHtmlContent(contentType: string, body: Buffer): boolean {
	if (contentType.includes("text/html")) {
		return true;
	}
	const head = decodeUtf8(body.subarray(0, Math.min(body.length, 256)))
		.trimStart()
		.toLowerCase();
	return head.startsWith("<!doctype") || head.startsWith("<html");
}

async function runWithBudget<T>(
	work: (attemptSignal: AbortSignal) => Promise<T>,
	label: string,
	timeoutMs: number,
	callerSignal?: AbortSignal,
): Promise<T> {
	callerSignal?.throwIfAborted();
	const deadline = new AbortController();
	const signal = callerSignal ? AbortSignal.any([callerSignal, deadline.signal]) : deadline.signal;
	const timer = setTimeout(() => {
		deadline.abort(new Error(`${label} timed out after ${timeoutMs}ms`));
	}, timeoutMs);
	let listener: ReturnType<typeof addAbortListener> | undefined;
	const aborted = new Promise<never>((_resolve, reject) => {
		listener = addAbortListener(signal, () => reject(signal.reason));
	});
	try {
		return await Promise.race([work(signal), aborted]);
	} finally {
		clearTimeout(timer);
		listener?.[Symbol.dispose]();
	}
}

function resolveOptionalJinaApiKey(context: WebFetchExecutionContext): string | undefined {
	const { search } = context.webConfig;
	const raw =
		search.provider === "jina" && search.apiKey
			? search.apiKey
			: search.fallback?.provider === "jina" && search.fallback.apiKey
				? search.fallback.apiKey
				: undefined;
	if (raw) {
		const expanded = expandEnvTemplate(raw);
		if (!expanded.ok) {
			log.logWarn("web.fetch.jina_key_unresolved", "Jina Reader fallback skipped unresolved apiKey env var", {
				channelId: context.channelId,
				fields: { missingEnvVars: expanded.missingEnvVars },
			});
			return undefined;
		}
		const trimmed = expanded.value.trim();
		if (trimmed) return trimmed;
	}
	return process.env.JINA_API_KEY?.trim() || undefined;
}

async function tryFetchViaJina(
	context: WebFetchExecutionContext,
	url: string,
	maxChars: number,
	maxResponseBytes: number,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<WebFetchOutput | null> {
	const client = createWebHttpClient({
		webConfig: context.webConfig,
		securityConfig: context.securityConfig,
		workspaceDir: context.workspaceDir,
		appHomeDir: context.appHomeDir,
		channelId: context.channelId,
	});
	await client.validateTarget(url);
	const headers: Record<string, string> = { Accept: "application/json" };
	const jinaKey = resolveOptionalJinaApiKey(context);
	if (jinaKey) {
		headers.Authorization = `Bearer ${jinaKey}`;
	}
	const { response, data } = await client.requestJson<{
		data?: { url?: string; title?: string; content?: string };
	}>({
		url: `https://r.jina.ai/${url}`,
		headers,
		timeoutMs,
		maxResponseBytes,
		signal,
	});
	if (response.status < 200 || response.status >= 300 || !data.data?.content) {
		return null;
	}

	const title = data.data.title?.trim();
	const body = title ? `# ${title}\n\n${data.data.content}` : data.data.content;
	const trimmed = trimToMaxChars(body, maxChars);
	return {
		content: buildFetchedTextContent(trimmed.text),
		details: {
			url,
			finalUrl: data.data.url?.trim() || response.finalUrl,
			status: response.status,
			extractor: "jina",
			truncated: trimmed.truncated,
			length: trimmed.text.length,
			untrusted: true,
			contentType: "text/markdown",
		},
	};
}

async function fetchDirect(
	context: WebFetchExecutionContext,
	url: string,
	extractMode: "markdown" | "text",
	maxChars: number,
	maxImageBytes: number,
	maxResponseBytes: number,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<WebFetchOutput> {
	const client = createWebHttpClient({
		webConfig: context.webConfig,
		securityConfig: context.securityConfig,
		workspaceDir: context.workspaceDir,
		appHomeDir: context.appHomeDir,
		channelId: context.channelId,
	});
	// Allow downloads up to the larger of the text/page cap and the image cap so images between
	// `maxResponseBytes` and `maxImageBytes` are not aborted before content-type inspection.
	const downloadCap = Math.max(maxResponseBytes, maxImageBytes);
	const response = await client.request({
		url,
		timeoutMs,
		maxResponseBytes: downloadCap,
		signal,
	});
	if (response.status < 200 || response.status >= 300) {
		throw new Error(`Failed to fetch ${url}: HTTP ${response.status}`);
	}

	const contentType = response.headers["content-type"]?.toLowerCase() ?? "application/octet-stream";
	if (contentType.startsWith("image/")) {
		const baseMimeType = contentType.split(";")[0]!.trim();
		const sniffedMimeType = sniffImageMimeType(response.body);
		// Only inline verified raster image bytes (JPEG/PNG/GIF/WebP). SVG, ICO, AVIF, or HTML
		// error pages masquerading as image/* would trigger HTTP 400 on every later turn if placed
		// in session history as an ImageContent block.
		if (!sniffedMimeType) {
			throw new WebFetchBinaryError(url, baseMimeType);
		}
		if (response.body.length > maxImageBytes) {
			throw new RecoverableToolError(
				`Fetched image exceeds maxImageBytes (${maxImageBytes} bytes). Download it with bash (curl -L -o <file>) if needed.`,
			);
		}
		const resizeOptions = context.getImageResizeOptions?.();
		const prepared = await prepareImageForModel(response.body, sniffedMimeType, resizeOptions);
		if (!prepared) {
			const maxBase64Bytes = resizeOptions?.maxBytes ?? DEFAULT_MAX_IMAGE_BASE64_BYTES;
			if (base64ByteLength(response.body.length) > maxBase64Bytes) {
				throw new RecoverableToolError(
					`Fetched image (${sniffedMimeType}, ${response.body.length} bytes) could not be resized below the model inline image size limit. Download it with bash (curl -L -o <file>) if needed.`,
				);
			}
		}
		return {
			content: buildFetchedImageContent(
				prepared ? prepared.data : response.body.toString("base64"),
				prepared ? prepared.mimeType : sniffedMimeType,
				response.finalUrl,
				prepared?.dimensionNote,
			),
			details: {
				url,
				finalUrl: response.finalUrl,
				status: response.status,
				extractor: "direct-image",
				truncated: false,
				length: response.body.length,
				untrusted: true,
				contentType: prepared ? prepared.mimeType : sniffedMimeType,
			},
		};
	}

	// Non-HTML/JSON binary payloads (PDF, archives, media) would be `decodeUtf8`'d into mojibake and
	// passed off as page text. Refuse them with the right next step (fix plan §2.7). `octet-stream`
	// is also the default when a server sends no content-type, so let a body that sniffs as HTML
	// through rather than rejecting a headerless HTML page.
	if (isBinaryContentType(contentType) && !isHtmlContent(contentType, response.body)) {
		throw new WebFetchBinaryError(url, contentType);
	}

	if (response.body.length > maxResponseBytes) {
		throw new WebResponseError(`Response exceeds maxResponseBytes (${maxResponseBytes} bytes)`);
	}

	let text = "";
	let extractor = "raw";
	if (contentType.includes("application/json")) {
		const parsed = JSON.parse(decodeUtf8(response.body));
		text = JSON.stringify(parsed, null, 2);
		extractor = "json";
	} else if (isHtmlContent(contentType, response.body)) {
		const html = decodeUtf8(response.body);
		const article = extractReadableContent(html, response.finalUrl, extractMode);
		text = article.title ? `# ${article.title}\n\n${article.content}` : article.content;
		extractor = article.extractor;
	} else {
		text = decodeUtf8(response.body);
		extractor = "text";
	}

	const trimmed = trimToMaxChars(text.trim(), maxChars);
	return {
		content: buildFetchedTextContent(trimmed.text),
		details: {
			url,
			finalUrl: response.finalUrl,
			status: response.status,
			extractor,
			truncated: trimmed.truncated,
			length: trimmed.text.length,
			untrusted: true,
			contentType,
		},
	};
}

export async function runWebFetch(
	context: WebFetchExecutionContext,
	request: {
		url: string;
		extractMode: "markdown" | "text";
		maxChars: number;
		timeoutMs?: number;
		maxImageBytes: number;
		maxResponseBytes: number;
		enableJinaFallback: boolean;
	},
	signal?: AbortSignal,
): Promise<WebFetchOutput> {
	signal?.throwIfAborted();
	const totalTimeoutMs = Math.max(1, request.timeoutMs ?? WEB_FETCH_TIMEOUT_MS);
	const startedAt = performance.now();
	// Share one total timeout budget across direct fetch and optional Reader fallback,
	// reserving a third for fallback so a slow origin cannot starve it or double the deadline.
	const primaryBudget = request.enableJinaFallback
		? Math.max(1, Math.floor((totalTimeoutMs * 2) / 3))
		: totalTimeoutMs;
	const minFallbackBudgetMs = Math.min(500, Math.max(1, Math.floor((totalTimeoutMs - primaryBudget) / 2)));

	try {
		return await runWithBudget(
			(attemptSignal) =>
				fetchDirect(
					context,
					request.url,
					request.extractMode,
					request.maxChars,
					request.maxImageBytes,
					request.maxResponseBytes,
					primaryBudget,
					attemptSignal,
				),
			`Direct fetch of ${request.url}`,
			primaryBudget,
			signal,
		);
	} catch (error) {
		signal?.throwIfAborted();
		// A binary payload or a network-guard refusal is a definitive answer, not a transient
		// direct-fetch failure — falling back to Jina on a blocked target would leak internal URLs
		// and bypass the SSRF guard.
		if (error instanceof WebFetchBinaryError || error instanceof NetworkGuardError || !request.enableJinaFallback) {
			throw error;
		}
		const remainingMs = Math.floor(totalTimeoutMs - (performance.now() - startedAt));
		if (remainingMs < minFallbackBudgetMs) {
			throw error;
		}
		try {
			const jinaResult = await runWithBudget(
				(attemptSignal) =>
					tryFetchViaJina(
						context,
						request.url,
						request.maxChars,
						request.maxResponseBytes,
						remainingMs,
						attemptSignal,
					),
				`Jina Reader fallback for ${request.url}`,
				remainingMs,
				signal,
			);
			if (jinaResult) {
				return jinaResult;
			}
		} catch (fallbackError) {
			signal?.throwIfAborted();
			throw new Error(`${errorMessage(error)}; Jina Reader fallback also failed: ${errorMessage(fallbackError)}`);
		}
		throw error;
	}
}
