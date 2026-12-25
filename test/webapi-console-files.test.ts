import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_SECURITY_CONFIG } from "../src/security/config.js";
import { resolveDeskRawFile } from "../src/webapi/console/files.js";
import { buildMediaResponseHeaders, WebApiMediaStore } from "../src/webapi/console/media-store.js";
import { useTempDirs } from "./helpers/fixtures.js";

describe("Web Console media store and safe raw file / Markdown serve", () => {
	const tempDir = useTempDirs("pipiclaw-web-files-");

	it("persists attachments, prunes oldest past cap, and downgrades active HTML/SVG headers", async () => {
		const stateDir = join(tempDir(), "state");
		const store = await WebApiMediaStore.open(stateDir, { maxFiles: 2, maxTotalBytes: 1024 });

		const first = await store.saveBuffer({
			data: Buffer.from("png-bytes"),
			conversationId: "conv_1",
			owner: "alice",
			kind: "image",
			fileName: "shot.png",
		});
		const second = await store.saveBuffer({
			data: Buffer.from("<svg onload='alert(1)'></svg>"),
			conversationId: "conv_1",
			owner: "alice",
			kind: "image",
			fileName: "evil.svg",
		});
		const svgHeaders = buildMediaResponseHeaders(second, false);
		expect(svgHeaders["content-type"]).toBe("text/plain; charset=utf-8");
		expect(svgHeaders["x-content-type-options"]).toBe("nosniff");
		expect(svgHeaders["content-security-policy"]).toBe("default-src 'none'; sandbox");

		// Saving a 3rd item prunes the 1st item
		const third = await store.saveBuffer({
			data: Buffer.from("# Report"),
			conversationId: "conv_2",
			owner: "bob",
			kind: "file",
			fileName: "report.md",
		});
		expect(store.getMeta(first.id)).toBeUndefined();
		expect(store.getMeta(second.id)?.owner).toBe("alice");
		expect(store.getMeta(third.id)?.mimeType).toBe("text/markdown; charset=utf-8");

		// Reload from disk preserves remaining index
		const reopened = await WebApiMediaStore.open(stateDir, { maxFiles: 2, maxTotalBytes: 1024 });
		expect(reopened.getMeta(first.id)).toBeUndefined();
		expect(reopened.getMeta(third.id)?.sha256).toBe(third.sha256);
	});

	it("serves .md with text/markdown + sandbox CSP, downgrades .html/.svg, and blocks traversal/symlinks/secrets", async () => {
		const root = tempDir();
		const appHomeDir = join(root, "home");
		const workspaceDir = join(appHomeDir, "workspace");
		const deskDir = join(workspaceDir, "desk-default");
		const outsideDir = join(root, "outside");
		mkdirSync(join(deskDir, "docs"), { recursive: true });
		mkdirSync(outsideDir, { recursive: true });

		writeFileSync(join(deskDir, "docs", "guide.md"), "# Hello\n\nBody.");
		writeFileSync(join(deskDir, "docs", "page.html"), "<script>alert(1)</script>");
		writeFileSync(join(deskDir, "docs", "icon.svg"), "<svg></svg>");
		writeFileSync(join(outsideDir, "secret.txt"), "top-secret");
		symlinkSync(join(outsideDir, "secret.txt"), join(deskDir, "docs", "escape.txt"));
		writeFileSync(join(appHomeDir, "config.jsonc"), "{}\n");
		symlinkSync(join(appHomeDir, "config.jsonc"), join(deskDir, "docs", "config-link.jsonc"));

		const deskPaths = { deskDir, cwd: deskDir, workspaceDir, appHomeDir };

		// Valid .md
		const mdRes = await resolveDeskRawFile({
			deskPaths,
			scope: "cwd",
			wildcardPath: "docs/guide.md",
			download: false,
			securityConfig: DEFAULT_SECURITY_CONFIG,
		});
		expect(mdRes.kind).toBe("ok");
		if (mdRes.kind === "ok") {
			expect(mdRes.headers["content-type"]).toBe("text/markdown; charset=utf-8");
			expect(mdRes.headers["content-security-policy"]).toBe("default-src 'none'; sandbox");
			expect(mdRes.headers["x-content-type-options"]).toBe("nosniff");
		}

		// Active HTML & SVG downgraded to text/plain + sandbox CSP
		for (const activeFile of ["docs/page.html", "docs/icon.svg"]) {
			const activeRes = await resolveDeskRawFile({
				deskPaths,
				scope: "cwd",
				wildcardPath: activeFile,
				download: false,
				securityConfig: DEFAULT_SECURITY_CONFIG,
			});
			expect(activeRes.kind).toBe("ok");
			if (activeRes.kind === "ok") {
				expect(activeRes.headers["content-type"]).toBe("text/plain; charset=utf-8");
				expect(activeRes.headers["content-security-policy"]).toBe("default-src 'none'; sandbox");
			}
		}

		// Traversal rejected
		const trav = await resolveDeskRawFile({
			deskPaths,
			scope: "cwd",
			wildcardPath: "../../config.jsonc",
			download: false,
			securityConfig: DEFAULT_SECURITY_CONFIG,
		});
		expect(trav.kind).toBe("bad_request");

		// Symlink escape outside desk root rejected and audited
		const audited: unknown[] = [];
		const symEsc = await resolveDeskRawFile({
			deskPaths,
			scope: "cwd",
			wildcardPath: "docs/escape.txt",
			download: false,
			securityConfig: DEFAULT_SECURITY_CONFIG,
			audit: (e) => audited.push(e),
		});
		expect(symEsc.kind).toBe("forbidden");
		expect(audited.length).toBe(1);

		// Path guard blocks config.jsonc even if desk cwd is appHomeDir
		const cfgRead = await resolveDeskRawFile({
			deskPaths: { deskDir, cwd: appHomeDir, workspaceDir, appHomeDir },
			scope: "cwd",
			wildcardPath: "config.jsonc",
			download: false,
			securityConfig: DEFAULT_SECURITY_CONFIG,
		});
		expect(cfgRead.kind).toBe("forbidden");
	});
});
