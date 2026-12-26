import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BUNDLED_WEB_DIR } from "../../../src/paths.js";
import { createWebApiHarness, reply, WEBAPI_DESK, type WebApiHarness } from "../../support/webapi-harness.js";

const VALID_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAP0lEQVR42u3PMQEAAAwCoNm/9HI4gEE1kFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVfw+y7wF/+mK+qQAAAABJRU5ErkJggg==",
	"base64",
);

function findChromium(): string | undefined {
	const envPath = process.env.PIPICLAW_CHROMIUM_PATH?.trim();
	if (envPath && existsSync(envPath)) return envPath;
	const candidates = [
		join(homedir(), ".cache/ms-playwright/chromium-1259/chrome-linux64/chrome"),
		join(homedir(), ".cache/ms-playwright/chromium-1259/chrome-linux/chrome"),
	];
	return candidates.find((p) => existsSync(p));
}

const chromiumPath = findChromium();
const playwrightCorePath = join(process.cwd(), "web", "node_modules", "playwright-core");
const browserReady = Boolean(chromiumPath && existsSync(playwrightCorePath));
const require = createRequire(import.meta.url);

describe.skipIf(!browserReady)("E2E browser: Web Console Playwright Chromium smoke", () => {
	let harness: WebApiHarness | undefined;

	afterEach(async () => {
		await harness?.shutdown();
		harness = undefined;
	});

	it("walks through login, chat streaming, send_media inline image, Markdown preview + PipiView raw link, context inspector, slash menu, theme toggle, persistence across reload, with 0 CDN requests and 0 console errors", async () => {
		// Regression class: full browser integration (HttpOnly cookie + WS + SSE + zero external CDN).
		// Mutation check: breaking cookie Set-Cookie or static SPA serving causes login or reload assertions to fail.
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

		const { chromium } = require(playwrightCorePath) as {
			chromium: { launch(opts: Record<string, unknown>): Promise<any> };
		};
		const browser = await chromium.launch({
			executablePath: chromiumPath,
			headless: true,
			args: ["--no-sandbox", "--disable-dev-shm-usage"],
		});

		const externalRequests: string[] = [];
		const consoleErrors: string[] = [];
		const pageErrors: string[] = [];

		try {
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

			const baseUrl = `http://127.0.0.1:${harness.port}`;
			await page.goto(baseUrl, { waitUntil: "networkidle" });

			// 1. Direct local loopback (127.0.0.1) skips login unlock screen and enters workbench directly as `local`
			await page.getByPlaceholder(/输入消息/).waitFor({ state: "visible", timeout: 10_000 });
			expect(await page.getByLabel(/访问密钥/).count()).toBe(0);

			// Select `e2e` desk from the sidebar desk switcher (local principal sees all desks)
			await page
				.locator("aside")
				.getByRole("button", { name: /全部工位/ })
				.click();
			await page.getByRole("menuitem", { name: new RegExp(`^${WEBAPI_DESK}`) }).click();

			// 2. Slash command menu opens on "/" with name-prefix match ranked first
			const composer = page.getByPlaceholder(/输入消息/);
			// Mutation verified 2026-12-26. Keeping a blank gateway name invalidates the catalog and fails the model assertion.
			// Settings writes must survive a fresh read while leaving the chat draft untouched.
			await composer.fill("draft");
			await page.locator("aside").getByRole("button", { name: "设置", exact: true }).click();
			const dialog = page.getByRole("dialog");
			const click = (name: string) => dialog.getByRole("button", { name, exact: true }).click({ timeout: 4000 });
			await dialog.getByRole("heading", { name: "状态", exact: true }).waitFor({ timeout: 4000 });
			await click("模型供应商");
			await click("添加供应商");
			await dialog.getByRole("button", { name: /自定义供应商/ }).click({ timeout: 4000 });
			await dialog.getByLabel("供应商 ID").fill("browser-test");
			await dialog.getByLabel("服务地址").fill("http://127.0.0.1:9/v1");
			await dialog.getByLabel("API Key").fill("fixture-key");
			await dialog.getByLabel("模型 ID").fill("test/chat");
			await click("保存");
			await dialog.getByRole("button", { name: /browser-test/ }).waitFor({ timeout: 4000 });
			expect(readFileSync(join(harness.homeDir, "models.json"), "utf8")).toContain("test/chat");
			const available = await (await page.request.get(`${baseUrl}/v1/console/models`)).json();
			expect(available.models).toContainEqual(expect.objectContaining({ ref: "browser-test/test/chat" }));
			await page.setViewportSize({ width: 375, height: 740 });
			await click("返回设置");
			await click("MCP 服务器");
			await click("添加服务器");
			await dialog.getByLabel("服务器名称").fill("browser-http");
			await dialog.getByLabel("服务地址").fill("http://127.0.0.1:9/mcp");
			await click("保存");
			await dialog.getByRole("heading", { name: "browser-http" }).waitFor({ timeout: 4000 });
			expect(readFileSync(join(harness.homeDir, "config.jsonc"), "utf8")).toContain("browser-http");
			await page.keyboard.press("Escape");
			await dialog.waitFor({ state: "hidden", timeout: 4000 });
			await page.setViewportSize({ width: 1366, height: 860 });
			expect(await composer.inputValue()).toBe("draft");
			expect(harness.model.requests).toHaveLength(0);
			await composer.fill("/ta");
			await page.getByRole("listbox", { name: "斜杠命令补全" }).waitFor({ state: "visible", timeout: 5_000 });
			expect(await page.getByRole("option", { name: /^\/tasks/ }).isVisible()).toBe(true);
			await composer.fill("");

			// 3. Send message -> receive tool call, inline screenshot, and Markdown answer with README.md chip
			await composer.fill("SHOW_WORKBENCH_DEMO");
			await composer.press("Enter");
			await page.locator("main").getByText("已完成验证").waitFor({ state: "visible", timeout: 15_000 });

			// Verify inline image decoded properly
			const img = page.locator('img[alt="shot.png"]');
			await img.waitFor({ state: "visible", timeout: 10_000 });
			const naturalWidth = await img.evaluate((el: { naturalWidth: number }) => el.naturalWidth);
			expect(naturalWidth).toBeGreaterThan(0);

			// 4. Click README.md chip -> Right Inspector opens Document Preview + PipiView raw link
			await page.getByRole("button", { name: "README.md", exact: true }).click();
			await page.getByText("Workbench Guide").waitFor({ state: "visible", timeout: 10_000 });
			const rawLink = page.getByRole("link", { name: "在新标签打开原文件" }).last();
			expect(await rawLink.getAttribute("href")).toBe(`/v1/console/desks/${WEBAPI_DESK}/raw/cwd/README.md`);

			// Optional visual capture when env var is set
			const shotDir = process.env.PIPICLAW_UI_SHOT_DIR?.trim();
			if (shotDir) {
				mkdirSync(shotDir, { recursive: true });
				await page.screenshot({ path: join(shotDir, "web-console-light.png") });
			}

			// 5. Switch Right Inspector to Context & Usage tab
			await page.getByRole("tab", { name: "上下文" }).click();
			await page.getByText("系统提示词总量").waitFor({ state: "visible", timeout: 10_000 });

			// 6. Toggle dark theme & verify html.dark flips on first click, then collapse/expand sidebar via Ctrl+B
			type BrowserDocGlobal = { document: { documentElement: { classList: { contains(name: string): boolean } } } };
			const isDark = () =>
				page.evaluate(() =>
					(globalThis as unknown as BrowserDocGlobal).document.documentElement.classList.contains("dark"),
				);
			const darkBefore = await isDark();
			await page.getByTitle(/切换主题/).click();
			const darkAfter = await isDark();
			expect(darkAfter).toBe(!darkBefore);
			if (shotDir) {
				await page.getByRole("tab", { name: "README.md" }).click();
				await page.screenshot({ path: join(shotDir, "web-console-dark.png") });
			}
			await page.keyboard.press("Control+b");
			expect(await page.locator("aside").count()).toBe(0);
			await page.keyboard.press("Control+b");
			expect(await page.locator("aside").count()).toBe(1);

			// 7. Page reload stays authenticated seamlessly on local loopback
			await page.reload({ waitUntil: "networkidle" });
			await page.getByPlaceholder(/输入消息/).waitFor({ state: "visible", timeout: 10_000 });
			await page.locator("main").getByText("已完成验证").waitFor({ state: "visible", timeout: 10_000 });

			expect(externalRequests).toEqual([]);
			expect(consoleErrors).toEqual([]);
			expect(pageErrors).toEqual([]);
			await context.close();

			// 8. Remote/proxied browser context (X-Forwarded-For) still requires pk_ key login & persists via HttpOnly cookie
			const remoteContext = await browser.newContext({
				viewport: { width: 1366, height: 860 },
				extraHTTPHeaders: { "x-forwarded-for": "203.0.113.10" },
			});
			const remotePage = await remoteContext.newPage();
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
			await remoteContext.close();
		} finally {
			await browser.close();
		}
	});
});
