import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { validateHeaderValue } from "node:http";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_SECURITY_CONFIG } from "../src/security/config.js";
import { buildRawFileHeaders, resolveDeskRawFile } from "../src/webapi/console/files.js";
import { buildMediaResponseHeaders, WebApiMediaStore } from "../src/webapi/console/media-store.js";
import type { WebConsolePort } from "../src/webapi/console/port.js";
import type { ResponseRecord } from "../src/webapi/response-record.js";
import { WebApiServer } from "../src/webapi/server.js";
import { WebApiService } from "../src/webapi/service.js";
import { WebApiStore } from "../src/webapi/store.js";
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

		// Internal desk metadata, private conversations, session dirs, and dotenv secrets are blocked
		// on both `desk` and `cwd` scopes, while safe templates remain readable.
		mkdirSync(join(deskDir, "conversations", "dm-1"), { recursive: true });
		mkdirSync(join(deskDir, "tasks", ".sessions"), { recursive: true });
		mkdirSync(join(deskDir, ".memory-work"), { recursive: true });
		writeFileSync(join(deskDir, "desk.json"), '{"channels":{}}');
		writeFileSync(join(deskDir, "conversations", "dm-1", "log.jsonl"), '{"text":"private"}');
		writeFileSync(join(deskDir, "tasks", ".sessions", "s.jsonl"), "{}");
		writeFileSync(join(deskDir, ".memory-work", "tmp.md"), "tmp");
		writeFileSync(join(deskDir, ".env"), "SECRET=1");
		writeFileSync(join(deskDir, ".env.local"), "SECRET=2");
		writeFileSync(join(deskDir, ".env.example"), "SECRET=");

		for (const scope of ["desk", "cwd"] as const) {
			for (const blocked of [
				"desk.json",
				"conversations/dm-1/log.jsonl",
				"tasks/.sessions/s.jsonl",
				".memory-work/tmp.md",
				".env",
				".env.local",
			]) {
				const res = await resolveDeskRawFile({
					deskPaths,
					scope,
					wildcardPath: blocked,
					download: false,
					securityConfig: DEFAULT_SECURITY_CONFIG,
				});
				expect(res.kind, `${scope}:${blocked}`).toBe("forbidden");
			}
		}

		const envExample = await resolveDeskRawFile({
			deskPaths,
			scope: "cwd",
			wildcardPath: ".env.example",
			download: false,
			securityConfig: DEFAULT_SECURITY_CONFIG,
		});
		expect(envExample.kind).toBe("ok");

		// Non-ASCII (CJK) raw file resolves and produces HTTP-valid headers
		const zhName = "交大二附中入学机会评估.md";
		writeFileSync(join(deskDir, "docs", zhName), "# 评估报告\n");
		const zhRes = await resolveDeskRawFile({
			deskPaths,
			scope: "cwd",
			wildcardPath: `docs/${encodeURIComponent(zhName)}`,
			download: false,
			securityConfig: DEFAULT_SECURITY_CONFIG,
		});
		expect(zhRes.kind).toBe("ok");
		if (zhRes.kind === "ok") {
			for (const [k, v] of Object.entries(zhRes.headers)) {
				expect(() => validateHeaderValue(k, v)).not.toThrow();
			}
			expect(zhRes.headers["content-disposition"]).toBe(
				`inline; filename="download.md"; filename*=UTF-8''${encodeURIComponent(zhName)}`,
			);
			expect(decodeURIComponent(zhRes.headers["x-pipiclaw-document-title"]!)).toBe(zhName);
		}
	});

	it("encodes non-ASCII and special-character filenames in Content-Disposition without ERR_INVALID_CHAR", async () => {
		const stateDir = join(tempDir(), "state-unicode");
		const store = await WebApiMediaStore.open(stateDir);

		const cases = [
			{
				fileName: "交大二附中入学机会评估.md",
				expectedFallback: "download.md",
			},
			{
				fileName: "2026年_Q1(草案) 'final'*.pdf",
				expectedFallback: "2026__Q1(__) 'final'*.pdf",
			},
			{
				fileName: 'a"b\\c;d\r\n\t\x00.txt',
				expectedFallback: "a_b_c_d____.txt",
			},
			{
				fileName: "报告🎉",
				expectedFallback: "download",
			},
		];

		for (const c of cases) {
			const meta = await store.saveBuffer({
				data: Buffer.from("content"),
				conversationId: "conv_unicode",
				owner: "local",
				kind: "file",
				fileName: c.fileName,
			});
			for (const download of [false, true]) {
				const mediaHeaders = buildMediaResponseHeaders(meta, download);
				const rawHeaders = buildRawFileHeaders(c.fileName, download);
				for (const headers of [mediaHeaders, rawHeaders]) {
					for (const [k, v] of Object.entries(headers)) {
						expect(() => validateHeaderValue(k, v), `${c.fileName} -> ${k}`).not.toThrow();
					}
					expect(headers["content-disposition"]).toContain(`filename="${c.expectedFallback}"; filename*=UTF-8''`);
					const match = /filename\*=UTF-8''(.+)$/.exec(headers["content-disposition"]!);
					expect(match).not.toBeNull();
					expect(match![1]).not.toMatch(/['()*]/);
					expect(decodeURIComponent(match![1]!)).toBe(headers === mediaHeaders ? meta.fileName : c.fileName);
				}
			}
		}

		// Unpaired UTF-16 surrogate must not throw URIError or ERR_INVALID_CHAR
		const surrogateHeaders = buildRawFileHeaders("bad-\uD800.txt", true);
		for (const [k, v] of Object.entries(surrogateHeaders)) {
			expect(() => validateHeaderValue(k, v)).not.toThrow();
		}
	});

	it("prunes only unreferenced media for the rewound conversation on POST /rewind", async () => {
		const stateDir = join(tempDir(), "state-rewind-media");
		const store = await WebApiStore.open(stateDir);
		const mediaStore = await WebApiMediaStore.open(stateDir);
		const service = new WebApiService({ store, mediaStore });
		const consolePort = {
			getTurnPhase: () => "idle" as const,
			resolveChannelDesk: () => ({ desk: "default", deskDir: stateDir, cwd: stateDir }),
			rewindChannelSession: async () => ({ sessionId: "sess_rewound" }),
		} as unknown as WebConsolePort;
		const app = await WebApiServer.build("tcp", {
			config: { socket: false, tcp: { host: "127.0.0.1", port: 8787, loopback: true }, keys: [] },
			service,
			mediaStore,
			consolePort,
			socketPath: join(stateDir, "api.sock"),
			audit: () => undefined,
		});

		try {
			const conv = await store.createConversation("local", { title: "Media rewind" });
			const otherConv = await store.createConversation("local", { title: "Other" });

			const keptInputImg = await mediaStore.saveBuffer({
				data: Buffer.from("img-1"),
				conversationId: conv.id,
				owner: "local",
				kind: "image",
				fileName: "kept-input.png",
			});
			const keptAttachment = await mediaStore.saveBuffer({
				data: Buffer.from("att-1"),
				conversationId: conv.id,
				owner: "local",
				kind: "file",
				fileName: "kept-att.txt",
			});
			const keptTextRef = await mediaStore.saveBuffer({
				data: Buffer.from("txt-1"),
				conversationId: conv.id,
				owner: "local",
				kind: "image",
				fileName: "kept-text.png",
			});
			const orphanedMedia = await mediaStore.saveBuffer({
				data: Buffer.from("orphan-2"),
				conversationId: conv.id,
				owner: "local",
				kind: "image",
				fileName: "orphan.png",
			});
			const otherConvMedia = await mediaStore.saveBuffer({
				data: Buffer.from("other"),
				conversationId: otherConv.id,
				owner: "local",
				kind: "file",
				fileName: "other.txt",
			});

			const turn1: ResponseRecord = {
				id: "resp_turn1",
				created_at: 1000,
				completed_at: 1001,
				status: "completed",
				owner: "local",
				conversation_id: conv.id,
				previous_response_id: null,
				input_items: [
					{
						id: "msg_u1",
						type: "message",
						role: "user",
						content: [
							{ type: "input_text", text: "Turn 1" },
							{ type: "input_image", image_url: `/v1/console/media/${keptInputImg.id}`, detail: "auto" },
						],
					},
				],
				output: [
					{
						type: "message",
						id: "msg_1",
						status: "completed",
						role: "assistant",
						content: [
							{ type: "output_text", text: `See ![img](/v1/console/media/${keptTextRef.id})`, annotations: [] },
						],
					},
					{
						type: "message",
						id: "msg_1_att",
						status: "completed",
						role: "assistant",
						content: [{ type: "output_text", text: "file", annotations: [] }],
						pipiclaw_attachment: {
							id: keptAttachment.id,
							fileName: keptAttachment.fileName,
							kind: keptAttachment.kind,
							mimeType: keptAttachment.mimeType,
							bytes: keptAttachment.bytes,
							url: `/v1/console/media/${keptAttachment.id}`,
						},
					} as unknown as ResponseRecord["output"][number],
				],
				error: null,
				incomplete_details: null,
				usage: null,
				metadata: null,
				background: false,
				store: true,
			};
			const turn2: ResponseRecord = {
				...turn1,
				id: "resp_turn2",
				created_at: 2000,
				completed_at: 2001,
				previous_response_id: turn1.id,
				input_items: [
					{
						id: "msg_u2",
						type: "message",
						role: "user",
						content: [
							{ type: "input_text", text: "Turn 2 to rewind" },
							{ type: "input_image", image_url: `/v1/console/media/${orphanedMedia.id}`, detail: "auto" },
						],
					},
				],
				output: [
					{
						type: "message",
						id: "msg_2",
						status: "completed",
						role: "assistant",
						content: [{ type: "output_text", text: "Rewound reply", annotations: [] }],
					},
				],
			};
			await store.replaceConversationResponses(conv.id, [turn1, turn2]);

			const res = await app.inject({
				method: "POST",
				url: `/v1/console/conversations/${conv.id}/rewind`,
				headers: { host: "127.0.0.1:8787", "content-type": "application/json" },
				payload: { responseId: turn2.id },
			});
			expect(res.statusCode).toBe(200);
			expect(res.json()).toMatchObject({ keptResponseCount: 1, removedResponseCount: 1 });

			// All media referenced by kept turn 1 and unrelated conversations survive; turn 2 orphan is pruned.
			expect(mediaStore.getMeta(keptInputImg.id)).toBeDefined();
			expect(mediaStore.getMeta(keptAttachment.id)).toBeDefined();
			expect(mediaStore.getMeta(keptTextRef.id)).toBeDefined();
			expect(mediaStore.getMeta(otherConvMedia.id)).toBeDefined();
			expect(mediaStore.getMeta(orphanedMedia.id)).toBeUndefined();
			expect(existsSync(mediaStore.resolveFilePath(orphanedMedia))).toBe(false);
		} finally {
			await app.close();
			await store.close();
		}
	});
});
