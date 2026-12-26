import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";

type ReadabilityDocument = ConstructorParameters<typeof Readability>[0];

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

interface DomNode {
	nodeType: number;
	textContent: string | null;
	childNodes?: Iterable<unknown>;
}

interface DomElement extends DomNode {
	tagName: string;
	getAttribute(name: string): string | null;
	children?: Iterable<unknown>;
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

function normalizeWhitespace(value: string): string {
	return value
		.replace(/\r\n/g, "\n")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

function escapeMarkdown(value: string): string {
	return value.replace(/([\\`*_{}[\]()#+.!>-])/g, "\\$1");
}

function renderNode(node: unknown): string {
	const domNode = node as DomNode;
	if (domNode.nodeType === TEXT_NODE) {
		return escapeMarkdown(domNode.textContent ?? "");
	}
	if (domNode.nodeType !== ELEMENT_NODE) {
		return "";
	}

	const element = node as DomElement;
	const children = Array.from(element.childNodes ?? [])
		.map(renderNode)
		.join("")
		.trim();
	const tag = element.tagName.toLowerCase();

	switch (tag) {
		case "h1":
			return `# ${children}\n\n`;
		case "h2":
			return `## ${children}\n\n`;
		case "h3":
			return `### ${children}\n\n`;
		case "h4":
			return `#### ${children}\n\n`;
		case "h5":
			return `##### ${children}\n\n`;
		case "h6":
			return `###### ${children}\n\n`;
		case "p":
			return `${children}\n\n`;
		case "br":
			return "\n";
		case "strong":
		case "b":
			return `**${children}**`;
		case "em":
		case "i":
			return `*${children}*`;
		case "code":
			return `\`${children}\``;
		case "pre":
			return `\`\`\`\n${element.textContent?.trim() ?? ""}\n\`\`\`\n\n`;
		case "blockquote":
			return `${children
				.split("\n")
				.map((line) => (line.trim() ? `> ${line}` : ">"))
				.join("\n")}\n\n`;
		case "ul":
			return `${Array.from(element.children ?? [])
				.map((child) => `- ${renderNode(child).trim()}`)
				.join("\n")}\n\n`;
		case "ol":
			return `${Array.from(element.children ?? [])
				.map((child, index) => `${index + 1}. ${renderNode(child).trim()}`)
				.join("\n")}\n\n`;
		case "li":
			return children;
		case "a": {
			const href = element.getAttribute("href");
			return href ? `[${children || href}](${href})` : children;
		}
		default:
			return children ? `${children}${["div", "section", "article"].includes(tag) ? "\n\n" : ""}` : "";
	}
}

export function htmlToText(html: string): string {
	const document = parseHtmlDocument(html);
	return normalizeWhitespace(document.body.textContent ?? "");
}

export function htmlToMarkdown(html: string): string {
	const document = parseHtmlDocument(html);
	return normalizeWhitespace(Array.from(document.body.childNodes).map(renderNode).join(""));
}

export function extractReadableContent(
	html: string,
	url: string,
	extractMode: "markdown" | "text",
): { title: string; content: string; extractor: string } {
	const document = parseHtmlDocument(html, url);
	// Readability mutates the document in place; capture the fallback title before parsing.
	const fallbackTitle = document.title?.trim() || document.querySelector("title")?.textContent?.trim() || "";
	const article = new Readability(document as unknown as ReadabilityDocument).parse();
	if (!article) {
		const fallbackContent = extractMode === "text" ? htmlToText(html) : htmlToMarkdown(html);
		return {
			title: fallbackTitle,
			content: fallbackContent,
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
