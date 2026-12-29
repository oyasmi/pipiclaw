import DOMPurify from "dompurify";
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import cpp from "highlight.js/lib/languages/cpp";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import markdownLang from "highlight.js/lib/languages/markdown";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import shell from "highlight.js/lib/languages/shell";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";
import { Marked, type Tokens } from "marked";

hljs.registerLanguage("bash", bash);
hljs.registerLanguage("sh", bash);
hljs.registerLanguage("zsh", bash);
hljs.registerLanguage("shell", shell);
hljs.registerLanguage("ts", typescript);
hljs.registerLanguage("tsx", typescript);
hljs.registerLanguage("typescript", typescript);
hljs.registerLanguage("js", javascript);
hljs.registerLanguage("jsx", javascript);
hljs.registerLanguage("javascript", javascript);
hljs.registerLanguage("json", json);
hljs.registerLanguage("jsonc", json);
hljs.registerLanguage("python", python);
hljs.registerLanguage("py", python);
hljs.registerLanguage("go", go);
hljs.registerLanguage("rust", rust);
hljs.registerLanguage("rs", rust);
hljs.registerLanguage("java", java);
hljs.registerLanguage("cpp", cpp);
hljs.registerLanguage("c", cpp);
hljs.registerLanguage("css", css);
hljs.registerLanguage("html", xml);
hljs.registerLanguage("xml", xml);
hljs.registerLanguage("yaml", yaml);
hljs.registerLanguage("yml", yaml);
hljs.registerLanguage("toml", ini);
hljs.registerLanguage("ini", ini);
hljs.registerLanguage("sql", sql);
hljs.registerLanguage("diff", diff);
hljs.registerLanguage("dockerfile", dockerfile);
hljs.registerLanguage("md", markdownLang);
hljs.registerLanguage("markdown", markdownLang);

function escapeHtml(raw: string): string {
  return raw.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

let domPurifyHookInstalled = false;

function isSafeMarkdownImageSrc(raw: string): boolean {
  const src = raw.trim();
  if (!src) return false;
  if (/^data:image\//i.test(src)) return true;
  if (src.startsWith("/v1/console/")) return true;
  if (/^\/[^/]+\/v1\/console\//.test(src) || /^\/.+\/v1\/console\//.test(src)) return true;
  return false;
}

function ensureDomPurifyHooks(): void {
  if (domPurifyHookInstalled) return;
  domPurifyHookInstalled = true;
  DOMPurify.addHook("afterSanitizeAttributes", (node) => {
    const tag = node.tagName;
    if (tag === "A") {
      const href = node.getAttribute("href")?.trim() ?? "";
      if (href.startsWith("//")) {
        node.removeAttribute("href");
      } else if (node.getAttribute("target") === "_blank") {
        node.setAttribute("rel", "noopener noreferrer");
      }
    } else if (tag === "IMG") {
      const src = node.getAttribute("src") ?? "";
      if (!isSafeMarkdownImageSrc(src)) {
        node.removeAttribute("src");
      }
    }
  });
}

function normalizeWorkspaceLinkPath(rawHref: string): string | null {
  const trimmed = rawHref.trim();
  if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) return null;
  if (/^https?:\/\//i.test(trimmed) || /^mailto:/i.test(trimmed)) return null;
  let candidate = trimmed;
  if (/^file:\/\//i.test(candidate)) {
    const rest = candidate.slice("file://".length);
    // Only allow explicit relative `file://./...` references — never absolute host paths.
    if (!rest.startsWith("./")) return null;
    candidate = rest;
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(candidate)) {
    return null;
  }
  const withoutHashQuery = candidate.split(/[?#]/)[0] ?? "";
  let decoded = withoutHashQuery;
  try {
    decoded = decodeURIComponent(withoutHashQuery);
  } catch {
    return null;
  }
  const normalized = decoded.replace(/^\.\//, "");
  if (!normalized || normalized.startsWith("/") || normalized.includes("\0") || normalized.includes("\\")) {
    return null;
  }
  if (normalized.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) {
    return null;
  }
  return normalized;
}

const CJK_BOLD_RE = /^\*\*((?:[(（【《「『“‘][^\n*`]+|[^\n*`]+[。，！？；：、）】》」』”’…]))\*\*(?=(?:[^\s*]|$))/;

const markedInstance = new Marked({
  gfm: true,
  breaks: true,
  extensions: [
    {
      name: "cjkStrong",
      level: "inline",
      start(src: string) {
        return src.indexOf("**");
      },
      tokenizer(src: string) {
        const match = CJK_BOLD_RE.exec(src);
        if (!match) return undefined;
        const inner = match[1]!;
        if (!inner.trim() || inner.startsWith(" ") || inner.endsWith(" ")) return undefined;
        return {
          type: "strong",
          raw: match[0],
          text: inner,
          tokens: this.lexer.inlineTokens(inner),
        };
      },
    },
  ],
  renderer: {
    code({ text, lang }: Tokens.Code) {
      const normalizedLang = (lang ?? "").trim().toLowerCase().split(/\s+/)[0] ?? "";
      const highlighted =
        normalizedLang && hljs.getLanguage(normalizedLang)
          ? hljs.highlight(text, { language: normalizedLang, ignoreIllegals: true }).value
          : escapeHtml(text);
      const label = escapeHtml(normalizedLang || "text");
      return `<div class="pipi-code-block"><div class="pipi-code-header"><span>${label}</span><button type="button" class="pipi-code-copy" data-copy-code="1">复制</button></div><pre><code class="hljs">${highlighted}</code></pre></div>`;
    },
    link({ href, title, tokens }: Tokens.Link) {
      const safeHref = (href ?? "").trim();
      const text = this.parser.parseInline(tokens);
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
      if (safeHref.startsWith("//")) {
        return text;
      }
      if (/^https?:\/\//i.test(safeHref)) {
        return `<a href="${escapeHtml(safeHref)}" target="_blank" rel="noopener noreferrer"${titleAttr}>${text}</a>`;
      }
      const wsPath = normalizeWorkspaceLinkPath(safeHref);
      if (wsPath) {
        if (/^file:\/\//i.test(safeHref)) {
          // Strip raw file:// href while keeping the sanitized workspace-relative target attribute.
          return `<a role="button" tabindex="0" data-workspace-path="${escapeHtml(wsPath)}"${titleAttr}>${text}</a>`;
        }
        return `<a href="${escapeHtml(safeHref)}" data-workspace-path="${escapeHtml(wsPath)}"${titleAttr}>${text}</a>`;
      }
      return `<a href="${escapeHtml(safeHref)}"${titleAttr}>${text}</a>`;
    },
  },
});

/** Render Markdown to strictly sanitized HTML (zero XSS via DOMPurify). */
export function renderSafeMarkdown(markdown: string): string {
  ensureDomPurifyHooks();
  const rawHtml = markedInstance.parse(markdown, { async: false }) as string;
  return DOMPurify.sanitize(rawHtml, {
    USE_PROFILES: { html: true },
    ADD_ATTR: ["target", "rel", "data-copy-code", "data-workspace-path", "tabindex", "role"],
    FORBID_TAGS: ["script", "style", "iframe", "object", "embed", "form"],
    FORBID_ATTR: ["onerror", "onload", "onclick", "onmouseover", "onfocus"],
  });
}
