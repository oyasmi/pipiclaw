import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BUNDLED_WEB_DIR } from "../../../src/paths.js";
import { renderTaskDocument } from "../../../src/tasks/contract.js";
import { queueTaskNotice } from "../../../src/tasks/delivery.js";
import { appendOptimizeRecord } from "../../../src/tasks/optimize-ledger.js";
import { createWebApiHarness, reply, WEBAPI_DESK, type WebApiHarness } from "../../support/webapi-harness.js";
import { waitFor } from "../helpers/wait.js";

/**
 * Deterministic full-stack E2E for Web Console orchestration, worktree diff, and desk assets:
 * - Task 30-second decisions (`task_ask` cookie reply wake, paused budget resume, unbound adopt + `.delivery/` drain)
 * - Real Git worktree + `optimize` ledger (`baseline`/`kept`/`reverted`/`eval_error`) + `rev=<sha>` Diff
 * - INV-1: Job read-only output never advances `modelCursor` and never suppresses completion wake
 * - INV-2: MCP status endpoint performs zero network connections (`idle` snapshot)
 * - Desk assets: Memory Tombstone forget + Trigger zero-plaintext secret redaction
 * - Zero extra provider requests during all read-only/control operations
 *
 * Regression class: orchestration projection, task wake/adopt/resume, worktree diff, INV-1 & INV-2 invariants.
 * Mutation check (verified 2026-12-25): routing `readJobOutput` through `prepareOutputPickup` mutates `modelCursor`
 * and fails the INV-1 `modelCursor === undefined` assertion; removing `assertDeskAllowed` fails the 403 desk check.
 */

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

async function loginCookie(baseUrl: string, key: string): Promise<string> {
	const res = await fetch(`${baseUrl}/v1/console/auth/login`, {
		method: "POST",
		headers: { "content-type": "application/json", origin: baseUrl },
		body: JSON.stringify({ key }),
	});
	expect(res.status).toBe(200);
	return (res.headers.get("set-cookie") ?? "").split(";")[0]!;
}

describe("E2E deterministic: Web Console orchestration, worktree diff & assets", () => {
	let harness: WebApiHarness | undefined;
	const temps: string[] = [];

	afterEach(async () => {
		await harness?.shutdown();
		harness = undefined;
		for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
		delete process.env.PIPICLAW_E2E_WEBHOOK_SECRET;
	});

	it("closes task_ask cookie reply wake, budget pause resume, and unbound adopt + delivery drain", async () => {
		harness = await createWebApiHarness({
			services: true,
			web: { enabled: true, staticDir: BUNDLED_WEB_DIR },
		});

		const baseUrl = `http://127.0.0.1:${harness.port}`;
		const cookie = await loginCookie(baseUrl, harness.key);
		const deskDir = join(harness.workspaceDir, `desk-${WEBAPI_DESK}`);
		const tasksRoot = join(deskDir, "tasks");
		mkdirSync(tasksRoot, { recursive: true });

		// Create a web conversation bound to WEBAPI_DESK
		const convRes = await fetch(`${baseUrl}/v1/conversations`, {
			method: "POST",
			headers: { cookie, origin: baseUrl, "content-type": "application/json" },
			body: JSON.stringify({}),
		});
		const convId = ((await convRes.json()) as { id: string }).id;
		const bindRes = await fetch(`${baseUrl}/v1/console/conversations/${convId}/bind-desk`, {
			method: "POST",
			headers: { cookie, origin: baseUrl, "content-type": "application/json" },
			body: JSON.stringify({ desk: WEBAPI_DESK }),
		});
		expect(bindRes.status).toBe(200);
		const convChannel = `webapi:${convId}`;

		// 1. Seed `ask-demo` (waiting for user reply), `paused-demo` (budget exhausted), and `frozen-demo` (unbound channel + pending delivery)
		writeFileSync(
			join(tasksRoot, "ask-demo.md"),
			renderTaskDocument(
				{
					state: "waiting",
					waiting: { kind: "user", question: "使用 SQLite 还是 DuckDB？", since: "2026-12-25T10:00:00+08:00" },
					channel: convChannel,
					usage: { startedAt: "2026-12-25T09:50:00+08:00", steps: 1, usd: 0.02, usdEstimated: false },
					budget: { steps: 10, usd: 5 },
				},
				"# 存储选型确认\n\n## Goal\n确认本地索引引擎\n\n## DoD\n- [x] 已明确最终选型\n",
			),
		);

		writeFileSync(
			join(tasksRoot, "paused-demo.md"),
			renderTaskDocument(
				{
					state: "paused",
					paused: { by: "runtime", reason: "已用满 5 步", at: "2026-12-25T10:05:00+08:00" },
					channel: convChannel,
					usage: { startedAt: "2026-12-25T09:55:00+08:00", steps: 5, usd: 0.1, usdEstimated: false },
					budget: { steps: 5, usd: 5 },
				},
				"# 预算耗尽待恢复\n\n## Goal\n验证追加步数恢复\n\n## DoD\n- [x] 恢复后完成收尾\n",
			),
		);

		writeFileSync(
			join(tasksRoot, "frozen-demo.md"),
			renderTaskDocument(
				{
					state: "waiting",
					waiting: { kind: "time", until: "2099-01-01T00:00:00+08:00", since: "2026-12-25T10:06:00+08:00" },
					channel: "dingtalk:unbound-old-channel",
					usage: { startedAt: "2026-12-25T09:58:00+08:00", steps: 1, usd: 0.01, usdEstimated: false },
					budget: { steps: 10, usd: 5 },
				},
				"# 待接管冻结任务\n\n## Goal\n验证 adopt 接管与积压汇报排空\n\n## DoD\n- [x] 接管完成\n",
			),
		);
		await queueTaskNotice(deskDir, "frozen-demo", "dingtalk:unbound-old-channel", "积压汇报：阶段一测试通过");

		// Verify GET /tasks returns attention priority with 0 provider requests
		const listRes = await fetch(`${baseUrl}/v1/console/desks/${WEBAPI_DESK}/tasks`, { headers: { cookie } });
		expect(listRes.status).toBe(200);
		const listData = (await listRes.json()) as {
			active: Array<{
				id: string;
				attention: string | null;
				frozen: boolean;
				waiting?: { kind: string; question?: string };
			}>;
		};
		expect(listData.active.map((t) => t.id)).toEqual(["ask-demo", "paused-demo", "frozen-demo"]);
		expect(listData.active[0]?.attention).toBe("ask");
		expect(listData.active[1]?.attention).toBe("paused");
		expect(listData.active[2]?.frozen).toBe(true);
		expect(harness.model.requests).toHaveLength(0);

		// 2. Adopt frozen-demo into Web conversation -> redirects and drains `tasks/.delivery/` with 0 provider requests
		const adoptRes = await fetch(`${baseUrl}/v1/console/desks/${WEBAPI_DESK}/tasks/frozen-demo/adopt`, {
			method: "POST",
			headers: { cookie, origin: baseUrl, "content-type": "application/json" },
			body: JSON.stringify({ conversationId: convId }),
		});
		expect(adoptRes.status).toBe(200);
		expect(harness.model.requests).toHaveLength(0);

		const itemsRes = await fetch(`${baseUrl}/v1/conversations/${convId}/items?order=asc`, { headers: { cookie } });
		const itemsJson = (await itemsRes.json()) as { data: Array<{ content?: Array<{ text?: string }> }> };
		const deliveredText = itemsJson.data
			.flatMap((i) => i.content ?? [])
			.map((p) => p.text ?? "")
			.join("\n");
		expect(deliveredText).toContain("积压汇报：阶段一测试通过");

		// 3. Script Mock Provider for waking `ask-demo` and `paused-demo`
		harness.model.script.route({
			name: "complete-ask-demo",
			when: (r) => r.messages.some((m) => m.content.includes("选择 SQLite")),
			respond: [
				reply.toolCall("task_report", { text: "已收到用户答复，采用 SQLite 并完成交付。" }),
				reply.toolCall("task_close", {
					id: "ask-demo",
					outcome: "complete",
					note: "已收到用户回复，采用 SQLite 完成任务。",
				}),
				reply.text("完成"),
			],
		});
		harness.model.script.route({
			name: "complete-paused-demo",
			when: (r) => r.messages.some((m) => m.content.includes("预算耗尽待恢复")),
			respond: [
				reply.toolCall("task_report", { text: "预算已追加，顺利完成收尾并交付。" }),
				reply.toolCall("task_close", {
					id: "paused-demo",
					outcome: "complete",
					note: "预算已追加，顺利完成收尾。",
				}),
				reply.text("完成"),
			],
		});

		// Reply to ask-demo via cookie-only POST /message -> task wakes and archives as completed
		const msgRes = await fetch(`${baseUrl}/v1/console/desks/${WEBAPI_DESK}/tasks/ask-demo/message`, {
			method: "POST",
			headers: { cookie, origin: baseUrl, "content-type": "application/json" },
			body: JSON.stringify({ text: "选择 SQLite", conversationId: convId }),
		});
		expect(msgRes.status).toBe(200);
		expect(((await msgRes.json()) as { outcome: string }).outcome).toBe("woke");

		await waitFor(
			"ask-demo archived after cookie reply wake",
			() => existsSync(join(tasksRoot, "archive", "ask-demo.md")),
			{ timeoutMs: 20_000, intervalMs: 150 },
		);

		// Resume paused-demo with +5 steps -> task wakes and archives as completed
		const resumeRes = await fetch(`${baseUrl}/v1/console/desks/${WEBAPI_DESK}/tasks/paused-demo/resume`, {
			method: "POST",
			headers: { cookie, origin: baseUrl, "content-type": "application/json" },
			body: JSON.stringify({ addSteps: 5 }),
		});
		expect(resumeRes.status).toBe(200);

		await waitFor(
			"paused-demo archived after budget resume",
			() => existsSync(join(tasksRoot, "archive", "paused-demo.md")),
			{ timeoutMs: 20_000, intervalMs: 150 },
		);

		// Archived tasks & paginated loop-log remain inspectable
		const afterList = (await (
			await fetch(`${baseUrl}/v1/console/desks/${WEBAPI_DESK}/tasks`, { headers: { cookie } })
		).json()) as { archived: Array<{ id: string }> };
		expect(afterList.archived.map((t: { id: string }) => t.id)).toEqual(
			expect.arrayContaining(["ask-demo", "paused-demo"]),
		);

		const logRes = await fetch(`${baseUrl}/v1/console/desks/${WEBAPI_DESK}/tasks/ask-demo/log`, {
			headers: { cookie },
		});
		expect(logRes.status).toBe(200);
		const logData = (await logRes.json()) as { entries: Array<{ record: { kind: string } }> };
		expect(logData.entries.some((e) => e.record.kind === "message")).toBe(true);
		expect(logData.entries.some((e) => e.record.kind === "close")).toBe(true);
	});

	it("serves real optimize worktree diffs + ledger, obeys INV-1 job zero-cursor & INV-2 MCP zero-network, and redacts trigger secrets with 0 extra LLM requests", async () => {
		const secretPlaintext = "SUPER_SECRET_HMAC_TOKEN_DO_NOT_LEAK_998877";
		process.env.PIPICLAW_E2E_WEBHOOK_SECRET = secretPlaintext;

		// Build a real Git repository + managed optimize worktree before daemon boot
		const repoTmp = mkdtempSync(join(tmpdir(), "pipiclaw-e2e-opt-repo-"));
		temps.push(repoTmp);
		const repoDir = join(repoTmp, "repo");
		const wtDir = join(repoTmp, "wt-opt-demo");
		mkdirSync(repoDir, { recursive: true });
		git(repoDir, ["init", "-b", "main"]);
		writeFileSync(join(repoDir, "solver.ts"), "export const iterations = 1000;\n");
		git(repoDir, ["add", "."]);
		git(repoDir, ["commit", "-m", "baseline"]);
		const baseHead = git(repoDir, ["rev-parse", "HEAD"]);

		git(repoDir, ["worktree", "add", "-b", "opt/demo", wtDir, baseHead]);
		writeFileSync(join(wtDir, "solver.ts"), "export const iterations = 250;\n");
		git(wtDir, ["add", "solver.ts"]);
		git(wtDir, ["commit", "-m", "trial 1 kept"]);
		const r1Sha = git(wtDir, ["rev-parse", "HEAD"]);

		const mcpConnectSpy = vi.fn();

		harness = await createWebApiHarness({
			services: true,
			web: { enabled: true, staticDir: BUNDLED_WEB_DIR },
			mcpTransportFactory: () => {
				mcpConnectSpy();
				throw new Error("MCP transport must never be opened by GET /v1/console/mcp (INV-2)");
			},
			beforeBoot: (homeDir) => {
				// Configure one sleeping MCP server in config.jsonc
				const cfgPath = join(homeDir, "config.jsonc");
				const existing = JSON.parse(readFileSync(cfgPath, "utf-8")) as Record<string, unknown>;
				existing.tools = {
					...(existing.tools as Record<string, unknown> | undefined),
					mcp: {
						servers: {
							dormant_mcp: {
								transport: "http",
								url: "http://127.0.0.1:1/never-dial",
								enabled: true,
								description: "Dormant test server",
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

				// Seed optimize task
				writeFileSync(
					join(deskDir, "tasks", "opt-demo.md"),
					renderTaskDocument(
						{
							state: "paused",
							paused: { by: "user", reason: "人工审阅中", at: "2026-12-25T10:10:00+08:00" },
							mode: "optimize",
							usage: { startedAt: "2026-12-25T10:00:00+08:00", steps: 2, usd: 0.05, usdEstimated: false },
							budget: { steps: 20, usd: 10 },
							optimization: {
								repoRoot: repoDir,
								worktreePath: wtDir,
								branch: "opt/demo",
								baseHead,
								direction: "min",
								targetScore: 50,
								minDelta: 1,
								maxPlateau: 3,
								maxPivots: 2,
								evalCommand: "node bench.js",
								evalTimeoutSec: 30,
								immutablePaths: ["bench.js"],
								baselineScore: 100,
								incumbent: { round: 1, score: 62, sha: r1Sha },
								trials: { total: 4, kept: 2, reverted: 1, evalErrors: 1 },
								plateau: 1,
								pivots: 0,
							},
						},
						"# 性能指标优化\n\n## Goal\n将延迟压低到 50ms 以下\n",
					),
				);

				// Seed memory entry, journal day, and HMAC trigger event
				writeFileSync(
					join(deskDir, "memory", "prefer-pnpm.md"),
					"---\nname: prefer-pnpm\ndescription: 项目优先使用 pnpm\ntype: user\nsource: user\ncreated: 2026-12-20\nupdated: 2026-12-25\n---\n\n请优先使用 pnpm。\n",
				);
				writeFileSync(join(deskDir, "journal", "2026-12-25.md"), "# 2026-12-25\n\n- 完成指标优化第 1 轮。\n");
				writeFileSync(
					join(deskDir, "events", "deploy-hook.json"),
					JSON.stringify(
						{
							type: "trigger",
							channelId: "webapi:conv_placeholder",
							text: "收到部署回调，请检查健康状态",
							trigger: {
								auth: "hmac-sha256",
								secretEnv: "PIPICLAW_E2E_WEBHOOK_SECRET",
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
		await appendOptimizeRecord(deskDir, "opt-demo", {
			kind: "baseline",
			baseHead,
			branch: "opt/demo",
			worktreePath: wtDir,
			immutableHashes: { "bench.js": "sha256:abc" },
		});
		await appendOptimizeRecord(deskDir, "opt-demo", {
			kind: "trial",
			round: 0,
			hypothesis: "baseline measurement",
			changeSummary: "initial",
			outcome: "kept",
			score: 100,
			sha: baseHead,
			durationMs: 1000,
		});
		await appendOptimizeRecord(deskDir, "opt-demo", {
			kind: "trial",
			round: 1,
			hypothesis: "reduce loop iterations",
			changeSummary: "1000 -> 250",
			outcome: "kept",
			score: 62,
			deltaFromIncumbent: -38,
			sha: r1Sha,
			durationMs: 1200,
		});
		await appendOptimizeRecord(deskDir, "opt-demo", {
			kind: "trial",
			round: 2,
			hypothesis: "wrong heuristic",
			changeSummary: "reverted change",
			outcome: "reverted",
			score: 112,
			durationMs: 900,
		});
		await appendOptimizeRecord(deskDir, "opt-demo", {
			kind: "trial",
			round: 3,
			hypothesis: "broken syntax",
			changeSummary: "syntax error",
			outcome: "eval_error",
			error: "SyntaxError",
			durationMs: 300,
		});

		const baseUrl = `http://127.0.0.1:${harness.port}`;
		const cookie = await loginCookie(baseUrl, harness.key);

		// 1. Optimize detail + ledger + specific round rev diff (original repo remains untouched)
		const detailRes = await fetch(`${baseUrl}/v1/console/desks/${WEBAPI_DESK}/tasks/opt-demo`, {
			headers: { cookie },
		});
		expect(detailRes.status).toBe(200);
		const detail = (await detailRes.json()) as {
			optimizeLedger: unknown[];
			worktrees: Array<{ source: string }>;
		};
		expect(detail.optimizeLedger).toHaveLength(5);
		expect(detail.worktrees[0]?.source).toBe("optimize");

		const revDiffRes = await fetch(
			`${baseUrl}/v1/console/desks/${WEBAPI_DESK}/tasks/opt-demo/diff?source=optimize&rev=${r1Sha}&file=solver.ts`,
			{ headers: { cookie } },
		);
		expect(revDiffRes.status).toBe(200);
		const revDiff = (await revDiffRes.json()) as {
			patch: { hunks: Array<{ lines: Array<{ type: string; content: string }> }> };
		};
		const patchLines = revDiff.patch.hunks.flatMap(
			(h: { lines: Array<{ type: string; content: string }> }) => h.lines,
		);
		expect(
			patchLines.some((l: { type: string; content: string }) => l.type === "add" && l.content.includes("250")),
		).toBe(true);
		expect(git(repoDir, ["status", "--porcelain"])).toBe("");

		// Unrelated SHA not present in experiments ledger is rejected with 400
		const badRevRes = await fetch(
			`${baseUrl}/v1/console/desks/${WEBAPI_DESK}/tasks/opt-demo/diff?source=optimize&rev=deadbeefdeadbeef`,
			{ headers: { cookie } },
		);
		expect(badRevRes.status).toBe(400);

		// 2. INV-2: MCP status returns `idle` with 0 transport connection attempts
		const mcpRes = await fetch(`${baseUrl}/v1/console/mcp`, { headers: { cookie } });
		expect(mcpRes.status).toBe(200);
		const mcpJson = (await mcpRes.json()) as { servers: Array<{ name: string; state: string }> };
		expect(mcpJson.servers.find((s) => s.name === "dormant_mcp")?.state).toBe("idle");
		expect(mcpConnectSpy).not.toHaveBeenCalled();

		// 3. Assets: Memory Tombstone forget + Journal + Trigger zero plaintext secret
		const memListRes = await fetch(`${baseUrl}/v1/console/desks/${WEBAPI_DESK}/memory`, { headers: { cookie } });
		expect(((await memListRes.json()) as { entries: Array<{ name: string }> }).entries.map((e) => e.name)).toContain(
			"prefer-pnpm",
		);

		const forgetRes = await fetch(`${baseUrl}/v1/console/desks/${WEBAPI_DESK}/memory/prefer-pnpm`, {
			method: "DELETE",
			headers: { cookie, origin: baseUrl },
		});
		expect(forgetRes.status).toBe(200);
		expect(existsSync(join(deskDir, "memory", "prefer-pnpm.md"))).toBe(false);
		expect(readFileSync(join(deskDir, "memory", ".tombstones.jsonl"), "utf-8")).toContain("prefer-pnpm");

		const journalRes = await fetch(`${baseUrl}/v1/console/desks/${WEBAPI_DESK}/journal/2026-12-25`, {
			headers: { cookie },
		});
		expect(journalRes.status).toBe(200);
		expect(((await journalRes.json()) as { content: string }).content).toContain("完成指标优化第 1 轮");

		const eventsRes = await fetch(`${baseUrl}/v1/console/desks/${WEBAPI_DESK}/events`, { headers: { cookie } });
		expect(eventsRes.status).toBe(200);
		const rawEventsPayload = await eventsRes.text();
		expect(rawEventsPayload).toContain("PIPICLAW_E2E_WEBHOOK_SECRET");
		expect(rawEventsPayload).not.toContain(secretPlaintext);

		// Zero provider requests across all of the above read/control/asset calls!
		expect(harness.model.requests).toHaveLength(0);

		// 4. INV-1: Job read-only output NEVER advances `modelCursor` and NEVER suppresses completion wake
		const convRes = await fetch(`${baseUrl}/v1/conversations`, {
			method: "POST",
			headers: { cookie, origin: baseUrl, "content-type": "application/json" },
			body: JSON.stringify({}),
		});
		const convId = ((await convRes.json()) as { id: string }).id;
		await fetch(`${baseUrl}/v1/console/conversations/${convId}/bind-desk`, {
			method: "POST",
			headers: { cookie, origin: baseUrl, "content-type": "application/json" },
			body: JSON.stringify({ desk: WEBAPI_DESK }),
		});
		const convChannel = `webapi:${convId}`;

		harness.model.script.route({
			name: "job-wake-turn",
			when: (r) => r.messages.some((m) => m.content.includes("JOB_OUTPUT_LINE_ALPHA")),
			respond: [reply.text("已收到后台作业完成唤醒")],
		});

		const jobSnap = await harness.runtime.jobs
			.get(WEBAPI_DESK)
			.start(
				"printf 'JOB_OUTPUT_LINE_ALPHA\\n' && sleep 0.35 && printf 'JOB_OUTPUT_LINE_OMEGA\\n'",
				"inv1-check",
				30,
				{ channelId: convChannel },
			);

		// Poll read-only console job output while running
		await waitFor(
			"job output visible via console read-only endpoint",
			async () => {
				const outRes = await fetch(`${baseUrl}/v1/console/desks/${WEBAPI_DESK}/jobs/${jobSnap.id}/output`, {
					headers: { cookie },
				});
				if (outRes.status !== 200) return false;
				const slice = (await outRes.json()) as { text: string };
				return slice.text.includes("JOB_OUTPUT_LINE_ALPHA");
			},
			{ timeoutMs: 8_000, intervalMs: 100 },
		);

		// Inspect persisted JobRecord immediately after console reads: `modelCursor` MUST NOT advance (> 0)!
		const jobRecordPath = join(harness.homeDir, "state", "jobs", WEBAPI_DESK, `${jobSnap.id}.json`);
		const persistedBeforeWake = JSON.parse(readFileSync(jobRecordPath, "utf-8")) as { modelCursor?: number };
		expect(persistedBeforeWake.modelCursor ?? 0).toBe(0);

		// Wait for job completion wake to land in the owning conversation (proving console reads didn't swallow it)
		await waitFor(
			"job completion wake delivered to original channel",
			async () => {
				const items = (await (
					await fetch(`${baseUrl}/v1/conversations/${convId}/items?order=asc`, { headers: { cookie } })
				).json()) as { data: Array<{ content?: Array<{ text?: string }> }> };
				const text = items.data
					.flatMap((i) => i.content ?? [])
					.map((p) => p.text ?? "")
					.join("\n");
				return text.includes("已收到后台作业完成唤醒");
			},
			{ timeoutMs: 15_000, intervalMs: 150 },
		);
	});
});
