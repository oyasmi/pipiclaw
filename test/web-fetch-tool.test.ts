import { beforeEach, describe, expect, it, vi } from "vitest";

const { runWebFetchMock } = vi.hoisted(() => ({ runWebFetchMock: vi.fn() }));
vi.mock("../src/web/fetch.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/web/fetch.js")>()),
	runWebFetch: runWebFetchMock,
}));

import { DEFAULT_TOOLS_CONFIG } from "../src/config/tools.js";
import { DEFAULT_SECURITY_CONFIG } from "../src/security/config.js";
import { readWebCache, webCacheKey, writeWebCache } from "../src/tools/web-cache.js";
import { createWebFetchTool } from "../src/tools/web-fetch.js";
import { detectSoftBlockedHtml, extractReadableContent, htmlToMarkdown, htmlToText } from "../src/web/extract.js";
import { useTempDirs } from "./helpers/fixtures.js";

function textOutput(details: { finalUrl?: string; status?: number; truncated?: boolean }, body: string) {
	return {
		content: [{ type: "text" as const, text: body }],
		details: {
			url: "u",
			finalUrl: details.finalUrl ?? "https://example.com/page",
			status: details.status ?? 200,
			extractor: "readability",
			truncated: details.truncated ?? false,
			length: body.length,
			untrusted: true as const,
			contentType: "text/html",
		},
	};
}

function makeTool(deskDir: string) {
	return createWebFetchTool({
		webConfig: DEFAULT_TOOLS_CONFIG.tools.web,
		securityConfig: DEFAULT_SECURITY_CONFIG,
		workspaceDir: deskDir,
		channelId: "dingtalk:dm:1",
		deskDir,
	});
}

describe("web_fetch tool caching and pagination (batch 2.7)", () => {
	const tempDir = useTempDirs("pipiclaw-webfetch-");
	let deskDir: string;
	beforeEach(() => {
		runWebFetchMock.mockReset();
		deskDir = tempDir();
	});

	it("pages a long page from one cached snapshot without refetching", async () => {
		const body = `${"A".repeat(600)}MIDDLE_MARK${"B".repeat(600)}`;
		runWebFetchMock.mockResolvedValueOnce(textOutput({}, body));
		const tool = makeTool(deskDir);

		const first = await tool.execute("c", { url: "https://example.com/page", maxChars: 600 });
		const firstText = first.content[0].type === "text" ? first.content[0].text : "";
		expect(firstText).toContain("Showing chars 0-600");

		const second = await tool.execute("c", { url: "https://example.com/page", maxChars: 600, offset: 600 });
		const secondText = second.content[0].type === "text" ? second.content[0].text : "";
		expect(secondText).toContain("MIDDLE_MARK");
		expect(runWebFetchMock).toHaveBeenCalledTimes(1); // second call served from cache
	});

	it("distinguishes 'more to page' from 'the source itself was truncated'", async () => {
		runWebFetchMock.mockResolvedValueOnce(textOutput({ truncated: true }, "short body"));
		const tool = makeTool(deskDir);

		const res = await tool.execute("c", { url: "https://example.com/big", maxChars: 9999 });
		const text = res.content[0].type === "text" ? res.content[0].text : "";
		expect(text).toContain("origin returned more than the fetch limit");
		expect(res.details).toMatchObject({ sourceTruncated: true });
	});

	it("refresh:true bypasses the cache", async () => {
		runWebFetchMock.mockResolvedValue(textOutput({}, "v1"));
		const tool = makeTool(deskDir);
		await tool.execute("c", { url: "https://example.com/p", maxChars: 100 });

		runWebFetchMock.mockResolvedValue(textOutput({}, "v2 content"));
		const refreshed = await tool.execute("c", { url: "https://example.com/p", maxChars: 100, refresh: true });
		const text = refreshed.content[0].type === "text" ? refreshed.content[0].text : "";
		expect(text).toContain("v2 content");
		expect(runWebFetchMock).toHaveBeenCalledTimes(2);
	});

	it("refuses offset>0 when the snapshot is gone instead of stitching a fresh one", async () => {
		const tool = makeTool(deskDir);
		await expect(
			tool.execute("c", { url: "https://example.com/expired", maxChars: 100, offset: 400 }),
		).rejects.toThrow(/offset=0/);
		expect(runWebFetchMock).not.toHaveBeenCalled();
	});

	it("keeps the redirect final URL and status through the cache round-trip", async () => {
		const key = webCacheKey("https://example.com/r", "markdown");
		await writeWebCache(deskDir, key, {
			body: "cached body",
			fetchedAt: Date.now(),
			finalUrl: "https://example.com/final",
			status: 200,
			extractor: "readability",
			contentType: "text/html",
			sourceTruncated: false,
		});
		const roundTripped = await readWebCache(deskDir, key);
		expect(roundTripped?.finalUrl).toBe("https://example.com/final");

		expect(webCacheKey("https://EXAMPLE.com:443/doc#section-a", "markdown")).toBe(
			webCacheKey("https://example.com/doc#section-b", "markdown"),
		);

		const tool = makeTool(deskDir);
		const res = await tool.execute("c", { url: "https://example.com/r", extractMode: "markdown", maxChars: 100 });
		const text = res.content[0].type === "text" ? res.content[0].text : "";
		expect(text).toContain("Final URL after redirects: https://example.com/final");
	});
});

describe("web html extraction (linkedom)", () => {
	const SAMPLE_ARTICLE = (headExtra = "") => `<!DOCTYPE html>
<html>
<head><title>Sample Guide</title>${headExtra}</head>
<body>
  <article>
    <h1>Sample Guide</h1>
    <p>This is a complete technical guide written to satisfy readability scoring thresholds with enough meaningful prose about local documentation parsing, link resolution, and fragment anchors so Readability selects this article reliably.</p>
    <p>Read the <a href="/docs/guide">full guide</a> or jump to <a href="#details">section details</a> for more context on how relative URLs and base tags interact during extraction.</p>
    <p>Additional paragraph ensuring balanced text density across the main article container without relying on external stylesheets or JavaScript execution at runtime.</p>
  </article>
</body>
</html>`;

	it("resolves relative links against page URL while preserving same-page anchors in markdown and text modes", () => {
		const md = extractReadableContent(SAMPLE_ARTICLE(), "https://example.com/posts/intro.html", "markdown");
		expect(md.extractor).toBe("readability-markdown");
		expect(md.title).toBe("Sample Guide");
		expect(md.content).toContain("[full guide](https://example.com/docs/guide)");
		expect(md.content).toContain("[section details](#details)");

		const text = extractReadableContent(SAMPLE_ARTICLE(), "https://example.com/posts/intro.html", "text");
		expect(text.extractor).toBe("readability-text");
		expect(text.title).toBe("Sample Guide");
		expect(text.content).toContain("full guide");
		expect(text.content).toContain("section details");
	});

	it("respects <base href> when resolving relative article links", () => {
		const html = SAMPLE_ARTICLE('<base href="https://cdn.example/base/">');
		const md = extractReadableContent(html, "https://example.com/posts/intro.html", "markdown");
		expect(md.extractor).toBe("readability-markdown");
		expect(md.content).toContain("[full guide](https://cdn.example/docs/guide)");
	});

	it("falls back cleanly on bare HTML fragments and empty input without null body errors", () => {
		const frag = extractReadableContent(
			"<title>Frag</title><div><p>Short note</p></div>",
			"https://example.com/",
			"markdown",
		);
		expect(frag.title).toBe("Frag");
		expect(frag.content).toContain("Short note");
		expect(extractReadableContent("", "https://example.com/", "markdown")).toEqual({
			title: "",
			content: "",
			extractor: "html-markdown",
		});
		expect(extractReadableContent("", "https://example.com/", "text")).toEqual({
			title: "",
			content: "",
			extractor: "html-text",
		});
		expect(htmlToText("<div>Hello <span>world</span></div>")).toBe("Hello world");
		expect(htmlToMarkdown("<p>Hi <strong>there</strong></p>")).toBe("Hi **there**");
	});

	it("handles malformed inline CSS and unclosed tags without throwing", () => {
		const messy = `<!DOCTYPE html><html><head><style>body { color: ::: broken; }</style></head><body><div style="width: ;;invalid"><h1>Title</h1><p>Readable content here</div></body></html>`;
		expect(extractReadableContent(messy, "https://example.com/messy", "text").content).toContain(
			"Readable content here",
		);
	});

	it("strips script/style/chrome on Readability fallback, avoids over-escaping Markdown, renders tables/code langs, and detects soft blocks", () => {
		const noArticleHtml = `<!DOCTYPE html><html><body>
			<nav>Navigation Menu</nav>
			<script>window.__NEXT_DATA__ = {"secretNoise": true};</script>
			<style>.x { color: red; }</style>
			<p>Version v1.2.3 calls foo_bar(a, b) with 0 escaping noise.</p>
			<pre><code class="language-ts">const x = 1;</code></pre>
			<table><thead><tr><th>Key</th><th>Val</th></tr></thead><tbody><tr><td>a|b</td><td>1</td></tr></tbody></table>
			<footer>Footer Copyright</footer>
		</body></html>`;
		const md = extractReadableContent(noArticleHtml, "https://example.com/docs", "markdown");
		expect(md.content).not.toContain("__NEXT_DATA__");
		expect(md.content).not.toContain("color: red");
		expect(md.content).not.toContain("Navigation Menu");
		expect(md.content).toContain("v1.2.3 calls foo_bar(a, b)");
		expect(md.content).toContain("```ts\nconst x = 1;\n```");
		expect(md.content).toContain("| Key | Val |\n| --- | --- |\n| a\\|b | 1 |");

		// Also verify direct htmlToMarkdown fallback strips script/style/nav noise and preserves clean prose.
		const fallbackMd = htmlToMarkdown(
			`<nav>Top Nav</nav><script>window.BAD=1;</script><style>.x{}</style><p>Short note v1.2.</p>`,
		);
		expect(fallbackMd).not.toContain("Top Nav");
		expect(fallbackMd).not.toContain("window.BAD");
		expect(fallbackMd).not.toContain(".x{}");
		expect(fallbackMd).toBe("Short note v1.2.");

		// Verify inline element directly before heading (even nested in a block div) separates cleanly with blank line.
		expect(htmlToMarkdown("<span>OpenAI</span><div><h3>Pricing</h3></div>")).toBe("OpenAI\n\n### Pricing");

		// Verify sparse html-markdown fallback strips chrome when content is large enough.
		const sparseHtml = `<!DOCTYPE html><html><body></body></html>`;
		expect(extractReadableContent(sparseHtml, "https://example.com/empty", "markdown").extractor).toBe(
			"html-markdown",
		);

		expect(
			detectSoftBlockedHtml(
				"<html><title>Just a moment...</title><body>Checking your browser before accessing</body></html>",
				"Just a moment...",
			),
		).toBe("bot verification challenge page");
		expect(
			detectSoftBlockedHtml(
				`<html><body><div id="root"></div><noscript>Please enable JavaScript</noscript>${"<!--pad-->".repeat(250)}</body></html>`,
				"",
			),
		).toBe("JavaScript-rendered page with no readable content");
		expect(
			detectSoftBlockedHtml(
				"<html><body><article><p>Guide explaining Cloudflare Just a moment... pages.</p></article></body></html>",
				"A".repeat(2_000),
			),
		).toBeNull();
	});
});
