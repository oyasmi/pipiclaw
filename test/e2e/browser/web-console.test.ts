import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { BUNDLED_WEB_DIR } from "../../../src/paths.js";
import { renderTaskDocument } from "../../../src/tasks/contract.js";
import { appendOptimizeRecord } from "../../../src/tasks/optimize-ledger.js";
import { createWebApiHarness, reply, WEBAPI_DESK, type WebApiHarness } from "../../support/webapi-harness.js";

const VALID_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAP0lEQVR42u3PMQEAAAwCoNm/9HI4gEE1kFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVfw+y7wF/+mK+qQAAAABJRU5ErkJggg==",
	"base64",
);

const playwrightCorePath = join(process.cwd(), "node_modules", "playwright-core");
const require = createRequire(import.meta.url);

const CHROMIUM_REL_PATHS = [
	join("chrome-linux64", "chrome"),
	join("chrome-linux", "chrome"),
	join("chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
	join("chrome-mac-x64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
	join("chrome-mac", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
	join("chrome-mac-arm64", "Chromium.app", "Contents", "MacOS", "Chromium"),
	join("chrome-mac-x64", "Chromium.app", "Contents", "MacOS", "Chromium"),
	join("chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"),
];

function findChromium(): string | undefined {
	const envPath = process.env.PIPICLAW_CHROMIUM_PATH?.trim();
	if (envPath && existsSync(envPath)) return envPath;

	const cacheRoots = new Set<string>();
	const customCache = process.env.PLAYWRIGHT_BROWSERS_PATH?.trim();
	if (customCache && customCache !== "0") cacheRoots.add(customCache);
	cacheRoots.add(join(homedir(), ".cache", "ms-playwright"));
	cacheRoots.add(join(homedir(), "Library", "Caches", "ms-playwright"));

	for (const root of cacheRoots) {
		if (!existsSync(root)) continue;
		let dirs: { name: string; version: number }[] = [];
		try {
			dirs = readdirSync(root, { withFileTypes: true })
				.filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
				.map((entry) => {
					const match = /^chromium-(\d+)$/.exec(entry.name);
					return match ? { name: entry.name, version: Number(match[1]) } : undefined;
				})
				.filter((item): item is { name: string; version: number } => item !== undefined)
				.sort((a, b) => b.version - a.version);
		} catch {
			continue;
		}
		for (const dir of dirs) {
			for (const rel of CHROMIUM_REL_PATHS) {
				const candidate = join(root, dir.name, rel);
				if (existsSync(candidate)) return candidate;
			}
		}
	}

	if (existsSync(playwrightCorePath)) {
		try {
			const { chromium } = require(playwrightCorePath) as {
				chromium?: { executablePath?: () => string };
			};
			const resolved = chromium?.executablePath?.();
			if (resolved && existsSync(resolved)) return resolved;
		} catch {
			// Fall through when playwright-core cannot resolve a bundled executable.
		}
	}

	return undefined;
}

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "Test",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test",
			GIT_COMMITTER_EMAIL: "test@example.com",
		},
	}).trim();
}

const chromiumPath = findChromium();
const browserReady = Boolean(chromiumPath && existsSync(playwrightCorePath));

if (process.env.PIPICLAW_REQUIRE_BROWSER === "1" && !browserReady) {
	throw new Error(
		`PIPICLAW_REQUIRE_BROWSER=1 is set, but Playwright Chromium is unavailable (playwright-core=${existsSync(playwrightCorePath)}, chromium=${chromiumPath ?? "not found"}). Run "npx playwright-core install chromium" or set PIPICLAW_CHROMIUM_PATH.`,
	);
}

describe.skipIf(!browserReady)("E2E browser: Web Console Playwright Chromium smoke", () => {
	let browser: any;
	let harness: WebApiHarness | undefined;
	const temps: string[] = [];

	beforeAll(async () => {
		const { chromium } = require(playwrightCorePath) as {
			chromium: { launch(opts: Record<string, unknown>): Promise<any> };
		};
		browser = await chromium.launch({
			executablePath: chromiumPath,
			headless: true,
			args: ["--no-sandbox", "--disable-dev-shm-usage"],
		});
	});

	afterEach(async () => {
		await harness?.shutdown();
		harness = undefined;
		for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
		delete process.env.PIPICLAW_BROWSER_HOOK_SECRET;
	});

	afterAll(async () => {
		await browser?.close();
	});

	it("walks through workbench login, chat streaming, send_media inline image, Markdown preview, context inspector, slash menu, theme toggle, reload persistence, and remote cookie login with 0 CDN requests and 0 console errors", async () => {
		// Regression class: full browser integration (HttpOnly cookie + WS + SSE + zero external CDN).
		harness = await createWebApiHarness({
			persistKeysFile: true,
			web: { enabled: true, staticDir: BUNDLED_WEB_DIR },
			beforeBoot: (homeDir) => {
				const deskDir = join(homeDir, "workspace", `desk-${WEBAPI_DESK}`);
				writeFileSync(
					join(deskDir, "README.md"),
					"# Workbench Guide\n\nThis markdown file is served via `/raw/cwd/README.md`.\n\n```ts\nexport const ready = true;\n```\n",
				);
				writeFileSync(join(deskDir, "shot.png"), VALID_PNG);
			},
		});

		harness.model.script.route({
			name: "browser-shot-and-md",
			when: (r) => r.isMainTurn && r.lastUserText.includes("SHOW_WORKBENCH_DEMO"),
			respond: [
				reply.toolCall("send_media", { path: "shot.png" }),
				reply.text("已完成验证，请查阅文档 `README.md` 以及上方截图。"),
			],
		});

		const externalRequests: string[] = [];
		const consoleErrors: string[] = [];
		const pageErrors: string[] = [];
		const context = await browser.newContext({ viewport: { width: 1366, height: 860 } });
		const page = await context.newPage();
		page.on("request", (req: { url(): string }) => {
			const u = req.url();
			if (u.startsWith("http://") || u.startsWith("https://")) {
				const parsed = new URL(u);
				if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
					externalRequests.push(u);
				}
			}
		});
		page.on("console", (msg: { type(): string; text(): string }) => {
			if (msg.type() === "error") consoleErrors.push(msg.text());
		});
		page.on("pageerror", (err: Error) => {
			pageErrors.push(err.message);
		});

		try {
			const baseUrl = `http://127.0.0.1:${harness.port}`;
			await page.goto(baseUrl, { waitUntil: "networkidle" });

			// Direct local loopback skips login unlock screen and enters workbench directly as `local`.
			await page.getByPlaceholder(/输入消息/).waitFor({ state: "visible", timeout: 10_000 });
			expect(await page.getByLabel(/访问密钥/).count()).toBe(0);

			await page
				.locator("aside")
				.getByRole("button", { name: /全部工位/ })
				.click();
			await page.getByRole("menuitem", { name: new RegExp(`^${WEBAPI_DESK}`) }).click();

			// Slash command menu opens on "/" with name-prefix match ranked first.
			const composer = page.getByPlaceholder(/输入消息/);
			await composer.fill("/ta");
			await page.getByRole("listbox", { name: "斜杠命令补全" }).waitFor({ state: "visible", timeout: 5_000 });
			expect(await page.getByRole("option", { name: /^\/tasks/ }).isVisible()).toBe(true);
			await composer.fill("");

			// Send message -> tool call, inline screenshot, and Markdown answer with README.md chip.
			await composer.fill("SHOW_WORKBENCH_DEMO");
			await composer.press("Enter");
			await page.locator("main").getByText("已完成验证").waitFor({ state: "visible", timeout: 15_000 });

			const img = page.locator('img[alt="shot.png"]');
			await img.waitFor({ state: "visible", timeout: 10_000 });
			expect(await img.evaluate((el: { naturalWidth: number }) => el.naturalWidth)).toBeGreaterThan(0);

			await page.getByRole("button", { name: "README.md", exact: true }).click();
			await page.getByText("Workbench Guide").waitFor({ state: "visible", timeout: 10_000 });
			const rawLink = page.getByRole("link", { name: "在新标签打开原文件" }).last();
			expect(await rawLink.getAttribute("href")).toBe(`/v1/console/desks/${WEBAPI_DESK}/raw/cwd/README.md`);

			const shotDir = process.env.PIPICLAW_UI_SHOT_DIR?.trim();
			if (shotDir) {
				mkdirSync(shotDir, { recursive: true });
				await page.screenshot({ path: join(shotDir, "web-console-light.png") });
			}

			await page.getByRole("tab", { name: "上下文" }).click();
			await page.getByText("系统提示词总量").waitFor({ state: "visible", timeout: 10_000 });

			type BrowserDocGlobal = { document: { documentElement: { classList: { contains(name: string): boolean } } } };
			const isDark = () =>
				page.evaluate(() =>
					(globalThis as unknown as BrowserDocGlobal).document.documentElement.classList.contains("dark"),
				);
			const darkBefore = await isDark();
			await page.getByTitle(/切换主题/).click();
			expect(await isDark()).toBe(!darkBefore);
			if (shotDir) {
				await page.getByRole("tab", { name: "README.md" }).click();
				await page.screenshot({ path: join(shotDir, "web-console-dark.png") });
			}
			await page.keyboard.press("Control+b");
			expect(await page.locator("aside").count()).toBe(0);
			await page.keyboard.press("Control+b");
			expect(await page.locator("aside").count()).toBe(1);

			await page.reload({ waitUntil: "networkidle" });
			await page.getByPlaceholder(/输入消息/).waitFor({ state: "visible", timeout: 10_000 });
			await page.locator("main").getByText("已完成验证").waitFor({ state: "visible", timeout: 10_000 });

			expect(externalRequests).toEqual([]);
			expect(consoleErrors).toEqual([]);
			expect(pageErrors).toEqual([]);
			await context.close();

			// Remote/proxied context requires pk_ key login & restricts global settings tabs.
			const remoteContext = await browser.newContext({
				viewport: { width: 1366, height: 860 },
				extraHTTPHeaders: { "x-forwarded-for": "203.0.113.10" },
			});
			const remotePage = await remoteContext.newPage();
			try {
				await remotePage.goto(baseUrl, { waitUntil: "networkidle" });
				await remotePage.getByLabel(/访问密钥/).fill(harness.key);
				await remotePage.getByRole("button", { name: "解锁工作台" }).click();
				await remotePage.getByPlaceholder(/输入消息/).waitFor({ state: "visible", timeout: 10_000 });
				await remotePage.reload({ waitUntil: "networkidle" });
				await remotePage.getByPlaceholder(/输入消息/).waitFor({ state: "visible", timeout: 10_000 });
				await remotePage.keyboard.press("Control+,");
				const prefs = remotePage.getByRole("dialog");
				await prefs.getByLabel("主题").waitFor({ timeout: 4000 });
				expect(await prefs.getByRole("navigation").getByRole("button").count()).toBe(1);
			} finally {
				await remoteContext.close();
			}
		} finally {
			await context.close().catch(() => {});
		}
	});

	it("walks through Tasks 30s decision, Optimize SVG -> Git Diff Unified/Side-by-Side, Runs/Jobs log & cancel, Memory forget, Trigger redaction, and MCP status with 0 CDN requests and 0 console errors", async () => {
		// Regression class: full browser control tower + SSE live refresh + zero external CDN + zero secret leak.
		const secretPlaintext = "BROWSER_SECRET_NEVER_EXPOSE_443322";
		process.env.PIPICLAW_BROWSER_HOOK_SECRET = secretPlaintext;

		const repoTmp = mkdtempSync(join(tmpdir(), "pipiclaw-browser-opt-"));
		temps.push(repoTmp);
		const repoDir = join(repoTmp, "repo");
		const wtDir = join(repoTmp, "wt-opt");
		mkdirSync(repoDir, { recursive: true });
		git(repoDir, ["init", "-b", "main"]);
		writeFileSync(join(repoDir, "kernel.ts"), "export function runKernel() {\n  return 100;\n}\n");
		git(repoDir, ["add", "."]);
		git(repoDir, ["commit", "-m", "baseline"]);
		const baseHead = git(repoDir, ["rev-parse", "HEAD"]);

		git(repoDir, ["worktree", "add", "-b", "opt/kernel", wtDir, baseHead]);
		writeFileSync(join(wtDir, "kernel.ts"), "export function runKernel() {\n  return 42;\n}\n");
		git(wtDir, ["add", "kernel.ts"]);
		git(wtDir, ["commit", "-m", "trial 1 optimization"]);
		const r1Sha = git(wtDir, ["rev-parse", "HEAD"]);

		harness = await createWebApiHarness({
			services: true,
			web: { enabled: true, staticDir: BUNDLED_WEB_DIR },
			beforeBoot: (homeDir) => {
				const cfgPath = join(homeDir, "config.jsonc");
				const existing = JSON.parse(readFileSync(cfgPath, "utf-8")) as Record<string, unknown>;
				existing.tools = {
					...(existing.tools as Record<string, unknown> | undefined),
					mcp: {
						servers: {
							demo_mcp: {
								transport: "http",
								url: "http://127.0.0.1:1/idle-mcp",
								enabled: true,
								description: "Demo idle MCP server",
							},
						},
					},
				};
				writeFileSync(cfgPath, `${JSON.stringify(existing, null, 2)}\n`);

				const deskDir = join(homeDir, "workspace", `desk-${WEBAPI_DESK}`);
				mkdirSync(join(deskDir, "tasks"), { recursive: true });
				mkdirSync(join(deskDir, "memory"), { recursive: true });
				mkdirSync(join(deskDir, "journal"), { recursive: true });
				mkdirSync(join(deskDir, "events"), { recursive: true });

				writeFileSync(
					join(deskDir, "tasks", "opt-kernel.md"),
					renderTaskDocument(
						{
							state: "paused",
							paused: { by: "user", reason: "等待人类审阅 R1 改动", at: "2026-12-25T10:05:00+08:00" },
							mode: "optimize",
							usage: { startedAt: "2026-12-25T10:00:00+08:00", steps: 2, usd: 0.04, usdEstimated: false },
							budget: { steps: 20, usd: 10 },
							optimization: {
								repoRoot: repoDir,
								worktreePath: wtDir,
								branch: "opt/kernel",
								baseHead,
								direction: "min",
								targetScore: 40,
								minDelta: 1,
								maxPlateau: 3,
								maxPivots: 2,
								evalCommand: "node bench.js",
								evalTimeoutSec: 30,
								immutablePaths: ["bench.js"],
								baselineScore: 100,
								incumbent: { round: 1, score: 42, sha: r1Sha },
								trials: { total: 3, kept: 2, reverted: 1, evalErrors: 0 },
								plateau: 1,
								pivots: 0,
							},
						},
						"# Kernel 延迟优化\n\n## Goal\n把 kernel 耗时降到 40ms 以内。\n",
					),
				);

				writeFileSync(
					join(deskDir, "memory", "prefer-vitest.md"),
					"---\nname: prefer-vitest\ndescription: 单元测试统一使用 Vitest\ntype: user\nsource: user\ncreated: 2026-12-20\nupdated: 2026-12-25\n---\n\n测试框架首选 Vitest。\n",
				);
				writeFileSync(join(deskDir, "journal", "2026-12-25.md"), "# 2026-12-25\n\n- 完成 Kernel 优化基准测试。\n");
				writeFileSync(
					join(deskDir, "events", "ci-webhook.json"),
					JSON.stringify(
						{
							type: "trigger",
							channelId: "webapi:conv_demo",
							text: "收到 CI 构建告警",
							trigger: {
								auth: "hmac-sha256",
								secretEnv: "PIPICLAW_BROWSER_HOOK_SECRET",
								signatureHeader: "x-hub-signature-256",
								dedupeWindowSec: 300,
							},
						},
						null,
						2,
					),
				);
			},
		});

		const deskDir = join(harness.workspaceDir, `desk-${WEBAPI_DESK}`);
		await appendOptimizeRecord(deskDir, "opt-kernel", {
			kind: "baseline",
			baseHead,
			branch: "opt/kernel",
			worktreePath: wtDir,
			immutableHashes: { "bench.js": "sha256:123" },
		});
		await appendOptimizeRecord(deskDir, "opt-kernel", {
			kind: "trial",
			round: 0,
			hypothesis: "基线测量",
			changeSummary: "baseline",
			outcome: "kept",
			score: 100,
			sha: baseHead,
			durationMs: 1000,
		});
		await appendOptimizeRecord(deskDir, "opt-kernel", {
			kind: "trial",
			round: 1,
			hypothesis: "减少冗余内存分配",
			changeSummary: "return 42",
			outcome: "kept",
			score: 42,
			deltaFromIncumbent: -58,
			sha: r1Sha,
			durationMs: 1100,
		});
		await appendOptimizeRecord(deskDir, "opt-kernel", {
			kind: "trial",
			round: 2,
			hypothesis: "过度展开循环导致回退",
			changeSummary: "unroll",
			outcome: "reverted",
			score: 88,
			durationMs: 950,
		});

		const baseUrl = `http://127.0.0.1:${harness.port}`;
		const convCreate = await fetch(`${baseUrl}/v1/conversations`, {
			method: "POST",
			headers: { authorization: `Bearer ${harness.key}`, "content-type": "application/json" },
			body: JSON.stringify({}),
		});
		const convId = ((await convCreate.json()) as { id: string }).id;
		await fetch(`${baseUrl}/v1/console/conversations/${convId}/bind-desk`, {
			method: "POST",
			headers: { authorization: `Bearer ${harness.key}`, "content-type": "application/json" },
			body: JSON.stringify({ desk: WEBAPI_DESK }),
		});

		writeFileSync(
			join(deskDir, "tasks", "ask-release.md"),
			renderTaskDocument(
				{
					state: "waiting",
					waiting: { kind: "user", question: "是否立即发布 v0.9.9 候选包？", since: "2026-12-25T10:15:00+08:00" },
					channel: `webapi:${convId}`,
					usage: { startedAt: "2026-12-25T10:10:00+08:00", steps: 1, usd: 0.02, usdEstimated: false },
					budget: { steps: 10, usd: 5 },
				},
				"# 发布审批任务\n\n## Goal\n确认后自动完成发布打包\n\n## DoD\n- [x] 已获发布审批\n",
			),
		);

		harness.model.script.route({
			name: "complete-ask-release",
			when: (r) => r.messages.some((m) => m.content.includes("批准立即发布")),
			respond: [
				reply.toolCall("task_report", { text: "已获发布审批，打包发布完成。" }),
				reply.toolCall("task_close", {
					id: "ask-release",
					outcome: "complete",
					note: "已收到发布批准，任务完成。",
				}),
				reply.text("完成"),
			],
		});

		const liveJob = await harness.runtime.jobs
			.get(WEBAPI_DESK)
			.start("printf 'BROWSER_JOB_STREAM_READY\\n' && sleep 120", "long-build-watch", 180, {
				channelId: `webapi:${convId}`,
			});

		const externalRequests: string[] = [];
		const consoleErrors: string[] = [];
		const pageErrors: string[] = [];
		const shotDir = process.env.PIPICLAW_UI_SHOT_DIR?.trim();
		if (shotDir) mkdirSync(shotDir, { recursive: true });

		const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
		const page = await context.newPage();
		page.on("request", (req: { url(): string }) => {
			const u = req.url();
			if (u.startsWith("http://") || u.startsWith("https://")) {
				const parsed = new URL(u);
				if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
					externalRequests.push(u);
				}
			}
		});
		page.on("console", (msg: { type(): string; text(): string }) => {
			if (msg.type() === "error") consoleErrors.push(msg.text());
		});
		page.on("pageerror", (err: Error) => {
			pageErrors.push(err.message);
		});

		try {
			await page.goto(baseUrl, { waitUntil: "networkidle" });
			await page.getByTestId("nav-tasks").waitFor({ state: "visible", timeout: 10_000 });
			await page
				.locator("aside")
				.getByRole("button", { name: /全部工位/ })
				.click();
			await page.getByRole("menuitem", { name: new RegExp(`^${WEBAPI_DESK}`) }).click();

			await page.getByTestId("nav-tasks").click();
			const decisionCard = page.getByTestId("task-decision-card-ask-release");
			await decisionCard.waitFor({ state: "visible", timeout: 10_000 });
			if (shotDir) await page.screenshot({ path: join(shotDir, "084-tasks-decision.png") });
			await decisionCard.getByPlaceholder(/输入答复/).fill("批准立即发布");
			await decisionCard.getByRole("button", { name: "回复" }).click();
			await decisionCard.waitFor({ state: "detached", timeout: 20_000 });

			await page.getByTestId("task-decision-card-opt-kernel").getByText("Kernel 延迟优化").click();
			await page.getByRole("tab", { name: /实验曲线/ }).click();
			const pointR1 = page.getByTestId("optimize-point-r1");
			await pointR1.waitFor({ state: "visible", timeout: 10_000 });
			if (shotDir) await page.screenshot({ path: join(shotDir, "084-optimize-curve.png") });
			await pointR1.click();
			await page.getByText(/return 42/).waitFor({ state: "visible", timeout: 10_000 });
			await page.getByRole("button", { name: "分栏对比" }).click();
			await page.getByText(/- {2}return 100;/).waitFor({ state: "visible", timeout: 5_000 });
			if (shotDir) await page.screenshot({ path: join(shotDir, "084-worktree-diff-split.png") });

			await page.getByTestId("nav-runs").click();
			await page.getByRole("tab", { name: /后台作业/ }).click();
			const jobCard = page.getByTestId(`job-card-${liveJob.id}`);
			await jobCard.waitFor({ state: "visible", timeout: 10_000 });
			await jobCard.getByRole("button", { name: "查看日志" }).click();
			await page
				.getByText("BROWSER_JOB_STREAM_READY", { exact: true })
				.waitFor({ state: "visible", timeout: 10_000 });
			if (shotDir) await page.screenshot({ path: join(shotDir, "084-runs-jobs-log-dock.png") });
			await jobCard.getByRole("button", { name: "取消" }).click();
			await jobCard.getByText("已取消").waitFor({ state: "visible", timeout: 10_000 });

			await page.getByTestId("nav-memory").click();
			const memRow = page.getByText("单元测试统一使用 Vitest").first();
			await memRow.waitFor({ state: "visible", timeout: 10_000 });
			await memRow.click();
			await page.getByRole("button", { name: "遗忘" }).click();
			await page.getByRole("button", { name: "确认遗忘" }).click();
			await page
				.getByText(/暂无长期记忆/)
				.first()
				.waitFor({ state: "visible", timeout: 10_000 });

			await page.getByTestId("nav-events").click();
			const eventRow = page.getByText(`/v1/triggers/${WEBAPI_DESK}/ci-webhook`).first();
			await eventRow.waitFor({ state: "visible", timeout: 10_000 });
			await eventRow.click();
			await page.getByText("PIPICLAW_BROWSER_HOOK_SECRET").first().waitFor({ state: "visible", timeout: 10_000 });
			const eventsText = await page.locator("body").innerText();
			expect(eventsText).toContain("PIPICLAW_BROWSER_HOOK_SECRET");
			expect(eventsText).not.toContain(secretPlaintext);
			if (shotDir) await page.screenshot({ path: join(shotDir, "084-events-triggers.png") });

			await page.getByTestId("nav-skills-mcp").click();
			const mcpCard = page.getByTestId("mcp-card-demo_mcp");
			await mcpCard.waitFor({ state: "visible", timeout: 10_000 });
			expect(await mcpCard.innerText()).toContain("待连接（按需启动）");
			if (shotDir) await page.screenshot({ path: join(shotDir, "084-skills-mcp.png") });

			expect(externalRequests).toEqual([]);
			expect(consoleErrors).toEqual([]);
			expect(pageErrors).toEqual([]);
		} finally {
			await context.close();
		}
	});
});
