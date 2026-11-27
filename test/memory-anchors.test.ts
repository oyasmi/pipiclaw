import { describe, expect, it } from "vitest";
import { extractAnchors, findUnanchored } from "../src/memory/anchors.js";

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
