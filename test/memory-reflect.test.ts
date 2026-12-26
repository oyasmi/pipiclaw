import { afterEach, describe, expect, it, vi } from "vitest";
import { testModelRequests } from "./helpers/model-requests.js";

vi.mock("../src/memory/sidecar-worker.js", () => ({
	runSidecarTask: vi.fn(),
	runRetriedSidecarTask: vi.fn(),
	SidecarParseError: class SidecarParseError extends Error {},
}));

import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import * as journal from "../src/memory/journal.js";
import { runReflect } from "../src/memory/reflect.js";
import { reviewLogEntryFor } from "../src/memory/review-log.js";
import { runRetriedSidecarTask } from "../src/memory/sidecar-worker.js";
import {
	applyMemoryOps,
	clearMemoryStoreCache,
	getMemoryDir,
	getMemoryEntryPath,
	isDescriptionTombstoned,
	listMemoryEntries,
	serializeMemoryEntry,
} from "../src/memory/store.js";
import { digestTaskArchives } from "../src/memory/task-archive-digest.js";
import { createMemorySaveTool } from "../src/tools/memory-manage.js";
import { useTempDirs } from "./helpers/fixtures.js";

const createTempDir = useTempDirs("pipiclaw-reflect-");
const fakeModel = { id: "test" } as never;
const resolveApiKey = async () => "key";

function scripted(json: Record<string, unknown>) {
	vi.mocked(runRetriedSidecarTask).mockImplementation(async (task) => {
		const text = JSON.stringify(json);
		return { rawText: text, output: task.parse(text) } as never;
	});
}

const meaningfulMessages = [
	{ role: "user", content: "记住：部署窗口是周四晚上" },
	{ role: "assistant", content: [{ type: "text", text: "好的，已经记录。" }] },
] as never[];

async function run(deskDir: string, workspaceDir = deskDir, today = "2026-09-04") {
	return runReflect({
		deskDir,
		workspaceDir,
		model: fakeModel,
		modelRequests: testModelRequests(resolveApiKey),
		messages: meaningfulMessages,
		today,
	});
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.clearAllMocks();
});

describe("reflect — skip conditions", () => {
	it("skips (no LLM call) when the window has no meaningful exchange", async () => {
		const deskDir = createTempDir();
		scripted({ journal: [], ops: [], discarded: [] });
		const result = await runReflect({
			deskDir,
			workspaceDir: deskDir,
			model: fakeModel,
			modelRequests: testModelRequests(resolveApiKey),
			messages: [{ role: "user", content: "" }] as never[],
		});
		expect(result.skipped).toBe(true);
		expect(runRetriedSidecarTask).not.toHaveBeenCalled();
		// A closed outgoing session cannot wait for an answer: preserve the user's fact.
		const closed = await runReflect({
			deskDir,
			workspaceDir: deskDir,
			model: fakeModel,
			modelRequests: testModelRequests(resolveApiKey),
			messages: [{ role: "user", content: "Remember the release window", timestamp: 1 }] as never[],
			sourceClosed: true,
		});
		expect(closed.skipped).toBe(false);
		expect(runRetriedSidecarTask).toHaveBeenCalledOnce();
	});
});

describe("reflect — write tier (D6)", () => {
	it("checks add and update identifiers against the original reflection inputs", async () => {
		// Catches synthesized paths persisting as durable facts and a rejected add permitting a deletion.
		const deskDir = createTempDir();
		await applyMemoryOps(deskDir, [
			{ op: "add", name: "keep", type: "project", source: "agent", description: "Existing fact" },
			{
				op: "add",
				name: "rules",
				type: "reference",
				source: "agent",
				description: "Release runbook",
				details: "Old documentation is in docs/release/runbook.md.",
			},
		]);
		const write = { durability: "stable", confidence: 0.97, necessity: "high" };
		const toolPath = `${homedir()}/pipiclaw/config.json`;
		scripted({
			journal: [],
			ops: [
				{ ...write, op: "add", name: "invented", description: "Use /opt/never-seen/config.yaml" },
				{ ...write, op: "add", name: "from-tool", description: "Config is ~/pipiclaw/config.json" },
				{ ...write, op: "add", name: "dated", description: "Release policy adopted 2026-11-26" },
				{ ...write, op: "update", name: "rules", description: "Read docs/release/runbook.md before a release" },
				{ op: "delete", name: "keep", confidence: 0.97, reason: "replaced" },
			],
			discarded: [],
		});
		const result = await runReflect({
			deskDir,
			workspaceDir: deskDir,
			model: fakeModel,
			modelRequests: testModelRequests(),
			messages: [
				...meaningfulMessages,
				{
					role: "toolResult",
					toolCallId: "lookup",
					toolName: "read",
					content: [{ type: "text", text: `Configuration path: ${toolPath}` }],
					isError: false,
					timestamp: 1,
				},
			],
		});
		expect(result.added).toEqual(["from-tool", "dated"]);
		expect(result.updated).toEqual(["rules"]);
		expect(result.deleted).toEqual([]);
		expect(result.rejected).toContainEqual({
			op: "add",
			name: "invented",
			reason: "unanchored identifier: /opt/never-seen/config.yaml",
		});
		expect((await listMemoryEntries(deskDir)).map(({ name }) => name)).toEqual(
			expect.arrayContaining(["keep", "rules"]),
		);
	});

	it("writes stable high-necessity as durable, downgrades missing durability to probationary, and rejects state", async () => {
		const deskDir = createTempDir();
		scripted({
			journal: [],
			ops: [
				{
					op: "add",
					name: "deploy-window-thursday",
					type: "project",
					description: "Prod deploy window is Thursday evening",
					durability: "stable",
					confidence: 0.95,
					necessity: "high",
					reason: "user stated it",
				},
				{
					op: "add",
					name: "unlabelled-fact",
					type: "project",
					description: "Build uses pnpm workspace",
					confidence: 0.95,
					necessity: "high",
					reason: "missing durability",
				},
				{
					op: "add",
					name: "current-p1-bug",
					type: "project",
					description: "Current HEAD has a P1 regression and is not ready to release",
					durability: "state",
					confidence: 0.99,
					necessity: "high",
					reason: "point-in-time review finding",
				},
			],
			discarded: [],
		});
		const result = await run(deskDir);
		expect(result.added).toEqual(["deploy-window-thursday", "unlabelled-fact"]);
		expect(result.rejected).toContainEqual(
			expect.objectContaining({ op: "add", name: "current-p1-bug", reason: "state belongs in journal" }),
		);
		const entries = new Map((await listMemoryEntries(deskDir)).map((e) => [e.name, e]));
		expect(entries.get("deploy-window-thursday")?.expires).toBeUndefined();
		expect(entries.get("unlabelled-fact")?.expires).toBe("2026-10-04");
		expect(entries.has("current-p1-bug")).toBe(false);

		// An unlabelled update on an existing probationary entry must not silently promote it to permanent.
		scripted({
			journal: [],
			ops: [
				{
					op: "update",
					name: "unlabelled-fact",
					description: "Build uses pnpm workspace v2",
					confidence: 0.95,
					necessity: "high",
					reason: "missing durability on update",
				},
			],
			discarded: [],
		});
		await run(deskDir);
		const afterUpdate = new Map((await listMemoryEntries(deskDir)).map((e) => [e.name, e]));
		expect(afterUpdate.get("unlabelled-fact")?.expires).toBe("2026-10-04");
	});

	it("preserves existing (+) body on update when reflect omits or blanks details, and exposes bodies in prompt", async () => {
		const deskDir = createTempDir();
		await applyMemoryOps(deskDir, [
			{
				op: "add",
				name: "subagent-policy",
				type: "feedback",
				description: "Act as project manager when delegating",
				details: "Always verify worktree diff before reporting done.",
				source: "agent",
			},
		]);
		let capturedPrompt = "";
		vi.mocked(runRetriedSidecarTask).mockImplementationOnce(async (task) => {
			capturedPrompt = task.prompt;
			const text = JSON.stringify({
				journal: [],
				ops: [
					{
						op: "update",
						name: "subagent-policy",
						description: "Act as project manager and verify deliverables",
						details: "",
						durability: "stable",
						confidence: 0.95,
						necessity: "high",
						reason: "tightened wording",
					},
				],
				discarded: [],
			});
			return { rawText: text, output: task.parse(text) } as never;
		});
		const result = await run(deskDir);
		expect(capturedPrompt).toContain("Always verify worktree diff before reporting done.");
		expect(result.updated).toEqual(["subagent-policy"]);
		const [entry] = await listMemoryEntries(deskDir);
		expect(entry.description).toBe("Act as project manager and verify deliverables");
		expect(entry.body).toBe("Always verify worktree diff before reporting done.");
	});

	it("writes a medium-necessity, high-confidence add as probationary with a 30-day deadline", async () => {
		const deskDir = createTempDir();
		scripted({
			journal: [],
			ops: [
				{
					op: "add",
					description: "The team usually deploys on Fridays",
					confidence: 0.92,
					necessity: "medium",
					reason: "mentioned in passing",
				},
			],
			discarded: [],
		});
		const result = await run(deskDir);
		expect(result.added).toHaveLength(1);
		const [entry] = await listMemoryEntries(deskDir);
		expect(entry.expires).toBe("2026-10-04");
	});

	it("rejects an add below the write bar and rejects an update the same way", async () => {
		const deskDir = createTempDir();
		scripted({
			journal: [],
			ops: [
				{ op: "add", description: "weak fact", confidence: 0.5, necessity: "low", reason: "unsure" },
				{ op: "update", name: "ghost", description: "x", confidence: 0.5, necessity: "low", reason: "unsure" },
			],
			discarded: [],
		});
		const result = await run(deskDir);
		expect(result.added).toEqual([]);
		expect(result.rejected.length).toBeGreaterThanOrEqual(1);
	});

	it("only lets add reach probationary tier — a medium-confidence update is rejected outright", async () => {
		const deskDir = createTempDir();
		await applyMemoryOps(deskDir, [{ op: "add", name: "x", description: "old", source: "agent" }]);
		scripted({
			journal: [],
			ops: [
				{ op: "update", name: "x", description: "new", confidence: 0.92, necessity: "medium", reason: "update" },
			],
			discarded: [],
		});
		const result = await run(deskDir);
		expect(result.updated).toEqual([]);
		expect(result.rejected).toHaveLength(1);
	});
});

describe("reflect — per-run caps", () => {
	it("caps additions and defers deletions when replacement writes are rejected", async () => {
		const deskDir = createTempDir();
		await applyMemoryOps(
			deskDir,
			Array.from({ length: 5 }, (_, i) => ({
				op: "add" as const,
				name: `d${i}`,
				description: `old fact ${i}`,
				source: "agent" as const,
			})),
		);
		const ops = [
			...Array.from({ length: 10 }, (_, i) => ({
				op: "add",
				description: `fresh distinct fact number ${i} about the project`,
				durability: "stable",
				confidence: 0.95,
				necessity: "high",
				reason: "r",
			})),
			...Array.from({ length: 5 }, (_, i) => ({ op: "delete", name: `d${i}`, confidence: 0.9, reason: "obsolete" })),
		];
		scripted({ journal: [], ops, discarded: [] });
		const result = await run(deskDir);
		expect(result.added).toHaveLength(8);
		expect(result.deleted).toHaveLength(0);
		expect((await listMemoryEntries(deskDir)).filter((entry) => entry.name.startsWith("d"))).toHaveLength(5);
		// An independent deletion pass still observes the ordinary cap of 3.
		scripted({ journal: [], ops: ops.filter((op) => op.op === "delete") });
		expect((await run(deskDir)).deleted).toHaveLength(3);
		expect(result.rejected.length).toBeGreaterThanOrEqual(4);
	});

	it("relaxes the delete cap to 8 in condense mode", async () => {
		const deskDir = createTempDir();
		// Seed 16 long entries directly so the index exceeds its 1,400-unit budget without 150 locked rewrites.
		await mkdir(getMemoryDir(deskDir), { recursive: true });
		await Promise.all(
			Array.from({ length: 16 }, (_, i) =>
				writeFile(
					getMemoryEntryPath(deskDir, `bulk-${i}`),
					serializeMemoryEntry({
						name: `bulk-${i}`,
						type: "project",
						description:
							`Bulk seeded fact number ${i} ${"extra durable context words detailing service rollout ownership verification notes ".repeat(10)}`.trim(),
						body: "",
						source: "agent",
						created: "2026-09-01",
						updated: "2026-09-01",
						malformed: false,
					}),
					"utf-8",
				),
			),
		);
		clearMemoryStoreCache();
		const ops = Array.from({ length: 8 }, (_, i) => ({
			op: "delete",
			name: `bulk-${i}`,
			confidence: 0.9,
			reason: "condensed away",
		}));
		scripted({ journal: [], ops, discarded: [] });
		const result = await run(deskDir);
		expect(result.condensed).toBe(true);
		expect(result.deleted).toHaveLength(8);
	});
});

describe("reflect — recovery and safe deletion", () => {
	it("retries a partially written reflection without duplicating identical content or losing distinct details", async () => {
		// Mutation 2026-10-31: removing background exact dedupe leaves two files after retry.
		const deskDir = createTempDir();
		const op = {
			op: "add",
			name: "deploy",
			description: "Thursday release window",
			details: "Keep the rollback owner",
			confidence: 0.99,
			necessity: "high",
		};
		scripted({ journal: ["01:00 deployment agreed"], ops: [op] });
		const fault = vi.spyOn(journal, "appendJournalEntries").mockRejectedValueOnce(new Error("journal unavailable"));
		await expect(run(deskDir)).rejects.toThrow("journal unavailable");
		expect(await listMemoryEntries(deskDir)).toHaveLength(1);
		fault.mockRestore();
		await run(deskDir);
		expect(await listMemoryEntries(deskDir)).toHaveLength(1);
		// A different body is new content, while replaying a user-owned fact grants no touch.
		scripted({ journal: [], ops: [{ ...op, details: "Different rollback evidence" }] });
		await run(deskDir);
		expect((await listMemoryEntries(deskDir)).map((entry) => entry.body)).toEqual([
			"Keep the rollback owner",
			"Different rollback evidence",
		]);
		await applyMemoryOps(deskDir, [{ op: "update", name: "deploy", source: "user", expires: "2026-12-01" }]);
		const before = (await listMemoryEntries(deskDir))[0];
		scripted({ journal: [], ops: [op] });
		await run(deskDir);
		expect((await listMemoryEntries(deskDir))[0]).toEqual(before);
	});

	it("preserves replacement identities through duplication, failures, merges and retries", async () => {
		// 2026-11-08: duplicate-original failed before repair; removing the identity fence fails conflict mode.
		// Mutation 2026-10-31: bypassing the unsafe-write guard deletes the original in secret mode.
		for (const mode of [
			"secret",
			"tombstone",
			"io",
			"conflict",
			"duplicate",
			"merge",
			"reuse-other",
			"update-other",
		]) {
			const deskDir = createTempDir();
			await applyMemoryOps(deskDir, [
				{ op: "add", name: "original", description: "Original constraint", source: "agent" },
			]);
			const replacement = {
				op: "add",
				name: "merged",
				description: "Merged constraint",
				confidence: 0.99,
				necessity: "high",
			};
			const merge = ["merge", "reuse-other", "update-other"].includes(mode);
			if (mode === "reuse-other" || mode === "update-other") {
				await applyMemoryOps(deskDir, [
					{
						op: "add",
						name: "merged",
						description: mode === "reuse-other" ? replacement.description : "Previous summary",
						source: "agent",
					},
				]);
				if (mode === "update-other") replacement.op = "update";
			}
			if (mode === "duplicate") replacement.description = "Original constraint";
			if (mode === "secret") replacement.description = "api_key = abcdef1234567890";
			if (mode === "tombstone")
				await applyMemoryOps(deskDir, [
					{ op: "add", name: "forgotten", description: replacement.description, source: "user" },
					{ op: "delete", name: "forgotten" },
				]);
			if (mode === "io") await mkdir(join(deskDir, "memory", "merged.md"));
			if (mode === "conflict") {
				replacement.op = "update";
				replacement.name = "original";
			}
			scripted({ journal: [], ops: [{ op: "delete", name: "original", confidence: 0.99 }, replacement] });
			if (mode === "io") await expect(run(deskDir)).rejects.toThrow();
			else {
				expect((await run(deskDir)).deleted, mode).toEqual(merge ? ["original"] : []);
				expect((await run(deskDir)).deleted, `${mode} retry`).toEqual([]);
			}
			expect(
				(await listMemoryEntries(deskDir)).some((entry) => entry.name === "original"),
				mode,
			).toBe(!merge);
			if (merge || mode === "duplicate") {
				const description = mode === "duplicate" ? "Original constraint" : replacement.description;
				expect(await isDescriptionTombstoned(deskDir, description), mode).toBe(false);
				expect(await listMemoryEntries(deskDir), mode).toHaveLength(1);
			}
		}
	});
});

describe("reflect — user-source protection", () => {
	it("never deletes a user-saved entry, regardless of confidence", async () => {
		const deskDir = createTempDir();
		await applyMemoryOps(deskDir, [{ op: "add", name: "u", description: "initial agent fact", source: "agent" }]);
		await createMemorySaveTool({
			appHomeDir: deskDir,
			desk: "news",
			deskDir,
			workspaceDir: deskDir,
			channelId: "dingtalk:dm:1",
		}).execute("save", { content: "user fact", replaces: "u" });
		scripted({
			journal: [],
			ops: [{ op: "delete", name: "u", confidence: 0.99, reason: "seems wrong now" }],
			discarded: [],
		});
		const result = await run(deskDir);
		expect(result.deleted).toEqual([]);
		expect(reviewLogEntryFor(result).skipped).toContainEqual(
			expect.objectContaining({ target: "memory", op: "delete", name: "u" }),
		);
		expect((await listMemoryEntries(deskDir)).map((e) => e.name)).toContain("u");
	});

	it("updates a user-saved entry only at confidence >= 0.95 with a user message in the window", async () => {
		const deskDir = createTempDir();
		await applyMemoryOps(deskDir, [{ op: "add", name: "u", description: "user fact", source: "user" }]);
		scripted({
			journal: [],
			ops: [{ op: "update", name: "u", description: "revised", confidence: 0.9, necessity: "high", reason: "r" }],
			discarded: [],
		});
		const rejected = await run(deskDir);
		expect(rejected.updated).toEqual([]);

		scripted({
			journal: [],
			ops: [{ op: "update", name: "u", description: "revised", confidence: 0.97, necessity: "high", reason: "r" }],
			discarded: [],
		});
		const accepted = await run(deskDir);
		expect(accepted.updated).toEqual(["u"]);
	});
});

describe("reflect — name resolution", () => {
	it("downgrades an update naming an unknown entry into an add", async () => {
		const deskDir = createTempDir();
		scripted({
			journal: [],
			ops: [
				{
					op: "update",
					name: "does-not-exist",
					description: "a fact stated as an update",
					confidence: 0.95,
					necessity: "high",
					reason: "r",
				},
			],
			discarded: [],
		});
		const result = await run(deskDir);
		expect(result.updated).toEqual([]);
		expect(result.added).toHaveLength(1);
	});
});

describe("reflect — journal and touch", () => {
	it("appends journal lines and clears expires on touched entries", async () => {
		const deskDir = createTempDir();
		await applyMemoryOps(deskDir, [
			{ op: "add", name: "p", description: "probationary", source: "agent", expires: "2026-10-04" },
		]);
		scripted({
			journal: ["01:12 用户确认周四部署窗口"],
			ops: [{ op: "touch", names: ["p"] }],
			discarded: [],
		});
		const result = await run(deskDir);
		expect(result.journalAppended).toBe(1);
		expect(result.touched).toEqual(["p"]);
		expect((await listMemoryEntries(deskDir))[0].expires).toBeUndefined();
	});
});

describe("reflect — deterministic pre-step", () => {
	it("expires a lapsed probationary entry before the LLM call, without a tombstone", async () => {
		const deskDir = createTempDir();
		await applyMemoryOps(deskDir, [
			{ op: "add", name: "old", description: "stale probation", source: "agent", expires: "2026-09-01" },
		]);
		vi.mocked(runRetriedSidecarTask).mockImplementationOnce(async (task) => {
			expect(await listMemoryEntries(deskDir)).toEqual([]);
			const text = JSON.stringify({ journal: [], ops: [], discarded: [] });
			return { rawText: text, output: task.parse(text) } as never;
		});
		const result = await run(deskDir);
		expect(result.expiredProbation).toEqual(["old"]);
		expect(await listMemoryEntries(deskDir)).toEqual([]);

		// re-adding the same description must not be blocked by a tombstone
		scripted({
			journal: [],
			ops: [
				{ op: "add", description: "stale probation", confidence: 0.95, necessity: "high", reason: "learned again" },
			],
			discarded: [],
		});
		const relearned = await run(deskDir);
		expect(relearned.added).toHaveLength(1);
	});
});

describe("reflect — malformed JSON tolerance", () => {
	it("treats a missing ops/journal field as empty rather than throwing", async () => {
		const deskDir = createTempDir();
		scripted({ discarded: [] });
		const result = await run(deskDir);
		expect(result.skipped).toBe(false);
		expect(result.added).toEqual([]);
		expect(result.journalAppended).toBe(0);
	});
});

describe("task archive digester (B1)", () => {
	const writeArchive = async (
		deskDir: string,
		id: string,
		frontmatter: Record<string, string>,
		body: string,
		logLines: Record<string, unknown>[],
	): Promise<void> => {
		const dir = join(deskDir, "tasks", "archive");
		await mkdir(dir, { recursive: true });
		const fm = Object.entries(frontmatter)
			.map(([k, v]) => `${k}: ${v}`)
			.join("\n");
		await writeFile(join(dir, `${id}.md`), `---\n${fm}\n---\n${body}\n`, "utf-8");
		await writeFile(join(dir, `${id}.jsonl`), `${logLines.map((l) => JSON.stringify(l)).join("\n")}\n`, "utf-8");
	};

	it("skips pre-launch archives, writes deterministic journal for recurring tasks, and reflects one-off tasks", async () => {
		const deskDir = createTempDir();
		const target = { desk: "default", deskDir };
		const launchMs = Date.parse("2026-11-26T00:00:00+08:00");

		await writeArchive(
			deskDir,
			"old-task",
			{ outcome: "completed", closedAt: "2026-11-25T23:00:00+08:00" },
			"# Old Task",
			[{ kind: "close", outcome: "completed", note: "old note", ts: "2026-11-25T23:00:00+08:00" }],
		);
		await writeArchive(
			deskDir,
			"daily-news-20261126",
			{ outcome: "completed", closedAt: "2026-11-26T04:28:00+08:00", origin: "daily-news-briefing" },
			"# 每日新闻简报",
			[{ kind: "close", outcome: "completed", note: "已发送 Sent ID 124", ts: "2026-11-26T04:28:00+08:00" }],
		);
		await applyMemoryOps(deskDir, [
			{ op: "add", name: "stale-p1-bug", type: "project", description: "HEAD has P1 bug", source: "agent" },
		]);
		await writeArchive(
			deskDir,
			"fix-p1-bug",
			{ outcome: "completed", closedAt: "2026-11-26T10:15:00+08:00", channel: "dingtalk:dm:1" },
			"# Fix P1 Bug\n\n## Goal\nFix the P1 bug.",
			[
				{ kind: "report", text: "P1 bug fixed and verified." },
				{ kind: "close", outcome: "completed", note: "已修复并验证通过", ts: "2026-11-26T10:15:00+08:00" },
			],
		);

		let capturedPrompt = "";
		vi.mocked(runRetriedSidecarTask).mockImplementationOnce(async (task) => {
			capturedPrompt = task.prompt;
			const text = JSON.stringify({
				journal: ["10:15 完成 fix-p1-bug：P1 缺陷已修复并验证通过"],
				ops: [{ op: "delete", name: "stale-p1-bug", confidence: 0.95, reason: "fixed by task" }],
				discarded: [],
			});
			return { rawText: text, output: task.parse(text) } as never;
		});

		const loadReflectRuntime = vi.fn(async () => ({
			workspaceDir: deskDir,
			model: fakeModel,
			modelRequests: testModelRequests(resolveApiKey),
		}));

		const first = await digestTaskArchives({
			target,
			now: new Date("2026-11-26T10:20:00+08:00"),
			initialWatermarkMs: launchMs,
			loadReflectRuntime,
		});
		expect(first).toEqual({ initialized: true, recurringDigested: 1, oneOffDigested: 1, usedLlm: true });
		expect(loadReflectRuntime).toHaveBeenCalledTimes(1);
		expect(capturedPrompt).toContain("已修复并验证通过");
		expect(capturedPrompt).not.toContain("old note");

		const dayJournal = await journal.readJournalDay(deskDir, "2026-11-26");
		expect(dayJournal).toContain("任务 daily-news-20261126（已完成）：已发送 Sent ID 124");
		expect(dayJournal).toContain("10:15 完成 fix-p1-bug");
		expect(await listMemoryEntries(deskDir)).toEqual([]);

		const second = await digestTaskArchives({
			target,
			now: new Date("2026-11-26T10:25:00+08:00"),
			initialWatermarkMs: launchMs,
			loadReflectRuntime,
		});
		expect(second).toEqual({ initialized: false, recurringDigested: 0, oneOffDigested: 0, usedLlm: false });
		expect(loadReflectRuntime).toHaveBeenCalledTimes(1);

		await writeArchive(
			deskDir,
			"late-archived-recurring",
			{ outcome: "completed", closedAt: "2026-11-26T06:00:00+08:00", origin: "hourly-check" },
			"# Hourly Check",
			[{ kind: "close", outcome: "completed", note: "out-of-order ok", ts: "2026-11-26T06:00:00+08:00" }],
		);
		const third = await digestTaskArchives({
			target,
			now: new Date("2026-11-26T10:30:00+08:00"),
			initialWatermarkMs: launchMs,
			loadReflectRuntime,
		});
		expect(third).toEqual({ initialized: false, recurringDigested: 1, oneOffDigested: 0, usedLlm: false });
		expect(await journal.readJournalDay(deskDir, "2026-11-26")).toContain("late-archived-recurring");

		await writeArchive(
			deskDir,
			"failing-one-off",
			{ outcome: "completed", closedAt: "2026-11-26T11:00:00+08:00" },
			"# Failing One-Off",
			[{ kind: "close", outcome: "completed", note: "done", ts: "2026-11-26T11:00:00+08:00" }],
		);
		vi.mocked(runRetriedSidecarTask).mockRejectedValueOnce(new Error("provider down"));
		await digestTaskArchives({
			target,
			now: new Date("2026-11-26T11:05:00+08:00"),
			initialWatermarkMs: launchMs,
			failureBackoffMinutes: 30,
			loadReflectRuntime,
		});
		await writeArchive(
			deskDir,
			"recurring-during-backoff",
			{ outcome: "completed", closedAt: "2026-11-26T11:10:00+08:00", origin: "daily-check" },
			"# Daily Check",
			[{ kind: "close", outcome: "completed", note: "still runs", ts: "2026-11-26T11:10:00+08:00" }],
		);
		const duringBackoff = await digestTaskArchives({
			target,
			now: new Date("2026-11-26T11:12:00+08:00"),
			initialWatermarkMs: launchMs,
			failureBackoffMinutes: 30,
			loadReflectRuntime,
		});
		expect(duringBackoff).toEqual({ initialized: false, recurringDigested: 1, oneOffDigested: 0, usedLlm: false });
		expect(await journal.readJournalDay(deskDir, "2026-11-26")).toContain("recurring-during-backoff");
	});
});
