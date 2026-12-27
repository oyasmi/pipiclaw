import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";

type ReadabilityDocument = ConstructorParameters<typeof Readability>[0];

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

const ALWAYS_STRIP_SELECTORS = "script, style, noscript, svg, template, iframe";
const CHROME_STRIP_SELECTORS = "nav, header, footer, aside, form";
const MIN_CHROME_STRIPPED_TEXT_CHARS = 40;

const BOT_CHALLENGE_SIGNALS = [
	"cf-mitigated",
	"just a moment...",
	"checking your browser before accessing",
	"enable javascript and cookies to continue",
	"attention required! | cloudflare",
	"/cdn-cgi/challenge-platform",
	"verify you are human",
];

const SPA_SHELL_RE = /<div\b[^>]*\bid=["'](?:root|app|__next)["'][^>]*>/i;
const NOSCRIPT_JS_RE = /<noscript\b[^>]*>[\s\S]{0,400}(?:javascript|enable)/i;

interface DomNode {
	nodeType: number;
	textContent: string | null;
	childNodes?: Iterable<unknown>;
}

interface DomElement extends DomNode {
	tagName: string;
	getAttribute(name: string): string | null;
	querySelector(selector: string): DomElement | null;
	querySelectorAll(selector: string): Iterable<DomElement>;
	children?: Iterable<unknown>;
	remove?(): void;
}

/**
 * Parse an HTML document or fragment with `linkedom`, wrapping bare fragments/empty input so
 * `document.firstChild`, `document.documentElement`, and `document.body` are always non-null.
 * When `url` is given, populate `documentURI` and `baseURI` so Readability resolves relative links
 * and preserves same-page `#anchor` references.
 */
export function parseHtmlDocument(html: string, url?: string) {
	let { document } = parseHTML(html);
	// linkedom returns the first element as documentElement for bare fragments and creates an
	// empty synthetic body (or throws on empty input when documentElement is null). Wrap anything
	// without a real <html> root and <body> so Readability and body traversal always see the nodes.
	if (!document.documentElement || document.documentElement.tagName.toUpperCase() !== "HTML" || !document.body) {
		({ document } = parseHTML(`<!DOCTYPE html><html><body>${html}</body></html>`));
	}
	if (url) {
		const baseHref = document.querySelector("base[href]")?.getAttribute("href");
		const baseURI = (baseHref ? URL.parse(baseHref, url)?.href : undefined) ?? url;
		Object.defineProperties(document, {
			documentURI: { value: url, configurable: true },
			baseURI: { value: baseURI, configurable: true },
		});
	}
	return document;
}

function stripElements(root: { querySelectorAll(selector: string): Iterable<{ remove(): void }> }, selectors: string) {
	for (const element of Array.from(root.querySelectorAll(selectors))) {
		element.remove();
	}
}

function normalizeWhitespace(value: string): string {
	return value
		.replace(/\r\n/g, "\n")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

function sanitizeLinkLabel(value: string): string {
	return value.replace(/[\r\n[\]]+/g, " ").trim();
}

function sanitizeLinkHref(href: string): string {
	return href.trim().replace(/\)/g, "%29");
}

function wrapInlineCode(value: string): string {
	if (!value) return "";
	if (!value.includes("`")) return `\`${value}\``;
	const runs = value.match(/`+/g) ?? [];
	const maxLen = Math.max(...runs.map((run) => run.length));
	const fence = "`".repeat(maxLen + 1);
	const needsPadding = value.startsWith("`") || value.endsWith("`");
	return needsPadding ? `${fence} ${value} ${fence}` : `${fence}${value}${fence}`;
}

function extractCodeLanguage(pre: DomElement): string {
	const code = pre.querySelector("code");
	const className = code?.getAttribute("class") ?? pre.getAttribute("class") ?? "";
	const match = /(?:^|\s)(?:language|lang)-([a-z0-9_+#-]+)/i.exec(className);
	return match?.[1] ?? "";
}

function renderTableCell(cell: DomElement): string {
	const raw = Array.from(cell.childNodes ?? [])
		.map(renderNode)
		.join("")
		.replace(/\s*\n\s*/g, " ")
		.replace(/[ \t]+/g, " ")
		.trim();
	return raw.replace(/\|/g, "\\|");
}

function renderTable(table: DomElement): string {
	const rowElements = Array.from(table.querySelectorAll("tr"));
	const rows = rowElements
		.map(
			(row) =>
				Array.from(row.children ?? []).filter((child) => {
					const tag = (child as DomElement).tagName?.toLowerCase();
					return tag === "th" || tag === "td";
				}) as DomElement[],
		)
		.filter((cells) => cells.length > 0)
		.map((cells) => cells.map(renderTableCell));
	if (rows.length === 0) return "";
	const colCount = Math.max(...rows.map((row) => row.length));
	const padded = rows.map((row) => {
		const copy = row.slice(0, colCount);
		while (copy.length < colCount) copy.push("");
		return copy;
	});
	const header = `| ${padded[0]!.join(" | ")} |`;
	const separator = `| ${Array.from({ length: colCount }, () => "---").join(" | ")} |`;
	const body = padded.slice(1).map((row) => `| ${row.join(" | ")} |`);
	return `\n\n${[header, separator, ...body].join("\n")}\n\n`;
}

function renderNode(node: unknown): string {
	const domNode = node as DomNode;
	if (domNode.nodeType === TEXT_NODE) {
		return domNode.textContent ?? "";
	}
	if (domNode.nodeType !== ELEMENT_NODE) {
		return "";
	}

	const element = node as DomElement;
	const tag = element.tagName.toLowerCase();
	if (["script", "style", "noscript", "svg", "template", "iframe", "nav"].includes(tag)) {
		return "";
	}
	if (tag === "table") {
		return renderTable(element);
	}
	if (tag === "pre") {
		const lang = extractCodeLanguage(element);
		const code = (element.textContent ?? "").replace(/\n$/, "");
		const fence = code.includes("```") ? "````" : "```";
		return `\n\n${fence}${lang}\n${code}\n${fence}\n\n`;
	}
	if (tag === "code") {
		return wrapInlineCode(element.textContent ?? "");
	}
	if (tag === "hr") {
		return "\n\n---\n\n";
	}

	const children = Array.from(element.childNodes ?? [])
		.map(renderNode)
		.join("")
		.trim();

	switch (tag) {
		case "h1":
			return `\n\n# ${children}\n\n`;
		case "h2":
			return `\n\n## ${children}\n\n`;
		case "h3":
			return `\n\n### ${children}\n\n`;
		case "h4":
			return `\n\n#### ${children}\n\n`;
		case "h5":
			return `\n\n##### ${children}\n\n`;
		case "h6":
			return `\n\n###### ${children}\n\n`;
		case "p":
			return children ? `\n\n${children}\n\n` : "";
		case "br":
			return "\n";
		case "strong":
		case "b":
			return children ? `**${children}**` : "";
		case "em":
		case "i":
			return children ? `*${children}*` : "";
		case "blockquote":
			return children
				? `\n\n${children
						.split("\n")
						.map((line) => (line.trim() ? `> ${line}` : ">"))
						.join("\n")}\n\n`
				: "";
		case "ul":
			return `\n\n${Array.from(element.children ?? [])
				.map((child) => renderNode(child).trim())
				.filter(Boolean)
				.map((line) => `- ${line}`)
				.join("\n")}\n\n`;
		case "ol":
			return `\n\n${Array.from(element.children ?? [])
				.map((child) => renderNode(child).trim())
				.filter(Boolean)
				.map((line, index) => `${index + 1}. ${line}`)
				.join("\n")}\n\n`;
		case "li":
			return children;
		case "a": {
			const href = element.getAttribute("href");
			if (!href) return children;
			const safeHref = sanitizeLinkHref(href);
			const label = sanitizeLinkLabel(children) || safeHref;
			return `[${label}](${safeHref})`;
		}
		default:
			if (!children) return "";
			return ["div", "section", "article"].includes(tag) ? `\n\n${children}\n\n` : children;
	}
}

export function htmlToText(html: string): string {
	const document = parseHtmlDocument(html);
	stripElements(document.body, ALWAYS_STRIP_SELECTORS);
	return normalizeWhitespace(document.body.textContent ?? "");
}

export function htmlToMarkdown(html: string): string {
	const document = parseHtmlDocument(html);
	stripElements(document.body, ALWAYS_STRIP_SELECTORS);
	return normalizeWhitespace(Array.from(document.body.childNodes).map(renderNode).join(""));
}

function extractFallbackBody(html: string, extractMode: "markdown" | "text"): string {
	const doc = parseHtmlDocument(html);
	stripElements(doc.body, ALWAYS_STRIP_SELECTORS);
	const rawBodyHtml = doc.body.innerHTML;
	const withoutChrome = parseHtmlDocument(rawBodyHtml);
	stripElements(withoutChrome.body, CHROME_STRIP_SELECTORS);
	const strippedText = normalizeWhitespace(withoutChrome.body.textContent ?? "");
	const chosenHtml =
		strippedText.length >= MIN_CHROME_STRIPPED_TEXT_CHARS ? withoutChrome.body.innerHTML : rawBodyHtml;
	return extractMode === "text" ? htmlToText(chosenHtml) : htmlToMarkdown(chosenHtml);
}

/**
 * Detect HTTP 200 responses that are actually bot verification challenges or empty JS-only SPA shells
 * so callers avoid caching useless markup and can trigger a remote reader fallback when enabled.
 */
export function detectSoftBlockedHtml(html: string, extractedText: string): string | null {
	const sample = html.slice(0, 8_192).toLowerCase();
	if (extractedText.length < 1_500 && BOT_CHALLENGE_SIGNALS.some((signal) => sample.includes(signal))) {
		return "bot verification challenge page";
	}
	if (html.length >= 2_000 && extractedText.length < 120 && (NOSCRIPT_JS_RE.test(html) || SPA_SHELL_RE.test(html))) {
		return "JavaScript-rendered page with no readable content";
	}
	return null;
}

export function extractReadableContent(
	html: string,
	url: string,
	extractMode: "markdown" | "text",
): { title: string; content: string; extractor: string } {
	const document = parseHtmlDocument(html, url);
	// Readability mutates the document in place; capture the fallback title before parsing.
	const fallbackTitle = document.title?.trim() || document.querySelector("title")?.textContent?.trim() || "";
	const article = new Readability(document as unknown as ReadabilityDocument, { keepClasses: true }).parse();
	if (!article) {
		return {
			title: fallbackTitle,
			content: extractFallbackBody(html, extractMode),
			extractor: extractMode === "text" ? "html-text" : "html-markdown",
		};
	}

	const articleContent = article.content ?? "";
	const content = extractMode === "text" ? htmlToText(articleContent) : htmlToMarkdown(articleContent);
	return {
		title: article.title?.trim() || fallbackTitle,
		content,
		extractor: extractMode === "text" ? "readability-text" : "readability-markdown",
	};
}
