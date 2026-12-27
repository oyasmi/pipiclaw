import { RecoverableToolError } from "../shared/recoverable-error.js";

export const WEB_FETCH_MAX_PDF_BYTES = 15 * 1024 * 1024;
export const WEB_FETCH_PDF_TIME_BUDGET_MS = 15_000;
export const WEB_FETCH_PDF_MAX_PAGES = 200;

/** Thrown when a PDF cannot be extracted automatically (too large, encrypted, scanned, or malformed). */
export class WebFetchPdfError extends RecoverableToolError {
	constructor(message: string) {
		super(message);
		this.name = "WebFetchPdfError";
	}
}

export interface ExtractedPdfResult {
	title: string;
	content: string;
	totalPages: number;
	extractedPages: number;
	truncated: boolean;
}

export function isPdfContent(contentType: string, body: Buffer): boolean {
	const baseType = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
	if (baseType === "application/pdf") return true;
	return body.length >= 5 && body.subarray(0, 5).toString("latin1") === "%PDF-";
}

function isPasswordError(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const name = "name" in error ? String((error as { name?: unknown }).name) : "";
	const message = "message" in error ? String((error as { message?: unknown }).message) : "";
	return name === "PasswordException" || /password/i.test(message);
}

/**
 * Extract the text layer of a PDF document using the pure-JS `unpdf` build (lazy-loaded so
 * non-PDF fetches pay zero startup cost). Enforces byte, page, and wall-time budgets.
 */
export async function extractPdfText(body: Buffer, signal?: AbortSignal): Promise<ExtractedPdfResult> {
	signal?.throwIfAborted();
	if (body.length > WEB_FETCH_MAX_PDF_BYTES) {
		const sizeMb = (body.length / (1024 * 1024)).toFixed(1);
		const limitMb = Math.round(WEB_FETCH_MAX_PDF_BYTES / (1024 * 1024));
		throw new WebFetchPdfError(
			`PDF exceeds the inline extraction limit (${sizeMb} MiB > ${limitMb} MiB). ` +
				"Download it with bash (curl -L -o <file>) if needed, then inspect it locally.",
		);
	}

	const { extractText, getDocumentProxy, getMeta } = await import("unpdf");
	let pdf: Awaited<ReturnType<typeof getDocumentProxy>> | undefined;
	try {
		// Pass a detached Uint8Array copy because PDF.js may transfer ownership of the backing buffer.
		pdf = await getDocumentProxy(new Uint8Array(body));
		const totalPages = pdf.numPages;
		let title = "";
		try {
			const meta = await getMeta(pdf);
			title = typeof meta.info.Title === "string" ? meta.info.Title.trim() : "";
		} catch {
			// Metadata is optional; continue with text extraction.
		}

		const pageCap = Math.min(totalPages, WEB_FETCH_PDF_MAX_PAGES);
		const deadline = performance.now() + WEB_FETCH_PDF_TIME_BUDGET_MS;
		const parts: string[] = [];
		let extractedPages = 0;
		let truncated = false;

		for (let page = 1; page <= pageCap; page++) {
			signal?.throwIfAborted();
			if (page > 1 && performance.now() >= deadline) {
				truncated = true;
				break;
			}
			const extracted = await extractText(pdf, { pages: [page], mergePages: true });
			const pageText = extracted.text.trim();
			if (pageText) {
				parts.push(pageText);
			}
			extractedPages = page;
		}
		if (extractedPages < totalPages) {
			truncated = true;
		}

		let content = parts.join("\n\n").trim();
		if (!content) {
			throw new WebFetchPdfError("The PDF has no extractable text layer (it is likely scanned or image-only).");
		}
		if (truncated) {
			content += `\n\n[PDF extraction stopped after ${extractedPages} of ${totalPages} pages.]`;
		}
		return { title, content, totalPages, extractedPages, truncated };
	} catch (error) {
		signal?.throwIfAborted();
		if (error instanceof WebFetchPdfError) throw error;
		if (isPasswordError(error)) {
			throw new WebFetchPdfError("The PDF is password-protected and cannot be read automatically.");
		}
		throw new WebFetchPdfError("The PDF could not be parsed as readable text.");
	} finally {
		await pdf?.loadingTask.destroy().catch(() => undefined);
	}
}
