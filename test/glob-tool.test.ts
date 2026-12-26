import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createExecutor } from "../src/executor.js";
import { createFileStore } from "../src/file-store.js";
import { createGlobTool } from "../src/tools/glob.js";
import { compileGlobPattern } from "../src/tools/glob-match.js";
import { createReadTool } from "../src/tools/read.js";
import { useTempDirs } from "./helpers/fixtures.js";

const fileStore = createFileStore();
const disabledSecurity = { enabled: false } as never;
const makeWorkspace = useTempDirs("pipiclaw-glob-test-");

function makeTool() {
	return createGlobTool(fileStore, { securityConfig: disabledSecurity });
}

function text(result: { content: Array<{ type: string; text?: string }> }): string {
	const block = result.content[0];
	return block?.type === "text" ? (block.text ?? "") : "";
}

describe("glob tool", () => {
	it("excludes VCS/build directories from the walk", async () => {
		const dir = makeWorkspace();
		mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
		writeFileSync(join(dir, "node_modules", "pkg", "index.ts"), "x");
		writeFileSync(join(dir, "kept.ts"), "x");

		const result = await makeTool().execute("call", { pattern: "*.ts", path: dir });
		expect(text(result)).toContain("kept.ts");
		expect(text(result)).not.toContain("node_modules");
	});

	it("does not follow symlinked files or directories", async () => {
		const dir = makeWorkspace();
		writeFileSync(join(dir, "real.ts"), "x");
		symlinkSync(join(dir, "real.ts"), join(dir, "link.ts"));

		const result = await makeTool().execute("call", { pattern: "*.ts", path: dir });
		expect(text(result)).toContain("real.ts");
		expect(text(result)).not.toContain("link.ts");
	});

	it("rejects an empty pattern", async () => {
		const dir = makeWorkspace();
		await expect(makeTool().execute("call", { pattern: "  ", path: dir })).rejects.toThrow(/non-empty|empty/i);
	});
});

describe("glob tool read-guard backstop (batch 1.4)", () => {
	it("does not leak the path of a file the read guard denies", async () => {
		// A sensitive-key filename is denied by the guard even though it is inside the search root.
		// Mutation check: remove the `partitionByReadGuard` filter in glob.ts and `id_rsa` shows up.
		const dir = makeWorkspace();
		mkdirSync(join(dir, "keys"), { recursive: true });
		writeFileSync(join(dir, "keep.txt"), "x");
		writeFileSync(join(dir, "keys", "id_rsa"), "x");

		const { DEFAULT_SECURITY_CONFIG } = await import("../src/security/config.js");
		const tool = createGlobTool(fileStore, {
			securityConfig: { ...DEFAULT_SECURITY_CONFIG, enabled: true },
			securityContext: { agentWorkspaceDir: dir, cwd: dir },
		});

		const result = await tool.execute("call", { pattern: "*", path: dir });
		expect(text(result)).toContain("keep.txt");
		expect(text(result)).not.toContain("id_rsa");
		expect(text(result)).toContain("read policy");
		expect(text(result)).not.toMatch(/\b1 matching path/);
		expect(result.details).toMatchObject({ readDenyExcluded: 1 });
	});
});

describe("glob tool result addresses (batch 2.1)", () => {
	it("returns a path a subsequent read resolves to the same file, even with a name collision", async () => {
		// Two files share a basename at different depths. glob from `nested/` must return an address
		// that resolves back to `nested/same.ts`, not the top-level `same.ts`. Mutation check: drop
		// the toReadableAddress mapping and the returned bare `same.ts` resolves to the wrong file.
		const dir = makeWorkspace();
		mkdirSync(join(dir, "nested"), { recursive: true });
		writeFileSync(join(dir, "same.ts"), "TOP");
		writeFileSync(join(dir, "nested", "same.ts"), "NESTED");

		const options = {
			securityConfig: disabledSecurity,
			securityContext: { agentWorkspaceDir: dir, cwd: dir },
		};
		const result = await createGlobTool(fileStore, options).execute("glob", {
			pattern: "*.ts",
			path: join(dir, "nested"),
		});
		const address = text(result).trim();

		const read = await createReadTool(createExecutor(), fileStore, options).execute("read", { path: address });
		expect(text(read)).toBe("NESTED");
	});

	it("pages over the same mtime order using at most 32 concurrent stats", async () => {
		const dir = makeWorkspace();
		const store = createFileStore();
		const root = (await store.stat(dir))!;
		const names = Array.from({ length: 103 }, (_, index) => `file-${index}.ts`);
		vi.spyOn(store, "walkFiles").mockResolvedValue({ files: names, truncated: false });
		let active = 0;
		let peak = 0;
		vi.spyOn(store, "stat").mockImplementation(async (path) => {
			if (path === dir) return root;
			peak = Math.max(peak, ++active);
			await Promise.resolve();
			active--;
			return { ...root, isDirectory: false, isFile: true, mtimeMs: Number(/file-(\d+)/.exec(path)?.[1]) };
		});
		const tool = createGlobTool(store, {
			securityConfig: disabledSecurity,
			securityContext: { agentWorkspaceDir: dir, cwd: dir },
		});
		const first = await tool.execute("first", { pattern: "*.ts" });
		expect(text(first).split("\n").slice(0, 100)).toEqual(names.slice(3).reverse());
		expect(text(first)).toContain("skip=100");
		const second = await tool.execute("second", { pattern: "*.ts", skip: 100 });
		expect(text(second).split("\n")).toEqual(names.slice(0, 3).reverse());
		expect(second.details).toMatchObject({ matchCount: 103, shownCount: 3 });
		expect(peak).toBeGreaterThan(1);
		expect(peak).toBeLessThanOrEqual(32);
	});

	it("distinguishes a missing root, a file root, and an empty result", async () => {
		const dir = makeWorkspace();
		writeFileSync(join(dir, "a.txt"), "x");
		const tool = createGlobTool(fileStore, {
			securityConfig: { enabled: false } as never,
			securityContext: { agentWorkspaceDir: dir, cwd: dir },
		});

		await expect(tool.execute("call", { pattern: "*", path: join(dir, "nope") })).rejects.toThrow(/not found/i);
		await expect(tool.execute("call", { pattern: "*", path: join(dir, "a.txt") })).rejects.toThrow(
			/not a directory/i,
		);
		const empty = await tool.execute("call", { pattern: "*.zzz", path: dir });
		expect(text(empty)).toMatch(/No files matching/);
	});
});

describe("compileGlobPattern", () => {
	const matches = (pattern: string, path: string): boolean => compileGlobPattern(pattern).test(path);

	it("handles basename, slash-anchored, globstar, ?, literal escape, and brace expansion", () => {
		expect(matches("*.ts", "foo.ts")).toBe(true);
		expect(matches("*.ts", "src/deep/foo.ts")).toBe(true);
		expect(matches("*.ts", "src/deep/foo.tsx")).toBe(false);
		expect(matches("src/*.ts", "src/foo.ts")).toBe(true);
		expect(matches("src/*.ts", "src/nested/foo.ts")).toBe(false);
		expect(matches("src/**/*.test.js", "src/foo.test.js")).toBe(true);
		expect(matches("src/**/*.test.js", "src/a/b/foo.test.js")).toBe(true);
		expect(matches("src/**/*.test.js", "other/foo.test.js")).toBe(false);
		expect(matches("**/*.ts", "foo.ts")).toBe(true);
		expect(matches("**/*.ts", "a/b/foo.ts")).toBe(true);
		expect(matches("docs/**", "docs/readme.md")).toBe(true);
		expect(matches("docs/**", "docs/a/b/readme.md")).toBe(true);
		expect(matches("docs/**", "other/readme.md")).toBe(false);
		expect(matches("file?.txt", "file1.txt")).toBe(true);
		expect(matches("file?.txt", "file12.txt")).toBe(false);
		expect(matches("a.b.c", "a.b.c")).toBe(true);
		expect(matches("a.b.c", "aXbXc")).toBe(false);
		expect(matches("**/*.{ts,{js,jsx}}", "src/foo.jsx")).toBe(true);
		expect(matches("**/*.{ts,{js,jsx}}", "src/foo.ts")).toBe(true);
		expect(matches("**/*.{ts,{js,jsx}}", "src/foo.css")).toBe(false);
		expect(matches("no{close", "no{close")).toBe(true);
	});

	it.each([
		["repeated globstars", `${"**/".repeat(12)}zzz`],
		["repeated brace alternatives", `${"{*,*}".repeat(5)}zzz`],
		["stars separated by literals", `${"*a".repeat(16)}zzz`],
	])("matches in linear time: %s", (_name, pattern) => {
		const path = `${Array.from({ length: 20 }, (_, i) => `seg${i}`).join("/")}/${"a".repeat(60)}`;
		const matcher = compileGlobPattern(pattern);
		const startedAt = performance.now();
		expect(matcher.test(path)).toBe(false);
		expect(performance.now() - startedAt).toBeLessThan(50);
	});

	it("rejects patterns too long or too explosive to be worth matching", () => {
		expect(() => compileGlobPattern("a".repeat(513))).toThrow(/longer than/);
		expect(() => compileGlobPattern("{a,b}".repeat(10))).toThrow(/brace expansion/);
		expect(() => compileGlobPattern("{a,b}".repeat(5))).not.toThrow();
	});
});
