import { createHash } from "node:crypto";
import {
	appendFileSync,
	mkdirSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	closeSearchIndexes,
	getSearchIndexPath,
	SearchIndexUnavailableError,
	withSearchIndex,
} from "../src/memory/search-index-db.js";
import { pruneOrphanSearchIndexes, syncDeskSearchIndex } from "../src/memory/search-index-sync.js";
import {
	buildMatchExpression,
	buildQueryTerms,
	countMatchedUnits,
	effectiveTermCount,
	enoughMatches,
	searchTextFor,
} from "../src/memory/search-terms.js";
import { searchDeskSessions } from "../src/memory/session-search.js";
import { useTempDirs } from "./helpers/fixtures.js";

const temp = useTempDirs("pipiclaw-search-index-");
afterEach(closeSearchIndexes);

function fixture() {
	const appHomeDir = temp();
	const desk = "default";
	const deskDir = join(appHomeDir, "workspace", "desk-default");
	const dir = join(deskDir, "conversations", "dm-1");
	mkdirSync(dir, { recursive: true });
	const index = getSearchIndexPath(appHomeDir, desk);
	const target = { desk, deskDir, appHomeDir };
	const request = {
		...target,
		limit: 5,
		maxCharsPerChunk: 1200,
	};
	return {
		index,
		dir,
		log: join(dir, "log.jsonl"),
		sync: () => syncDeskSearchIndex(target),
		search: (query: string) => searchDeskSessions({ ...request, query }),
	};
}
const row = (text: string) => `${JSON.stringify({ text, date: "2026-01-01T00:00:00Z" })}\n`;

describe("transcript index persistence", () => {
	it("commits only complete UTF-8 rows and preserves source bytes and mtime", async () => {
		const f = fixture();
		const tail = Buffer.from(row("后续锚点"));
		const split = tail.indexOf(Buffer.from("后")) + 1;
		writeFileSync(f.log, Buffer.concat([Buffer.from(row("第一条")), tail.subarray(0, split)]));
		const before = [createHash("sha256").update(readFileSync(f.log)).digest("hex"), statSync(f.log).mtimeMs];
		expect((await f.sync()).filesIndexed).toBe(1);
		expect((await f.search("后续锚点")).results).toEqual([]);
		expect([createHash("sha256").update(readFileSync(f.log)).digest("hex"), statSync(f.log).mtimeMs]).toEqual(before);
		appendFileSync(f.log, tail.subarray(split));
		const after = await f.search("后续锚点");
		expect(after.index.filesAppended).toBe(1);
		expect(after.results[0]).toMatchObject({ path: "conversations/dm-1/log.jsonl#L2", summary: "后续锚点" });
	});

	it("tracks log rotation by inode and keeps each reference once", async () => {
		const f = fixture();
		writeFileSync(f.log, row("before-rotation"));
		await f.sync();
		renameSync(f.log, `${f.log}.1`);
		writeFileSync(f.log, row("after-rotation"));
		expect(await f.sync()).toMatchObject({ filesIndexed: 1, filesRebuilt: 1 });
		expect((await f.search("before-rotation")).results[0]?.path).toContain("log.jsonl.1#L1");
		expect((await f.search("after-rotation")).results[0]?.path).toContain("log.jsonl#L1");
		await withSearchIndex(f.index, async ({ db }) => {
			expect(db.prepare("SELECT count(*) n FROM refs").get()).toMatchObject({ n: 2 });
		});
	});

	it("recognizes an in-place rewrite and truncation before indexing", async () => {
		const f = fixture();
		writeFileSync(f.log, row("rewrite-before"));
		await f.sync();
		writeFileSync(f.log, row("rewrite-second"));
		utimesSync(f.log, 10, 10);
		expect((await f.sync()).filesRebuilt).toBe(1);
		expect((await f.search("rewrite-before")).results).toEqual([]);
		expect((await f.search("rewrite-second")).results).toHaveLength(1);
		writeFileSync(f.log, row("short"));
		expect((await f.sync()).filesRebuilt).toBe(1);
		expect((await f.search("rewrite-second")).results).toEqual([]);
		expect((await f.search("short")).results).toHaveLength(1);
	});

	it("removes FTS postings only after their last reference has disappeared", async () => {
		const f = fixture();
		writeFileSync(f.log, row("uniquelexeme") + row("sharedlexeme"));
		writeFileSync(`${f.log}.1`, row("sharedlexeme"));
		await f.sync();
		unlinkSync(f.log);
		expect((await f.sync()).filesRemoved).toBe(1);
		await withSearchIndex(f.index, async ({ db }) => {
			expect(db.prepare("SELECT count(*) n FROM docs").get()).toMatchObject({ n: 1 });
			expect(db.prepare("SELECT count(*) n FROM docs_fts WHERE docs_fts MATCH 'uniquelexeme'").get()).toMatchObject({
				n: 0,
			});
			expect(db.prepare("SELECT count(*) n FROM docs_fts WHERE docs_fts MATCH 'sharedlexeme'").get()).toMatchObject({
				n: 1,
			});
			db.exec("INSERT INTO docs_fts(docs_fts, rank) VALUES ('integrity-check', 1)");
		});
	});

	it("resumes from committed progress after closing and reopening SQLite", async () => {
		const f = fixture();
		writeFileSync(f.log, row("persisted"));
		const before = await f.search("persisted");
		await closeSearchIndexes();
		const after = await f.search("persisted");
		expect(after.index).toMatchObject({ filesIndexed: 0, filesAppended: 0, filesRebuilt: 0 });
		expect(after.results).toEqual(before.results);
	});

	it("recovers a corrupt or incompatible database once per path", async () => {
		for (const damage of ["header", "version"]) {
			const f = fixture();
			writeFileSync(f.log, row("recoverable"));
			await f.sync();
			const corrupt = async () => {
				if (damage === "version")
					await withSearchIndex(f.index, async ({ db }) => db.exec("PRAGMA user_version = 99"));
				await closeSearchIndexes();
				if (damage === "header") writeFileSync(f.index, "invalid database");
			};
			await corrupt();
			expect((await f.search("recoverable")).results).toHaveLength(1);
			await corrupt();
			await expect(f.search("recoverable")).rejects.toBeInstanceOf(SearchIndexUnavailableError);
		}
	});

	it("reopens a database deleted or replaced while cached without removing the replacement WAL, and skips prune on empty workspace", async () => {
		const f = fixture();
		writeFileSync(f.log, row("delete-rebuild"));
		const before = await f.search("delete-rebuild");
		unlinkSync(f.index);
		const after = await f.search("delete-rebuild");
		expect(after.index.filesIndexed).toBe(1);
		expect(after.results).toEqual(before.results);
		expect(statSync(f.index).mode & 0o777).toBe(0o600);

		// Replacing the DB file with a new inode must NOT unlink the replacement's -wal sidecar.
		const tmpDb = `${f.index}.replacement`;
		const { DatabaseSync } = await import("node:sqlite");
		const replacement = new DatabaseSync(tmpDb);
		replacement.close();
		renameSync(tmpDb, f.index);
		writeFileSync(`${f.index}-wal`, "sentinel-wal");
		await expect(withSearchIndex(f.index, async () => {})).resolves.toBeUndefined();
		// An empty/unreadable workspaceDir must not prune existing indexes.
		const emptyWorkspace = temp();
		expect(await pruneOrphanSearchIndexes(join(f.index, "..", "..", ".."), emptyWorkspace)).toEqual([]);
	});

	it("serializes concurrent sync and query jobs without duplicating the committed rows", async () => {
		const f = fixture();
		writeFileSync(f.log, row("concurrent"));
		const [first, second, search] = await Promise.all([f.sync(), f.sync(), f.search("concurrent")]);
		expect(first.docsAdded + second.docsAdded + search.index.docsAdded).toBe(1);
		expect(search.results).toHaveLength(1);
		await withSearchIndex(f.index, async ({ db }) => {
			expect(db.prepare("SELECT count(*) n FROM refs").get()).toMatchObject({ n: 1 });
		});
	});
});

describe("FTS query terms", () => {
	it("keeps Chinese fragments and the Latin quota independent", () => {
		expect(buildQueryTerms("请问钉钉如何发布？猫")).toEqual({ latin: [], cjk: ["钉钉", "发布", "猫"] });
		const query =
			"甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥乾坤春夏秋冬东西南北 " +
			Array.from({ length: 20 }, (_, i) => `error-${i}`).join(" ");
		const terms = buildQueryTerms(query);
		expect(terms.cjk).toHaveLength(24);
		expect(terms.latin).toHaveLength(16);
		expect(terms.latin[0]).toBe("error-0");
	});

	it("binds operator and punctuation inputs as quoted terms in real FTS5", async () => {
		const { DatabaseSync } = await import("node:sqlite");
		const db = new DatabaseSync(":memory:");
		try {
			db.exec("CREATE VIRTUAL TABLE test_fts USING fts5(text)");
			db.prepare("INSERT INTO test_fts VALUES (?)").run("NOT NEAR err:code config.yaml prefixation");
			const find = db.prepare("SELECT count(*) AS n FROM test_fts WHERE test_fts MATCH ?");
			for (const query of [
				'"',
				"AND",
				"OR",
				"NOT",
				"NEAR",
				"*",
				":",
				"^",
				"(",
				"-",
				"c++",
				"😀",
				"--+-",
				'"err:code"*',
				"config.yaml",
				"prefix",
			]) {
				const expression = buildMatchExpression(buildQueryTerms(query));
				if (expression) expect(() => find.get(expression)).not.toThrow();
			}
			expect(find.get(buildMatchExpression(buildQueryTerms('"err:code"*')))).toMatchObject({ n: 1 });
			expect(find.get(buildMatchExpression(buildQueryTerms("prefix")))).toMatchObject({ n: 1 });
			expect(buildMatchExpression(buildQueryTerms('("*:^😀)'))).toBeNull();
		} finally {
			db.close();
		}
	});

	it("inserts reversible token boundaries so FTS can match an interior bigram", async () => {
		const { DatabaseSync } = await import("node:sqlite");
		const db = new DatabaseSync(":memory:");
		try {
			const original = "先用钉钉发布ASR版とカナ";
			const searchText = searchTextFor(original);
			expect(searchText?.replaceAll("\u200b", "")).toBe(original);
			expect(searchTextFor("ASCII")).toBeNull();
			db.exec("CREATE VIRTUAL TABLE test_fts USING fts5(text)");
			db.prepare("INSERT INTO test_fts VALUES (?)").run(searchText);
			expect(
				db
					.prepare("SELECT count(*) AS n FROM test_fts WHERE test_fts MATCH ?")
					.get(buildMatchExpression(buildQueryTerms("钉钉"))),
			).toMatchObject({ n: 1 });
		} finally {
			db.close();
		}
	});

	it("rejects single-unit noise in a long question but allows precise short queries", () => {
		for (const [query, accepted] of [
			["kubernetes ingress controller service health", false],
			["kubernetes", true],
		] as const) {
			const terms = buildQueryTerms(query);
			expect(enoughMatches(countMatchedUnits("kubernetes", terms), effectiveTermCount(terms))).toBe(accepted);
		}
	});
});
