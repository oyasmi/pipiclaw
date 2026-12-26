import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, it } from "vitest";
import { extractAnchors, findUnanchored } from "../src/memory/anchors.js";
import {
	buildJournalBlocksForBootstrap,
	buildMemoryIndexForBootstrap,
	clipJournalTailForBootstrap,
	clipWorkspaceMemoryForBootstrap,
} from "../src/memory/index-budget.js";
import { renderMemoryBootstrap } from "../src/memory/render.js";
import type { MemoryEntry } from "../src/memory/store.js";
import { sanitizeMessagesForMemory, stripInjectedMemoryContext } from "../src/memory/transcript.js";
import { DEFAULT_WORKSPACE_MEMORY } from "../src/memory/workspace-template.js";
import { countPromptUnits } from "../src/shared/prompt-units.js";

describe("reflection identifier anchors", () => {
	it("extracts composite identifiers without treating dates, decimal ratios or bare acronyms as anchors", () => {
		const text = [
			"https://example.com/home/tool.ts?q=1.2.3、https://a.test/x（备注）",
			"在/abs/path下, ~/x/y；$HOME/x/z 配置在src/a/b.ts里. src/a/b.ts",
			"f1ab23c ｖ22.19 v22.19 1.2.3 localhost:8787 example.test:9000 127.0.0.1:8080",
			"端口 15432 端口：9999 port=8080 port 443 ＣＩ/CD 2026-11-26 0.85 15px/1.75 10/100.5 deadbeef 中文/英文",
		].join("\n");
		expect(extractAnchors(text)).toEqual([
			"https://example.com/home/tool.ts?q=1.2.3",
			"https://a.test/x",
			"/abs/path",
			"~/x/y",
			"$HOME/x/z",
			"src/a/b.ts",
			"f1ab23c",
			"v22.19",
			"1.2.3",
			"localhost:8787",
			"example.test:9000",
			"127.0.0.1:8080",
			"15432",
			"9999",
			"8080",
			"443",
		]);
		expect(
			findUnanchored(
				[
					"$HOME/x/y",
					"~/x/y",
					"/home/operator/x/z",
					"https://example.com/docs/",
					"ed25519",
					"v22.19",
					"src/system/File.ts",
				],
				"/home/operator/x/y and $HOME/x/z are covered, see https://example.com/docs, Ed25519, Node 22.19, src/system/file.ts",
				"/home/operator",
			),
		).toEqual(["src/system/File.ts"]);
	});
});

describe("stripInjectedMemoryContext", () => {
	it("removes every injected wrapper block and unwraps user_message", () => {
		const injectedBlocks = [
			{
				tag: "runtime_context",
				body: "Relevant context for this turn:\n[channel-memory/Constraints]\n- Keep prod online.",
			},
			{ tag: "runtime_turn_context", body: "Relevant context for this turn only." },
			{ tag: "durable_memory_snapshot", body: "[Channel MEMORY.md]\n- Something durable." },
			{ tag: "task_agenda", body: "- Finish the migration." },
		];
		for (const { tag, body } of injectedBlocks) {
			const raw = [`<${tag}>`, body, `</${tag}>`, "", "<user_message>", "重启一下服务", "</user_message>"].join(
				"\n",
			);
			expect(stripInjectedMemoryContext(raw)).toBe("重启一下服务");
		}
	});

	it("strips the memory bootstrap the renderer really produces, and still unwraps the user message", () => {
		const bootstrap = renderMemoryBootstrap({
			workspaceMemory: "- 用户偏好：保持简单。",
			memoryIndex: "- [deploy-steps](deploy-steps.md) — 发布流程",
			journal: { date: "2026-09-06", text: "定了先修验收关闭。" },
		});
		const raw = [bootstrap, "", "<user_message>", "重启一下服务", "</user_message>"].join("\n");
		const stripped = stripInjectedMemoryContext(raw);
		expect(stripped).toBe("重启一下服务");
		expect(stripped).not.toContain("保持简单");
		expect(stripped).not.toContain("deploy-steps");
		expect(stripped).not.toContain("定了先修验收关闭");
	});
});

describe("sanitizeMessagesForMemory", () => {
	it("sanitizes text parts of multimodal user content", () => {
		const messages: AgentMessage[] = [
			{
				role: "user",
				content: [
					{
						type: "text",
						text: "<runtime_context>\nx\n</runtime_context>\n\n<user_message>\nsee image\n</user_message>",
					},
					{ type: "image", image: "data:..." },
				],
			},
		] as unknown as AgentMessage[];
		const sanitized = sanitizeMessagesForMemory(messages);
		const content = sanitized[0]?.content;
		expect(Array.isArray(content)).toBe(true);
		if (Array.isArray(content)) {
			expect(content[0]).toMatchObject({ type: "text", text: "see image" });
			expect(content[1]).toMatchObject({ type: "image" });
		}
	});

	it("drops tool results and redacts secrets before memory workers see them", () => {
		const messages = [
			{ role: "user", content: "remember api_key=supersecretvalue" },
			{ role: "toolResult", content: [{ type: "text", text: "sk-live-abcdefghijklmnop" }] },
			{ role: "assistant", content: [{ type: "text", text: "Bearer abcdefghijklmnop" }] },
		] as unknown as AgentMessage[];
		const serialized = JSON.stringify(sanitizeMessagesForMemory(messages));
		expect(serialized).not.toContain("supersecretvalue");
		expect(serialized).not.toContain("sk-live");
		expect(serialized).not.toContain("abcdefghijklmnop");
		expect(serialized).toContain("REDACTED_SECRET");
		expect(sanitizeMessagesForMemory(messages).some((message) => message.role === "toolResult")).toBe(false);
	});
});

function entry(name: string, type: MemoryEntry["type"], updated: string, confirmed?: string): MemoryEntry {
	return {
		name,
		description: `${name} ${"detail ".repeat(12)}`,
		body: "",
		type,
		source: "agent",
		created: "2026-01-01",
		updated,
		confirmed,
		malformed: false,
	};
}

describe("index-budget — memory index tiering", () => {
	it("keeps all user/feedback, drops oldest project/reference, adds an omitted line", () => {
		const entries = [
			entry("u1", "user", "2026-01-01"),
			entry("f1", "feedback", "2026-01-01"),
			...Array.from({ length: 15 }, (_, i) =>
				entry(`p${String(i).padStart(2, "0")}`, "project", `2026-${String((i % 12) + 1).padStart(2, "0")}-01`),
			),
		];
		const full = buildMemoryIndexForBootstrap(entries, 10_000);
		expect(full.overBudget).toBe(false);
		expect(full.omittedCount).toBe(0);
		expect(full.includedNames.slice().sort()).toEqual(entries.map((e) => e.name).sort());
		const result = buildMemoryIndexForBootstrap(entries, 200);
		expect(result.overBudget).toBe(true);
		expect(result.includedNames).toContain("u1");
		expect(result.includedNames).toContain("f1");
		expect(result.omittedCount).toBeGreaterThan(0);
		expect(result.text).toMatch(/\[- \d+ more entries omitted; use memory_search\]/);
		expect(result.includedNames).toContain("p11");
		expect(result.includedNames).not.toContain("p00");

		const confirmedEntries = [
			entry("core-old-but-used", "project", "2026-01-01", "2026-12-31"),
			...Array.from({ length: 15 }, (_, i) => entry(`newer-${i}`, "project", "2026-06-01")),
		];
		const confirmedResult = buildMemoryIndexForBootstrap(confirmedEntries, 150);
		expect(confirmedResult.overBudget).toBe(true);
		expect(confirmedResult.includedNames).toContain("core-old-but-used");
	});
});

describe("index-budget — workspace clip", () => {
	it("skips the untouched default workspace MEMORY.md template, keeps whole H2 sections, and flags the omitted tail", () => {
		expect(clipWorkspaceMemoryForBootstrap(DEFAULT_WORKSPACE_MEMORY, 500)).toBe("");
		expect(clipWorkspaceMemoryForBootstrap(DEFAULT_WORKSPACE_MEMORY.replaceAll("\n", "\r\n"), 500)).toBe("");

		const workspace = `# Workspace\n\n${Array.from(
			{ length: 15 },
			(_, i) => `## Section ${i}\n\n${"word ".repeat(40)}`,
		).join("\n\n")}`;
		const clipped = clipWorkspaceMemoryForBootstrap(workspace, 200);
		expect(clipped).toContain("## Section 0");
		expect(clipped).toMatch(/read.*MEMORY\.md/);
		expect(clipped).not.toContain("## Section 14");
		for (const text of [workspace, `${"很长的前言".repeat(850)}\n\n## Rules\nUse pnpm`]) {
			const result = clipWorkspaceMemoryForBootstrap(text, 200);
			expect(countPromptUnits(result)).toBeLessThanOrEqual(200);
			expect(result.length).toBeLessThanOrEqual(4000);
			expect(result).toMatch(/read.*MEMORY\.md/);
		}
	});
});

describe("index-budget — journal tail", () => {
	it("keeps the newest lines and backfills the previous day when today is empty or short", () => {
		const journal = `# 2026-09-04\n\n${Array.from({ length: 60 }, (_, i) => `- 0${i % 10}:00 event ${i}`).join("\n")}`;
		const tail = clipJournalTailForBootstrap(journal, 80);
		expect(tail).toContain("event 59");
		expect(tail).not.toContain("event 0\n");

		const morning = buildJournalBlocksForBootstrap({
			todayDate: "2026-09-05",
			todayText: "",
			previous: { date: "2026-09-04", text: "# 2026-09-04\n- 22:00 wrapped up refactor" },
		});
		expect(morning).toEqual([{ date: "2026-09-04", text: "# 2026-09-04\n- 22:00 wrapped up refactor" }]);

		const shortToday = buildJournalBlocksForBootstrap({
			todayDate: "2026-09-05",
			todayText: "# 2026-09-05\n- 08:10 morning check",
			previous: { date: "2026-09-04", text: "# 2026-09-04\n- 22:00 wrapped up refactor" },
		});
		expect(shortToday.map((b) => b.date)).toEqual(["2026-09-04", "2026-09-05"]);

		const busyToday = buildJournalBlocksForBootstrap({
			todayDate: "2026-09-05",
			todayText: `# 2026-09-05\n${Array.from({ length: 20 }, (_, i) => `- 10:${String(i).padStart(2, "0")} completed long engineering milestone step number ${i} with full details`).join("\n")}`,
			previous: { date: "2026-09-04", text: "# 2026-09-04\n- 22:00 old" },
		});
		expect(busyToday.map((b) => b.date)).toEqual(["2026-09-05"]);
	});
});
