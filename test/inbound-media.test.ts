import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseInboundMessage } from "../src/dingtalk/inbound-media.js";
import { resolveInboundAttachments } from "../src/runtime/inbound-images.js";
import { sniffImageMimeType } from "../src/shared/image-prepare.js";
import { useTempDirs } from "./helpers/fixtures.js";

/**
 * spec 049: the 2026-08-30 incident's root cause lived entirely in the message-shape branching
 * this file tests. Two of the cases below (`richText` interleaving and the `picture` synthetic
 * marker) are exactly the two failure modes that produced "没有收到图片" for a real user —
 * `richText` silently dropped its image with no warning at all, `picture` was rejected outright
 * as an "empty message".
 */
describe("parseInboundMessage", () => {
	it("returns plain text unchanged with no image credentials", () => {
		expect(parseInboundMessage({ text: { content: "  hello  " } })).toEqual({
			text: "hello",
			downloadCodes: [],
		});
	});

	it("synthesizes markers for picture, audio ASR/download, file, and repliedMsg payloads", () => {
		// Mutation check: revert the synthetic-marker branch and this becomes { text: "",
		// downloadCodes: [...] } — the transport then drops the whole message as "empty".
		expect(parseInboundMessage({ msgtype: "picture", content: { downloadCode: "code-1" } })).toEqual({
			text: "[图片1]",
			downloadCodes: ["code-1"],
		});
		expect(parseInboundMessage({ msgtype: "audio", content: { recognition: "  帮我跑一下测试  " } })).toEqual({
			text: "[语音转写] 帮我跑一下测试",
			downloadCodes: [],
		});
		expect(parseInboundMessage({ msgtype: "audio", content: { downloadCode: "aud-1" } })).toEqual({
			text: "[文件1]",
			downloadCodes: [],
			files: [{ downloadCode: "aud-1", fileName: "voice.amr" }],
		});
		expect(
			parseInboundMessage({
				msgtype: "file",
				content: { downloadCode: "file-1", fileName: "spec.pdf" },
				repliedMsg: { content: { text: "先看这份需求" } },
			}),
		).toEqual({
			text: "[引用消息：先看这份需求]\n[文件1]",
			downloadCodes: [],
			files: [{ downloadCode: "file-1", fileName: "spec.pdf" }],
		});
		const quoteAtLimit = "a".repeat(1_000);
		expect(
			parseInboundMessage({
				text: {
					content: "收到",
					repliedMsg: { senderNick: "张三", senderStaffId: "staff_zs", content: { text: quoteAtLimit } },
				},
			}).text,
		).toBe(`[引用消息（张三，userId=staff_zs）：${quoteAtLimit}]\n收到`);
		expect(
			parseInboundMessage({
				text: {
					content: "收到",
					repliedMsg: { senderNick: "张三", content: { text: `${quoteAtLimit}xyz` } },
				},
			}).text,
		).toBe(`[引用消息（张三）：${quoteAtLimit}…]\n收到`);
		expect(
			parseInboundMessage({
				text: {
					content: "收到",
					repliedMsg: { senderStaffId: "staff_zs", senderId: "$:LWCP_v1:$opaque", content: { text: "测试" } },
				},
			}).text,
		).toBe("[引用消息（userId=staff_zs）：测试]\n收到");
		// Spec 078: quoting the bot's own message marks it as 机器人自己 even when card content is omitted.
		expect(
			parseInboundMessage({
				chatbotUserId: "$:LWCP_v1:$bot",
				text: {
					content: "@张三 看一下",
					repliedMsg: { senderId: "$:LWCP_v1:$bot", content: { text: "预发告警" } },
				},
			}).text,
		).toBe("[引用消息（机器人自己）：预发告警]\n@张三 看一下");
		expect(
			parseInboundMessage({
				chatbotUserId: "$:LWCP_v1:$bot",
				text: {
					content: "@张三 看一下这张卡",
					repliedMsg: { senderId: "$:LWCP_v1:$bot", msgType: "unknownMsgType", content: {} },
				},
			}).text,
		).toBe("[引用消息（机器人自己）：<非文本或卡片消息>]\n@张三 看一下这张卡");
	});

	it("interleaves text and image markers in richText payload order", () => {
		expect(
			parseInboundMessage({ content: { richText: [{ downloadCode: "code-1" }, { downloadCode: "code-2" }] } }),
		).toEqual({ text: "[图片1][图片2]", downloadCodes: ["code-1", "code-2"] });
		// Mutation check: append every marker after the joined text instead of interleaving, and
		// this collapses to "before after[图片1][图片2]" — the marker no longer sits where the
		// image the user is referring to ("this picture") was actually placed in the message.
		expect(
			parseInboundMessage({
				content: {
					richText: [
						{ text: "before " },
						{ downloadCode: "code-1" },
						{ text: " after " },
						{ downloadCode: "code-2" },
					],
				},
			}),
		).toEqual({
			text: "before [图片1] after [图片2]",
			downloadCodes: ["code-1", "code-2"],
		});
	});

	it("drops a message with neither text nor image credentials", () => {
		// This is the one case the transport must still warn-and-discard — it must not regress
		// into a synthetic marker the way `picture`/`richText`-with-images legitimately do.
		expect(parseInboundMessage({ msgtype: "unknown" })).toEqual({ text: "", downloadCodes: [] });
		// A picture without its download credential is no exception.
		expect(parseInboundMessage({ msgtype: "picture", content: {} })).toEqual({ text: "", downloadCodes: [] });
		expect(parseInboundMessage({ content: { richText: [{ text: "" }] } })).toEqual({ text: "", downloadCodes: [] });
	});

	it("prefers text.content over a richText/picture fallback when both are present", () => {
		expect(
			parseInboundMessage({
				text: { content: "actual text" },
				content: { downloadCode: "code-1" },
			}),
		).toEqual({ text: "actual text", downloadCodes: [] });
	});
});

describe("sniffImageMimeType", () => {
	it("recognizes JPEG, PNG, GIF, and WebP by magic bytes", () => {
		expect(sniffImageMimeType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
		expect(sniffImageMimeType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe("image/png");
		expect(sniffImageMimeType(Buffer.from("GIF89a"))).toBe("image/gif");
		expect(
			sniffImageMimeType(Buffer.concat([Buffer.from("RIFF"), Buffer.from([0, 0, 0, 0]), Buffer.from("WEBP")])),
		).toBe("image/webp");
	});

	it("trusts magic bytes, never a claimed content type — an arbitrary file is not sniffed as an image", () => {
		// This is the D8 guard: DingTalk's CDN Content-Type is never consulted by this function
		// at all, so there is nothing for a mislabeled or hostile upload to spoof.
		expect(sniffImageMimeType(Buffer.from("<html><body>not an image</body></html>"))).toBeNull();
		expect(sniffImageMimeType(Buffer.from([]))).toBeNull();
	});
});

describe("short image signatures", () => {
	it("does not misidentify a short buffer as a match", () => {
		expect(sniffImageMimeType(Buffer.from([0xff, 0xd8]))).toBeNull();
		expect(sniffImageMimeType(Buffer.from("GIF8"))).toBeNull();
	});
});

describe("resolveInboundAttachments", () => {
	const tempDir = useTempDirs();

	// Failure mode: files persisted in one batch shared a millisecond-stamped name and overwrote one
	// another while the model was told every one of them had been saved.
	it("keeps every same-named file of one message under its own path", async () => {
		const deskDir = tempDir();
		const attachments = Array.from({ length: 24 }, (_, i) => ({
			kind: "file" as const,
			index: i + 1,
			fileName: "report.txt",
			data: Buffer.from(`content ${i}`),
		}));
		const text = attachments.map((a) => `[文件${a.index}]`).join(" ");
		const { text: settled } = await resolveInboundAttachments({ deskDir, channelId: "c", text, attachments });
		expect(readdirSync(join(deskDir, "inbox"))).toHaveLength(24);
		expect(new Set(settled.match(/已保存到 \S+/g)).size).toBe(24);
	});
});
