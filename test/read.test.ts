import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExecOptions, ExecResult, Executor } from "../src/executor.js";
import { createFileStore } from "../src/file-store.js";
import { DEFAULT_SECURITY_CONFIG } from "../src/security/config.js";
import { RecoverableToolError } from "../src/shared/recoverable-error.js";
import { clearLineIndexCacheForTests, resolveLineOffset } from "../src/tools/line-index.js";
import { createReadTool } from "../src/tools/read.js";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, truncateHead, truncateTail } from "../src/tools/truncate.js";
import { RecordingExecutor } from "./helpers/recording-executor.js";
import { RecordingFileStore } from "./helpers/recording-file-store.js";

const fileStore = createFileStore();
const disabledSecurity = { enabled: false } as never;

class ScriptedExecutor implements Executor {
	public readonly calls: Array<{ command: string; options?: ExecOptions }> = [];
	constructor(private readonly results: Array<ExecResult>) {}
	async exec(command: string, options?: ExecOptions): Promise<ExecResult> {
		this.calls.push({ command, options });
		const result = this.results.shift();
		if (!result) throw new Error(`Unexpected command: ${command}`);
		return result;
	}
	async spawnManaged(): Promise<never> {
		throw new Error("not implemented");
	}
}
const cleanExecutor: Executor = {
	async exec() {
		return { stdout: "", stderr: "", code: 0 };
	},
	spawnManaged: async () => {
		throw new Error("not implemented");
	},
};

const dirs: string[] = [];
afterEach(() => {
	clearLineIndexCacheForTests();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pipiclaw-read-test-"));
	dirs.push(dir);
	return dir;
}

function tempFile(content: string | Buffer, name = "notes.txt"): string {
	const dir = tempDir();
	const path = join(dir, name);
	writeFileSync(path, content);
	return path;
}

function makeTool(executor: Executor = cleanExecutor) {
	return createReadTool(executor, fileStore, { securityConfig: disabledSecurity });
}

describe("read tool", () => {
	it("returns image payloads for supported image files and rejects non-image bytes", async () => {
		const validPngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
		const path = tempFile(validPngHeader, "photo.png");
		const tool = makeTool();

		const result = await tool.execute("call", { path });

		expect(result.details).toBeUndefined();
		expect(result.content).toEqual([
			{ type: "text", text: `Read image file ${path} [image/png]` },
			{ type: "image", data: validPngHeader.toString("base64"), mimeType: "image/png" },
		]);

		const corruptPath = tempFile(Buffer.from("not real png"), "corrupt.png");
		await expect(tool.execute("call", { path: corruptPath })).rejects.toThrow(
			/does not contain valid PNG, JPEG, GIF, or WebP bytes/,
		);
	});

	it("rejects an image over the inline size limit before reading it", async () => {
		const path = tempFile(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), "huge.png");
		const fd = openSync(path, "r+");
		try {
			truncateSync(path, 21 * 1024 * 1024);
		} finally {
			closeSync(fd);
		}
		const tool = makeTool();

		await expect(tool.execute("call", { path })).rejects.toThrow(/over the .* inline limit/);
	});

	it("auto-resizes oversized valid images, sniffs real MIME, and includes a dimension note", async () => {
		const crcTable = new Uint32Array(256);
		for (let i = 0; i < 256; i++) {
			let c = i;
			for (let j = 0; j < 8; j++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
			crcTable[i] = c >>> 0;
		}
		const chunk = (type: string, data: Buffer) => {
			const header = Buffer.alloc(4);
			header.writeUInt32BE(data.length, 0);
			const typeBuf = Buffer.from(type, "ascii");
			let crc = 0xffffffff;
			for (const b of Buffer.concat([typeBuf, data])) crc = crcTable[(crc ^ b) & 0xff]! ^ (crc >>> 8);
			const crcBuf = Buffer.alloc(4);
			crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
			return Buffer.concat([header, typeBuf, data, crcBuf]);
		};
		const width = 120;
		const height = 60;
		const ihdr = Buffer.alloc(13);
		ihdr.writeUInt32BE(width, 0);
		ihdr.writeUInt32BE(height, 4);
		ihdr[8] = 8;
		ihdr[9] = 2;
		const raw = Buffer.alloc((width * 3 + 1) * height);
		const png = Buffer.concat([
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
			chunk("IHDR", ihdr),
			chunk("IDAT", deflateSync(raw)),
			chunk("IEND", Buffer.alloc(0)),
		]);
		const path = tempFile(png, "misnamed-screenshot.jpg");
		const tool = createReadTool(cleanExecutor, fileStore, {
			securityConfig: disabledSecurity,
			getImageResizeOptions: () => ({ maxWidth: 100, maxHeight: 100 }),
		});

		const result = await tool.execute("call", { path });
		expect(result.content).toHaveLength(2);
		const textBlock = result.content[0];
		const imageBlock = result.content[1];
		expect(textBlock?.type).toBe("text");
		expect(textBlock?.type === "text" ? textBlock.text : "").toContain(
			"[Image: original 120x60, displayed at 100x50. Multiply coordinates by 1.20 to map to original image.]",
		);
		expect(imageBlock?.type).toBe("image");
		if (imageBlock?.type === "image") {
			expect(["image/png", "image/jpeg"]).toContain(imageBlock.mimeType);
			expect(imageBlock.data.length).toBeGreaterThan(0);
		}
	}, 15_000);

	it("reads text with offset and limit, reports remaining lines, and rejects an offset past EOF", async () => {
		const path = tempFile("line1\nline2\nline3\nline4\nline5\n");
		const tool = makeTool();

		const result = await tool.execute("call", { path, offset: 2, limit: 2 });

		expect(result.details).toBeUndefined();
		expect(result.content).toEqual([
			{ type: "text", text: "line2\nline3\n\n[2 more lines in file. Use offset=4 to continue]" },
		]);

		const shortPath = tempFile("only\ntwo\n");
		const rejected = makeTool().execute("call", { path: shortPath, offset: 5 });
		await expect(rejected).rejects.toBeInstanceOf(RecoverableToolError);
		await expect(rejected).rejects.toThrow("Offset 5 is beyond end of file (2 lines total)");
	});

	it("reads empty files without inventing a line", async () => {
		const path = tempFile("", "empty.txt");
		const tool = makeTool();

		const result = await tool.execute("call", { path });

		expect(result.details).toBeUndefined();
		expect(result.content).toEqual([{ type: "text", text: "" }]);
	});

	it("truncates oversized reads and reports how to continue (byte-limited line, next offset)", async () => {
		const firstLine = "x".repeat(DEFAULT_MAX_BYTES + 256);
		const hugePath = tempFile(`${firstLine}\n`, "huge.txt");
		const hugeResult = await makeTool().execute("call", { path: hugePath });

		expect(hugeResult.details?.truncation?.firstLineExceedsLimit).toBe(true);
		expect(hugeResult.content[0]).toMatchObject({
			type: "text",
			text: expect.stringContaining(`Use bash: sed -n '1p' ${hugePath} | head -c`),
		});

		const longContent = Array.from({ length: DEFAULT_MAX_LINES + 10 }, (_, index) => `line ${index + 1}`).join("\n");
		const longPath = tempFile(longContent, "long.txt");
		const longResult = await makeTool().execute("call", { path: longPath });

		expect(longResult.details?.truncation?.truncated).toBe(true);
		expect(longResult.content[0]).toMatchObject({
			type: "text",
			text: expect.stringContaining(`Use offset=${DEFAULT_MAX_LINES + 1} to continue`),
		});
	});

	it("propagates a missing file as a recoverable error", async () => {
		const dir = tempDir();
		const tool = makeTool();

		await expect(tool.execute("call", { path: join(dir, "does-not-exist.txt") })).rejects.toThrow(
			"Failed to read file",
		);
	});

	it("renders a directory as a shallow tree", async () => {
		const dir = tempDir();
		mkdirSync(join(dir, "util"));
		writeFileSync(join(dir, "README.md"), "readme");
		writeFileSync(join(dir, "a.ts"), "a");
		writeFileSync(join(dir, "util", "b.ts"), "b");
		const tool = makeTool();

		const result = await tool.execute("call", { path: dir });
		expect(result.details).toBeUndefined();
		const text = result.content[0].type === "text" ? result.content[0].text : "";
		expect(text).toContain(`Directory: ${dir}`);
		expect(text).toContain("README.md");
		expect(text).toContain("a.ts");
		expect(text).toContain("util/");
		// A depth-1 file is indented under its parent directory.
		expect(text).toContain("  b.ts");
	});

	it("does not render descendants of a directory whose own line was elided (batch 2.4)", async () => {
		// A parent with more than the per-dir cap of children: entries past the cap are dropped,
		// and any subdirectory among them must not still have its children printed. Mutation check:
		// remove the `isUnderElidedParent` skip in renderDirectoryTree and `deep-child.ts` appears.
		const dir = tempDir();
		const big = join(dir, "big");
		mkdirSync(big);
		for (let i = 0; i < 20; i++) writeFileSync(join(big, `f${String(i).padStart(2, "0")}.ts`), "x");
		// A late-sorting subdirectory, guaranteed to be past the per-dir cap.
		mkdirSync(join(big, "zsub"));
		writeFileSync(join(big, "zsub", "deep-child.ts"), "x");
		const tool = makeTool();

		const result = await tool.execute("call", { path: dir });
		const text = result.content[0].type === "text" ? result.content[0].text : "";
		expect(text).toContain("[+"); // elision marker present
		expect(text).not.toContain("deep-child.ts");
	});

	it("converts a PDF to text and applies offset/limit, surfacing pdftotext failures as hints", async () => {
		const dir = tempDir();
		const path = join(dir, "doc.pdf");
		writeFileSync(path, "fake pdf bytes");
		const executor = new ScriptedExecutor([{ code: 0, stdout: "page one\npage two\npage three\n", stderr: "" }]);
		const tool = makeTool(executor);

		const result = await tool.execute("call", { path, limit: 2 });
		expect(executor.calls).toHaveLength(1);
		expect(executor.calls[0].command).toContain(`pdftotext -layout '${path}'`);
		const text = result.content[0].type === "text" ? result.content[0].text : "";
		expect(text).toContain("page one");
		expect(text).toContain("page two");
		expect(text).toContain("Use offset=3 to continue");

		const missing = makeTool(new ScriptedExecutor([{ code: 127, stdout: "", stderr: "" }]));
		await expect(missing.execute("call", { path })).rejects.toThrow(/pdftotext is not installed/);

		const scanned = makeTool(new ScriptedExecutor([{ code: 0, stdout: "   \n", stderr: "" }]));
		await expect(scanned.execute("call", { path })).rejects.toThrow(/scanned\/image-based/);
	});

	describe("large files (line-index sequential paging)", () => {
		it("pages sequentially through a large file, each page reusing the prior scan", async () => {
			const lineCount = 5000;
			const lines = Array.from({ length: lineCount }, (_, i) => `line-${i + 1}`);
			const path = tempFile(`${lines.join("\n")}\n`, "big.txt");
			const tool = makeTool();

			const page1 = await tool.execute("call", { path, offset: 1, limit: 500 });
			const text1 = page1.content[0].type === "text" ? page1.content[0].text : "";
			expect(text1).toContain("line-1\n");
			expect(text1).toContain("line-500");
			expect(text1).toContain("Use offset=501 to continue");

			const page2 = await tool.execute("call", { path, offset: 501, limit: 500 });
			const text2 = page2.content[0].type === "text" ? page2.content[0].text : "";
			expect(text2).toContain("line-501");
			expect(text2).toContain("line-1000");
			expect(text2).not.toContain("line-500\n");
		});

		it("reports an honest lower bound (of >= N) when it has not scanned to EOF", async () => {
			// Bigger than the byte-cap read window, so the tool's own read stops before EOF.
			const line = "y".repeat(200);
			const manyLines = Array.from({ length: 5000 }, () => line).join("\n");
			const path = tempFile(manyLines, "notexact.txt");
			const tool = makeTool();

			const result = await tool.execute("call", { path, offset: 1 });
			const text = result.content[0].type === "text" ? result.content[0].text : "";
			expect(text).toMatch(/of >=\d+/);
		});
	});
});

describe("resolveLineOffset", () => {
	const writeTemp = (content: string): string => {
		const dir = mkdtempSync(join(tmpdir(), "pipiclaw-line-index-"));
		dirs.push(dir);
		const path = join(dir, "file.txt");
		writeFileSync(path, content);
		return path;
	};

	it("resolves line offsets for a small file, including EOF-exact totals", async () => {
		const path = writeTemp("aa\nbb\ncc\n");
		const stat = (await fileStore.stat(path))!;
		expect(await resolveLineOffset(fileStore, path, stat, 1)).toEqual({ offset: 0, eof: false, knownLines: 1 });
		expect(await resolveLineOffset(fileStore, path, stat, 3)).toMatchObject({ offset: 6, eof: true, knownLines: 3 });
		expect(await resolveLineOffset(fileStore, path, stat, 4)).toMatchObject({
			offset: undefined,
			eof: true,
			knownLines: 3,
		});
		const noTrailingNewline = writeTemp("aa\nbb\ncc");
		const statNoNl = (await fileStore.stat(noTrailingNewline))!;
		expect(await resolveLineOffset(fileStore, noTrailingNewline, statNoNl, 100)).toMatchObject({
			knownLines: 3,
			eof: true,
			offset: undefined,
		});
	});

	it("does not rescan bytes already indexed on a later, further request", async () => {
		const padding = "z".repeat(200);
		const lineCount = 6_000;
		const path = writeTemp(`${Array.from({ length: lineCount }, (_, i) => `line-${i + 1}-${padding}`).join("\n")}\n`);
		const stat = (await fileStore.stat(path))!;
		const readBytesSpy = vi.spyOn(fileStore, "readBytes");
		const targetLine = Math.floor(lineCount / 2);
		await resolveLineOffset(fileStore, path, stat, targetLine);
		const callsForFirstScan = readBytesSpy.mock.calls.length;
		expect(callsForFirstScan).toBeGreaterThan(1);

		readBytesSpy.mockClear();
		const earlier = await resolveLineOffset(fileStore, path, stat, Math.floor(targetLine / 2));
		expect(earlier.offset).toBeDefined();
		expect(readBytesSpy).not.toHaveBeenCalled();

		readBytesSpy.mockClear();
		await resolveLineOffset(fileStore, path, stat, lineCount - 100);
		expect(readBytesSpy.mock.calls.length).toBeGreaterThan(0);
		expect(readBytesSpy.mock.calls.length).toBeLessThan(callsForFirstScan);
		readBytesSpy.mockRestore();
	});

	it("invalidates the index when the file's size or mtime changes", async () => {
		const path = writeTemp("a\nb\nc\n");
		const stat1 = (await fileStore.stat(path))!;
		await resolveLineOffset(fileStore, path, stat1, 3);
		writeFileSync(path, "a\nb\nc\nd\ne\n");
		const stat2 = (await fileStore.stat(path))!;
		expect(stat2.size).not.toBe(stat1.size);
		const result = await resolveLineOffset(fileStore, path, stat2, 5);
		expect(result.offset).toBeDefined();
		expect(result.knownLines).toBe(5);
	});
});

describe("truncate utilities", () => {
	it("formats sizes and truncates from the head by line count and byte limit", () => {
		expect(formatSize(999)).toBe("999B");
		expect(formatSize(1536)).toBe("1.5KB");
		expect(formatSize(2 * 1024 * 1024)).toBe("2.0MB");
		expect(truncateHead("a\nb\nc", { maxLines: 2, maxBytes: 100 })).toMatchObject({
			content: "a\nb",
			truncated: true,
			truncatedBy: "lines",
			outputLines: 2,
		});
		expect(truncateHead("12345\n67890", { maxLines: 10, maxBytes: 8 })).toMatchObject({
			content: "12345",
			truncated: true,
			truncatedBy: "bytes",
			firstLineExceedsLimit: false,
		});
		expect(truncateHead("abcdefghij", { maxBytes: 5 })).toMatchObject({
			content: "",
			truncated: true,
			truncatedBy: "bytes",
			firstLineExceedsLimit: true,
		});
	});

	it("truncates from the tail and can keep a partial last line", () => {
		expect(truncateTail("a\nb\nc", { maxLines: 2, maxBytes: 100 })).toMatchObject({
			content: "b\nc",
			truncated: true,
			truncatedBy: "lines",
			outputLines: 2,
		});
		expect(truncateTail("abcdefghij", { maxBytes: 4 })).toMatchObject({
			truncated: true,
			truncatedBy: "bytes",
			lastLinePartial: true,
			content: "ghij",
		});
	});

	it("blocks sensitive paths before invoking the executor or reading bytes", async () => {
		const root = mkdtempSync(join(tmpdir(), "pipiclaw-read-sec-"));
		dirs.push(root);
		const homeDir = join(root, "home");
		const workspaceDir = join(homeDir, "workspace");
		mkdirSync(join(homeDir, ".ssh"), { recursive: true });
		mkdirSync(workspaceDir, { recursive: true });
		writeFileSync(join(homeDir, ".ssh", "id_rsa"), "private", "utf-8");

		const executor = new RecordingExecutor();
		const recordingStore = new RecordingFileStore();
		const tool = createReadTool(executor, recordingStore, {
			securityConfig: DEFAULT_SECURITY_CONFIG,
			securityContext: { agentWorkspaceDir: workspaceDir, homeDir, cwd: workspaceDir },
		});
		await expect(tool.execute("call", { path: join(homeDir, ".ssh", "id_rsa") })).rejects.toThrow("Path blocked");
		expect(executor.calls).toEqual([]);
		expect(recordingStore.calls).toEqual([]);
	});
});
