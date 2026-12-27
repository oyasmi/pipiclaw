import { addAbortListener } from "node:events";
import type { ImageContent, ModelImageResizeOptions, TextContent } from "@earendil-works/pi-ai";
import type { PipiclawWebToolsConfig, WebSearchBackendConfig } from "../config/tools.js";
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
import { detectSoftBlockedHtml, extractReadableContent } from "./extract.js";
import { buildFetchedImageContent, buildFetchedTextContent, type FormattedFetchDetails } from "./format.js";
import { extractPdfText, isPdfContent, WEB_FETCH_MAX_PDF_BYTES, WebFetchPdfError } from "./pdf.js";
import { SEARCH_PROVIDER_ENV_VARS } from "./search-providers.js";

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

const DIRECT_FETCH_ACCEPT =
	"text/markdown, text/html;q=0.9, application/xhtml+xml;q=0.8, application/pdf;q=0.7, */*;q=0.5";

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

/** Thrown when an HTTP 200 HTML response is actually a bot challenge or empty JS-only SPA shell. */
export class WebFetchSoftBlockedError extends Error {
	constructor(
		url: string,
		readonly reason: string,
	) {
		super(
			`Failed to read ${url}: server returned a ${reason}. ` +
				"Enable remote extraction fallback (tools.web.fetch.enableJinaFallback) or use a browser MCP server.",
		);
		this.name = "WebFetchSoftBlockedError";
	}
}

const BINARY_CONTENT_TYPE_HINTS = [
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

function isMarkdownContentType(contentType: string): boolean {
	return contentType.includes("text/markdown") || contentType.includes("text/x-markdown");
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

function configuredSearchBackends(context: WebFetchExecutionContext): WebSearchBackendConfig[] {
	const { search } = context.webConfig;
	return [search, ...search.fallbacks];
}

function resolveBackendApiKey(context: WebFetchExecutionContext, backend: WebSearchBackendConfig): string | undefined {
	if (backend.apiKey) {
		const expanded = expandEnvTemplate(backend.apiKey);
		if (!expanded.ok) {
			log.logWarn("web.fetch.reader_key_unresolved", "Remote reader fallback skipped unresolved apiKey env var", {
				channelId: context.channelId,
				fields: { provider: backend.provider, missingEnvVars: expanded.missingEnvVars },
			});
			return undefined;
		}
		const trimmed = expanded.value.trim();
		if (trimmed) return trimmed;
	}
	const envVar = SEARCH_PROVIDER_ENV_VARS[backend.provider];
	return envVar ? process.env[envVar]?.trim() || undefined : undefined;
}

function resolveOptionalJinaApiKey(context: WebFetchExecutionContext): string | undefined {
	for (const backend of configuredSearchBackends(context)) {
		if (backend.provider === "jina" && backend.apiKey) {
			const expanded = expandEnvTemplate(backend.apiKey);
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
	}
	return process.env.JINA_API_KEY?.trim() || undefined;
}

interface ReaderFallbackCandidate {
	name: "tavily" | "exa" | "parallel" | "jina";
	label: string;
	run: (timeoutMs: number, signal: AbortSignal) => Promise<WebFetchOutput | null>;
}

function formatExtractedOutput(params: {
	url: string;
	finalUrl: string;
	status: number;
	extractor: string;
	title?: string;
	content: string;
	maxChars: number;
}): WebFetchOutput {
	const title = params.title?.trim();
	const body = title && !params.content.startsWith(`# ${title}`) ? `# ${title}\n\n${params.content}` : params.content;
	const trimmed = trimToMaxChars(body.trim(), params.maxChars);
	return {
		content: buildFetchedTextContent(trimmed.text),
		details: {
			url: params.url,
			finalUrl: params.finalUrl,
			status: params.status,
			extractor: params.extractor,
			truncated: trimmed.truncated,
			length: trimmed.text.length,
			untrusted: true,
			contentType: "text/markdown",
		},
	};
}

function makeWebClient(context: WebFetchExecutionContext) {
	return createWebHttpClient({
		webConfig: context.webConfig,
		securityConfig: context.securityConfig,
		workspaceDir: context.workspaceDir,
		appHomeDir: context.appHomeDir,
		channelId: context.channelId,
	});
}

async function tryFetchViaTavily(
	context: WebFetchExecutionContext,
	apiKey: string,
	url: string,
	extractMode: "markdown" | "text",
	maxChars: number,
	maxResponseBytes: number,
	timeoutMs: number,
	signal: AbortSignal,
): Promise<WebFetchOutput | null> {
	const client = makeWebClient(context);
	const { response, data } = await client.requestJson<{
		results?: Array<{ url?: string; raw_content?: string }>;
	}>({
		method: "POST",
		url: "https://api.tavily.com/extract",
		headers: {
			Authorization: `Bearer ${apiKey}`,
			"Content-Type": "application/json",
			Accept: "application/json",
		},
		data: {
			urls: [url],
			extract_depth: "basic",
			format: extractMode,
		},
		timeoutMs,
		maxResponseBytes,
		signal,
	});
	const row = data.results?.[0];
	if (response.status < 200 || response.status >= 300 || !row?.raw_content?.trim()) return null;
	return formatExtractedOutput({
		url,
		finalUrl: row.url?.trim() || url,
		status: response.status,
		extractor: "tavily",
		content: row.raw_content,
		maxChars,
	});
}

async function tryFetchViaExa(
	context: WebFetchExecutionContext,
	apiKey: string,
	url: string,
	maxChars: number,
	maxResponseBytes: number,
	timeoutMs: number,
	signal: AbortSignal,
): Promise<WebFetchOutput | null> {
	const client = makeWebClient(context);
	const { response, data } = await client.requestJson<{
		results?: Array<{ url?: string; title?: string; text?: string }>;
	}>({
		method: "POST",
		url: "https://api.exa.ai/contents",
		headers: {
			"x-api-key": apiKey,
			"Content-Type": "application/json",
			Accept: "application/json",
		},
		data: {
			urls: [url],
			text: true,
		},
		timeoutMs,
		maxResponseBytes,
		signal,
	});
	const row = data.results?.[0];
	if (response.status < 200 || response.status >= 300 || !row?.text?.trim()) return null;
	return formatExtractedOutput({
		url,
		finalUrl: row.url?.trim() || url,
		status: response.status,
		extractor: "exa",
		title: row.title,
		content: row.text,
		maxChars,
	});
}

async function tryFetchViaParallel(
	context: WebFetchExecutionContext,
	apiKey: string,
	url: string,
	maxChars: number,
	maxResponseBytes: number,
	timeoutMs: number,
	signal: AbortSignal,
): Promise<WebFetchOutput | null> {
	const client = makeWebClient(context);
	const { response, data } = await client.requestJson<{
		results?: Array<{ url?: string; title?: string; full_content?: string; excerpts?: string[] }>;
	}>({
		method: "POST",
		url: "https://api.parallel.ai/v1/extract",
		headers: {
			"x-api-key": apiKey,
			"Content-Type": "application/json",
			Accept: "application/json",
		},
		data: {
			urls: [url],
			advanced_settings: { full_content: true },
		},
		timeoutMs,
		maxResponseBytes,
		signal,
	});
	const row = data.results?.[0];
	const content =
		row?.full_content?.trim() ||
		(Array.isArray(row?.excerpts)
			? row.excerpts
					.filter((p) => typeof p === "string")
					.join("\n\n")
					.trim()
			: "");
	if (response.status < 200 || response.status >= 300 || !content) return null;
	return formatExtractedOutput({
		url,
		finalUrl: row?.url?.trim() || url,
		status: response.status,
		extractor: "parallel",
		title: row?.title,
		content,
		maxChars,
	});
}

async function tryFetchViaJina(
	context: WebFetchExecutionContext,
	url: string,
	maxChars: number,
	maxResponseBytes: number,
	timeoutMs: number,
	signal: AbortSignal,
): Promise<WebFetchOutput | null> {
	const client = makeWebClient(context);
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
	return formatExtractedOutput({
		url,
		finalUrl: data.data.url?.trim() || response.finalUrl,
		status: response.status,
		extractor: "jina",
		title: data.data.title,
		content: data.data.content,
		maxChars,
	});
}

function buildReaderFallbackChain(
	context: WebFetchExecutionContext,
	url: string,
	extractMode: "markdown" | "text",
	maxChars: number,
	maxResponseBytes: number,
): ReaderFallbackCandidate[] {
	const chain: ReaderFallbackCandidate[] = [];
	const seen = new Set<string>();
	for (const backend of configuredSearchBackends(context)) {
		if (seen.has(backend.provider)) continue;
		if (backend.provider === "tavily") {
			const apiKey = resolveBackendApiKey(context, backend);
			if (!apiKey) continue;
			seen.add("tavily");
			chain.push({
				name: "tavily",
				label: "Tavily Extract",
				run: (timeoutMs, signal) =>
					tryFetchViaTavily(context, apiKey, url, extractMode, maxChars, maxResponseBytes, timeoutMs, signal),
			});
		} else if (backend.provider === "exa") {
			const apiKey = resolveBackendApiKey(context, backend);
			if (!apiKey) continue;
			seen.add("exa");
			chain.push({
				name: "exa",
				label: "Exa Contents",
				run: (timeoutMs, signal) =>
					tryFetchViaExa(context, apiKey, url, maxChars, maxResponseBytes, timeoutMs, signal),
			});
		} else if (backend.provider === "parallel") {
			const apiKey = resolveBackendApiKey(context, backend);
			if (!apiKey) continue;
			seen.add("parallel");
			chain.push({
				name: "parallel",
				label: "Parallel Extract",
				run: (timeoutMs, signal) =>
					tryFetchViaParallel(context, apiKey, url, maxChars, maxResponseBytes, timeoutMs, signal),
			});
		}
	}
	chain.push({
		name: "jina",
		label: "Jina Reader",
		run: (timeoutMs, signal) => tryFetchViaJina(context, url, maxChars, maxResponseBytes, timeoutMs, signal),
	});
	return chain;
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
	const client = makeWebClient(context);
	// Allow downloads up to the largest cap (text, image, or PDF) before content-type inspection.
	const downloadCap = Math.max(maxResponseBytes, maxImageBytes, WEB_FETCH_MAX_PDF_BYTES);
	const response = await client.request({
		url,
		headers: { Accept: DIRECT_FETCH_ACCEPT },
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

	if (isPdfContent(contentType, response.body)) {
		const pdf = await extractPdfText(response.body, signal);
		const body = pdf.title ? `# ${pdf.title}\n\n${pdf.content}` : pdf.content;
		const trimmed = trimToMaxChars(body.trim(), maxChars);
		return {
			content: buildFetchedTextContent(trimmed.text),
			details: {
				url,
				finalUrl: response.finalUrl,
				status: response.status,
				extractor: "pdf",
				truncated: trimmed.truncated || pdf.truncated,
				length: trimmed.text.length,
				untrusted: true,
				contentType: "application/pdf",
			},
		};
	}

	// Non-HTML/JSON/PDF binary payloads (archives, media) would be `decodeUtf8`'d into mojibake and
	// passed off as page text. Refuse them with the right next step. `octet-stream`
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
	if (isMarkdownContentType(contentType)) {
		text = decodeUtf8(response.body);
		extractor = "direct-markdown";
	} else if (contentType.includes("application/json")) {
		const parsed = JSON.parse(decodeUtf8(response.body));
		text = JSON.stringify(parsed, null, 2);
		extractor = "json";
	} else if (isHtmlContent(contentType, response.body)) {
		const html = decodeUtf8(response.body);
		const article = extractReadableContent(html, response.finalUrl, extractMode);
		const softBlock = detectSoftBlockedHtml(html, article.content);
		if (softBlock) {
			throw new WebFetchSoftBlockedError(response.finalUrl || url, softBlock);
		}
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
	// Share one total timeout budget across direct fetch and optional remote reader fallback,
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
		// Binary payloads, PDF extraction failures, and network-guard refusals are definitive answers,
		// not transient direct-fetch failures — falling back to an external reader on a blocked target
		// would leak internal URLs and bypass the SSRF guard.
		if (
			error instanceof WebFetchBinaryError ||
			error instanceof WebFetchPdfError ||
			error instanceof NetworkGuardError ||
			!request.enableJinaFallback
		) {
			throw error;
		}
		const remainingInitial = Math.floor(totalTimeoutMs - (performance.now() - startedAt));
		if (remainingInitial < minFallbackBudgetMs) {
			throw error;
		}
		// Always validate the target against networkGuard before handing the URL to any external reader.
		const validatorClient = makeWebClient(context);
		await validatorClient.validateTarget(request.url);

		const chain = buildReaderFallbackChain(
			context,
			request.url,
			request.extractMode,
			request.maxChars,
			request.maxResponseBytes,
		);
		const fallbackErrors: string[] = [];
		for (let i = 0; i < chain.length; i++) {
			signal?.throwIfAborted();
			const reader = chain[i]!;
			const remainingMs = Math.floor(totalTimeoutMs - (performance.now() - startedAt));
			if (remainingMs < minFallbackBudgetMs && i > 0) break;
			const remainingReaders = chain.length - i;
			const readerBudget =
				remainingReaders === 1
					? Math.max(1, remainingMs)
					: Math.max(1, Math.floor((remainingMs * 2) / (remainingReaders + 1)));
			try {
				const recovered = await runWithBudget(
					(attemptSignal) => reader.run(readerBudget, attemptSignal),
					`${reader.label} fallback for ${request.url}`,
					readerBudget,
					signal,
				);
				if (recovered) {
					return recovered;
				}
			} catch (fallbackError) {
				signal?.throwIfAborted();
				fallbackErrors.push(`${reader.label} fallback also failed: ${errorMessage(fallbackError)}`);
			}
		}
		if (fallbackErrors.length > 0) {
			throw new Error(`${errorMessage(error)}; ${fallbackErrors.join("; ")}`);
		}
		throw error;
	}
}
