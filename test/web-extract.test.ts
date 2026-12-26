import { describe, expect, it } from "vitest";
import { extractReadableContent, htmlToMarkdown, htmlToText } from "../src/web/extract.js";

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

describe("web html extraction (linkedom)", () => {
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

		const emptyMd = extractReadableContent("", "https://example.com/", "markdown");
		expect(emptyMd).toEqual({ title: "", content: "", extractor: "html-markdown" });

		const emptyText = extractReadableContent("", "https://example.com/", "text");
		expect(emptyText).toEqual({ title: "", content: "", extractor: "html-text" });

		expect(htmlToText("<div>Hello <span>world</span></div>")).toBe("Hello world");
		expect(htmlToMarkdown("<p>Hi <strong>there</strong></p>")).toBe("Hi **there**");
	});

	it("handles malformed inline CSS and unclosed tags without throwing", () => {
		const messy = `<!DOCTYPE html><html><head><style>body { color: ::: broken; }</style></head><body><div style="width: ;;invalid"><h1>Title</h1><p>Readable content here</div></body></html>`;
		const res = extractReadableContent(messy, "https://example.com/messy", "text");
		expect(res.content).toContain("Readable content here");
	});
});
