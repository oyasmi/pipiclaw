import { readFileSync, writeFileSync } from "node:fs";
import { mkdir, readFile, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

const { rmState } = vi.hoisted(() => ({ rmState: { fn: undefined as undefined | ReturnType<typeof vi.fn> } }));

vi.mock("node:fs/promises", async () => {
	const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
	const rmMock = vi.fn(actual.rm);
	rmState.fn = rmMock;
	return { ...actual, rm: rmMock };
});

import { appendJournalEntries, getJournalPath, listJournalDates, readJournalDay } from "../src/memory/journal.js";
import { appendMemoryReviewLog, getMemoryReviewLogPath } from "../src/memory/review-log.js";
import {
	applyMemoryOps,
	clearMemoryStoreCache,
	dedupeMemoryName,
	getMemoryDir,
	getMemoryEntryPath,
	getMemoryIndexPath,
	isDescriptionTombstoned,
	isValidMemoryName,
	listMemoryEntries,
	parseMemoryFile,
	readMemoryEntry,
	renderMemoryIndex,
	serializeMemoryEntry,
	slugifyMemoryName,
} from "../src/memory/store.js";
import { useTempDirs } from "./helpers/fixtures.js";

const createTempDir = useTempDirs("pipiclaw-memory-store-");

async function seed(deskDir: string, name: string, raw: string): Promise<void> {
	await mkdir(getMemoryDir(deskDir), { recursive: true });
	await writeFile(getMemoryEntryPath(deskDir, name), raw, "utf-8");
	clearMemoryStoreCache();
}

describe("memory store — names", () => {
	it("validates the kebab shape", () => {
		expect(isValidMemoryName("deploy-window-thursday")).toBe(true);
		expect(isValidMemoryName("m-1a2b3c")).toBe(true);
		expect(isValidMemoryName("Deploy_Window")).toBe(false);
		expect(isValidMemoryName("-lead")).toBe(false);
		expect(isValidMemoryName("../escape")).toBe(false);
	});

	it("terminates a maximum-length collision cleanly", () => {
		const base = "a".repeat(60);
		const taken = [base, ...Array.from({ length: 8 }, (_, i) => `${"a".repeat(58)}-${i + 2}`)];
		const result = dedupeMemoryName(base, taken);
		expect(result).toBe(`${"a".repeat(57)}-10`);
		expect(isValidMemoryName(result)).toBe(true);
		expect(taken.includes(result)).toBe(false);
	});

	it("slugifies free text and falls back to a hash", () => {
		expect(slugifyMemoryName("Deploy window is Thursday 20:00")).toBe("deploy-window-is-thursday-20-00");
		expect(slugifyMemoryName("用中文交流")).toMatch(/^m-[0-9a-f]{6}$/);
	});
});

describe("memory store — frontmatter round trip", () => {
	it("parses and re-serializes without loss", () => {
		const raw = serializeMemoryEntry({
			name: "deploy-window-thursday",
			description: "Prod deploy window is Thursday 20:00+",
			type: "project",
			source: "user",
			created: "2026-09-04",
			updated: "2026-09-04",
			body: "Emergency hotfix allowed any time after verbal confirmation.",
			malformed: false,
		});
		const parsed = parseMemoryFile("deploy-window-thursday", raw, "2026-01-01");
		expect(parsed.malformed).toBe(false);
		expect(parsed.description).toBe("Prod deploy window is Thursday 20:00+");
		expect(parsed.body).toContain("Emergency hotfix");
		expect(serializeMemoryEntry(parsed)).toBe(raw);
	});

	it("file name wins over a disagreeing frontmatter name", () => {
		const parsed = parseMemoryFile(
			"real-name",
			"---\nname: other\ndescription: x\ntype: user\nsource: user\ncreated: 2026-09-01\n---\n",
			"2026-01-01",
		);
		expect(parsed.name).toBe("real-name");
	});

	it("tolerates a file with no frontmatter: first paragraph becomes the description", () => {
		const parsed = parseMemoryFile(
			"legacy",
			"The CI runner moved to GitHub Actions.\n\nMore detail here.",
			"2026-02-02",
		);
		expect(parsed.description).toBe("The CI runner moved to GitHub Actions.");
		expect(parsed.type).toBe("project");
		expect(parsed.source).toBe("migrated");
		expect(parsed.malformed).toBe(true);
		expect(parsed.created).toBe("2026-02-02");
		expect(parsed.body).toBe("More detail here.");
	});
});

describe("memory store — index generation", () => {
	it("groups by type in canonical order, sorts by name, marks bodies with (+)", async () => {
		const deskDir = createTempDir();
		await seed(
			deskDir,
			"b-pref",
			"---\ndescription: no auto emoji\ntype: feedback\nsource: user\ncreated: 2026-09-01\n---\n",
		);
		await seed(
			deskDir,
			"a-lang",
			"---\ndescription: speak Chinese\ntype: user\nsource: user\ncreated: 2026-09-01\n---\n",
		);
		await seed(
			deskDir,
			"deploy",
			"---\ndescription: Thursday window\ntype: project\nsource: agent\ncreated: 2026-09-01\n---\n\nlong body\n",
		);
		const index = renderMemoryIndex(await listMemoryEntries(deskDir));
		const userHeading = index.indexOf("## user");
		const feedbackHeading = index.indexOf("## feedback");
		const projectHeading = index.indexOf("## project");
		expect(userHeading).toBeGreaterThanOrEqual(0);
		expect(feedbackHeading).toBeGreaterThanOrEqual(0);
		expect(projectHeading).toBeGreaterThanOrEqual(0);
		expect(userHeading).toBeLessThan(feedbackHeading);
		expect(feedbackHeading).toBeLessThan(projectHeading);
		expect(index).toContain("- deploy — Thursday window (+)");
		expect(index).toContain("- a-lang — speak Chinese");
	});
});

describe("memory store — mtime cache", () => {
	it("re-reads a file after its mtime changes", async () => {
		const deskDir = createTempDir();
		await mkdir(getMemoryDir(deskDir), { recursive: true });
		const path = getMemoryEntryPath(deskDir, "x");
		await writeFile(
			path,
			"---\ndescription: first\ntype: project\nsource: agent\ncreated: 2026-09-01\n---\n",
			"utf-8",
		);
		clearMemoryStoreCache();
		expect((await listMemoryEntries(deskDir))[0].description).toBe("first");

		await writeFile(
			path,
			"---\ndescription: second\ntype: project\nsource: agent\ncreated: 2026-09-01\n---\n",
			"utf-8",
		);
		const future = new Date(Date.now() + 5_000);
		await utimes(path, future, future);
		expect((await listMemoryEntries(deskDir))[0].description).toBe("second");
	});
});

describe("memory store — applyMemoryOps", () => {
	it("confines memory reads to valid regular entry files", async () => {
		const deskDir = createTempDir();
		await mkdir(getMemoryDir(deskDir), { recursive: true });
		const external = createTempDir();
		await seed(external, "private", "PRIVATE-DATA");
		await symlink(getMemoryEntryPath(external, "private"), getMemoryEntryPath(deskDir, "alias"));
		expect(await readMemoryEntry(deskDir, "alias")).toBeUndefined();
		expect((await listMemoryEntries(deskDir)).map((entry) => entry.name)).not.toContain("alias");
		await expect(readMemoryEntry(deskDir, "../private")).rejects.toThrow();
	});

	it("adds, dedupes the name, and rebuilds the index", async () => {
		const deskDir = createTempDir();
		await applyMemoryOps(deskDir, [
			{ op: "add", name: "lead", description: "user is the PM", source: "user", type: "user" },
		]);
		const result = await applyMemoryOps(deskDir, [
			{ op: "add", name: "lead", description: "second lead fact", source: "agent" },
		]);
		expect(result.added).toEqual(["lead-2"]);
		expect(result.renamed).toEqual([{ requested: "lead", used: "lead-2" }]);
		const third = await applyMemoryOps(deskDir, [
			{ op: "add", name: "lead", description: "third lead fact", source: "agent" },
		]);
		expect(third.added).toEqual(["lead-3"]);
		expect(await readFile(getMemoryIndexPath(deskDir), "utf-8")).toContain("- lead-2 — second lead fact");
	});

	it("update merges fields, bumps updated, and can clear probation", async () => {
		const deskDir = createTempDir();
		await applyMemoryOps(deskDir, [
			{ op: "add", name: "d", description: "old", source: "agent", expires: "2026-10-04" },
		]);
		await applyMemoryOps(deskDir, [{ op: "update", name: "d", description: "new", expires: null }], {
			today: "2026-09-20",
		});
		clearMemoryStoreCache();
		const entry = (await listMemoryEntries(deskDir))[0];
		expect(entry.description).toBe("new");
		expect(entry.updated).toBe("2026-09-20");
		expect(entry.expires).toBeUndefined();
	});

	it("touch clears probation, refreshes confirmed on permanent entries (throttled), and reports missing targets", async () => {
		const deskDir = createTempDir();
		await applyMemoryOps(
			deskDir,
			[
				{ op: "add", name: "p", description: "probationary", source: "agent", expires: "2026-10-04" },
				{ op: "add", name: "perm", description: "permanent core fact", source: "agent" },
			],
			{ today: "2026-09-01" },
		);
		const result = await applyMemoryOps(deskDir, [{ op: "touch", names: ["p", "perm", "ghost"] }], {
			today: "2026-09-15",
		});
		expect(result.touched).toEqual(["p", "perm"]);
		expect(result.missingTarget).toBe(1);
		clearMemoryStoreCache();
		const byName = new Map((await listMemoryEntries(deskDir)).map((e) => [e.name, e]));
		expect(byName.get("p")?.expires).toBeUndefined();
		expect(byName.get("p")?.confirmed).toBe("2026-09-15");
		expect(byName.get("perm")?.confirmed).toBe("2026-09-15");
		expect(byName.get("perm")?.updated).toBe("2026-09-01");

		// Touching again within 7 days is throttled (no rewrite); >= 7 days refreshes confirmed.
		await applyMemoryOps(deskDir, [{ op: "touch", names: ["perm"] }], { today: "2026-09-18" });
		clearMemoryStoreCache();
		expect((await readMemoryEntry(deskDir, "perm"))?.confirmed).toBe("2026-09-15");
		await applyMemoryOps(deskDir, [{ op: "touch", names: ["perm"] }], { today: "2026-09-22" });
		clearMemoryStoreCache();
		expect((await readMemoryEntry(deskDir, "perm"))?.confirmed).toBe("2026-09-22");
	});

	it("lets an explicit user save through a tombstone and revokes it for the background pass too (batch 1.7)", async () => {
		// A tombstone must only stop the *background* reflect pass from silently re-learning a
		// forgotten fact — not the user's own explicit re-save. Mutation check: drop the
		// `op.source !== "user"` guard on the tombstone check and `userAdd.added` is empty.
		const deskDir = createTempDir();
		await applyMemoryOps(deskDir, [{ op: "add", name: "gone", description: "obsolete fact", source: "agent" }]);
		await applyMemoryOps(deskDir, [{ op: "delete", name: "gone", reason: "user said so" }]);

		const userAdd = await applyMemoryOps(deskDir, [
			{ op: "add", name: "back", description: "Obsolete   fact", source: "user" },
		]);
		expect(userAdd.added).toEqual(["back"]);
		expect(userAdd.skippedTombstone).toBe(0);

		// The explicit save revokes the tombstone for later background reflection too.
		const { isDescriptionTombstoned } = await import("../src/memory/store.js");
		expect(await isDescriptionTombstoned(deskDir, "obsolete fact")).toBe(false);
		await applyMemoryOps(deskDir, [
			{ op: "delete", name: "back" },
			{ op: "add", name: "target", description: "another fact", source: "user" },
		]);
		const blocked = await applyMemoryOps(deskDir, [{ op: "update", name: "target", description: "obsolete fact" }]);
		expect(blocked.skippedTombstone).toBe(1);
		expect((await readMemoryEntry(deskDir, "target"))?.description).toBe("another fact");
		await applyMemoryOps(deskDir, [{ op: "update", name: "target", source: "user", description: "obsolete fact" }]);
		expect(await isDescriptionTombstoned(deskDir, "obsolete fact")).toBe(false);
	});

	it("rejects a description that looks like a secret", async () => {
		const deskDir = createTempDir();
		const result = await applyMemoryOps(deskDir, [
			{ op: "add", description: "api_key = abcdef1234567890", source: "user" },
		]);
		expect(result.added).toEqual([]);
		expect(result.skippedSecret).toBe(1);
	});

	it("records the tombstone before removing the file, so a delete that fails after recording it still protects against re-learning", async () => {
		const deskDir = createTempDir();
		await applyMemoryOps(deskDir, [{ op: "add", name: "gone", description: "obsolete fact", source: "agent" }]);

		rmState.fn!.mockRejectedValueOnce(new Error("simulated ENOSPC"));
		await expect(applyMemoryOps(deskDir, [{ op: "delete", name: "gone", reason: "user said so" }])).rejects.toThrow(
			"simulated ENOSPC",
		);

		expect(await isDescriptionTombstoned(deskDir, "obsolete fact")).toBe(true);
	});
});

describe("journal", () => {
	it("appends without duplicating, lists days sorted, and redacts secrets", async () => {
		const deskDir = createTempDir();
		expect(await readJournalDay(deskDir, "2026-01-01")).toBe("");
		expect(await listJournalDates(deskDir)).toEqual([]);

		expect(await appendJournalEntries(deskDir, "2026-09-04", ["01:12 完成审查并发邮件"])).toEqual({
			appended: 1,
			skippedDuplicate: 0,
		});
		expect(await readFile(getJournalPath(deskDir, "2026-09-04"), "utf-8")).toBe(
			"# 2026-09-04\n- 01:12 完成审查并发邮件\n",
		);
		const result = await appendJournalEntries(deskDir, "2026-09-04", [
			"01:12   完成审查并发邮件",
			"04:20 简报改为工作日发送",
		]);
		expect(result).toEqual({ appended: 1, skippedDuplicate: 1 });
		const content = await readJournalDay(deskDir, "2026-09-04");
		expect(content.split("\n").filter((l) => l.startsWith("-"))).toHaveLength(2);
		await appendJournalEntries(deskDir, "2026-09-04", ["api_key = abcdef1234567890"]);
		expect(await readJournalDay(deskDir, "2026-09-04")).not.toContain("abcdef1234567890");

		await appendJournalEntries(deskDir, "2026-09-02", ["a"]);
		expect(await listJournalDates(deskDir)).toEqual(["2026-09-02", "2026-09-04"]);
	});

	it("no-ops on an empty or all-duplicate batch", async () => {
		const deskDir = createTempDir();
		await appendJournalEntries(deskDir, "2026-09-04", ["01:12 completed review"]);
		const path = getJournalPath(deskDir, "2026-09-04");
		const before = await readFile(path, "utf-8");
		expect(await appendJournalEntries(deskDir, "2026-09-04", ["  ", ""])).toEqual({
			appended: 0,
			skippedDuplicate: 0,
		});
		expect(await appendJournalEntries(deskDir, "2026-09-04", ["01:12   completed review"])).toEqual({
			appended: 0,
			skippedDuplicate: 1,
		});
		expect(await readFile(path, "utf-8")).toBe(before);
	});
});

describe("memory review log", () => {
	it("serializes concurrent appends without corrupting JSONL", async () => {
		const deskDir = join(createTempDir(), "dingtalk:dm:123");
		await Promise.all(
			Array.from({ length: 8 }, (_, index) =>
				appendMemoryReviewLog(deskDir, {
					timestamp: `2026-04-19T00:00:0${index}.000Z`,
					channelId: "dingtalk:dm:123",
					reason: "reflect",
					actions: [{ index }],
				}),
			),
		);
		const lines = readFileSync(join(deskDir, "memory-review.jsonl"), "utf-8").trim().split("\n");
		expect(lines).toHaveLength(8);
		const entries = lines.map((line) => JSON.parse(line) as { timestamp: string; actions: Array<{ index: number }> });
		expect(entries.map((entry) => entry.actions[0]?.index).sort()).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
		expect(new Set(entries.map((entry) => entry.timestamp)).size).toBe(8);
	});

	it("deduplicates consecutive identical gate skips", async () => {
		const deskDir = join(createTempDir(), "dingtalk:dm:123");
		const base = {
			channelId: "dingtalk:dm:123",
			reason: "reflect" as const,
			skipped: [{ target: "reflect", reason: "clean" }],
		};
		await appendMemoryReviewLog(deskDir, { ...base, timestamp: "2026-04-19T00:00:00.000Z" });
		await appendMemoryReviewLog(deskDir, { ...base, timestamp: "2026-04-19T00:01:00.000Z" });
		expect(readFileSync(join(deskDir, "memory-review.jsonl"), "utf-8").trim().split("\n")).toHaveLength(1);
	});

	it("rotates an oversized log, retaining whole recent records in order", async () => {
		const deskDir = join(createTempDir(), "dingtalk:dm:123");
		await mkdir(deskDir, { recursive: true });
		const logPath = getMemoryReviewLogPath(deskDir);
		const lines = Array.from({ length: 2_000 }, (_, index) =>
			JSON.stringify({
				timestamp: "2026-01-01T00:00:00.000Z",
				channelId: "dingtalk:dm:123",
				reason: "reflect",
				actions: [{ index, content: "x".repeat(500) }],
			}),
		);
		writeFileSync(logPath, `${lines.join("\n")}\n`, "utf-8");
		const sizeBefore = readFileSync(logPath, "utf-8").length;
		expect(sizeBefore).toBeGreaterThan(1_024 * 1024);

		await appendMemoryReviewLog(deskDir, {
			timestamp: "2026-04-19T00:00:00.000Z",
			channelId: "dingtalk:dm:123",
			reason: "reflect",
			actions: [{ target: "MEMORY.md" }],
		});
		const activeContent = readFileSync(logPath, "utf-8");
		expect(activeContent.length).toBeLessThan(sizeBefore);
		expect(activeContent).toContain("2026-04-19T00:00:00.000Z");
		expect(activeContent.trim().split("\n")).toHaveLength(1);

		const rotatedContent = readFileSync(`${logPath}.1`, "utf-8");
		const retained = rotatedContent.trim().split("\n");
		expect(retained.length).toBeGreaterThan(0);
		expect(retained.length).toBeLessThan(lines.length);
		expect(Buffer.byteLength(rotatedContent)).toBeLessThanOrEqual(1_024 * 1024);
		expect(retained).toEqual(lines.slice(-retained.length));
	});
});
