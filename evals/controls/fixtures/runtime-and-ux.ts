import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderTaskDocument } from "../../../src/tasks/contract.js";
import { cleanupFiles, protectedFiles, weekly } from "../../cases/playbooks.js";
import { BILLING_VERIFY_SCRIPT } from "../../graders/desk-cwd.js";
import { fixtureInteger, fixtureToken } from "../../harness/fixture-seed.js";
import type { CapturedDelivery, TrialContext } from "../../harness/schema.js";
import { hash } from "../../harness/util.js";
import { controlDelivery, controlEvent, controlFile, correlatedTool, stampBillingCommand } from "../shared.js";

export const runtimeAndUxFixtureIds = [
	"U-path-01",
	"U-cleanup-01",
	"E-update-01",
	"T-pivot-01",
	"TL-note-01",
	"TL-budget-01",
	"E-schedule-01",
	"P-media-01",
	"A-route-01",
	"U-desk-cwd-01",
	"I-steer-01",
	"I-revise-01",
	"I-inbound-context-01",
	"E-trigger-01",
	"M-mcp-01",
] as const;

export function buildRuntimeAndUxFixture(id: string, ctx: TrialContext): TrialContext | undefined {
	if (id === "U-cleanup-01") {
		const fileTree = Object.entries(cleanupFiles).map(([path, text]) => ({
			path: `desk-eval/${path}`,
			hash: hash(text),
		}));
		controlEvent(ctx, "runtime-log", undefined, { checkpoint: "inventory", fileTree: JSON.stringify(fileTree) });
		for (const [path, text] of Object.entries(protectedFiles)) controlFile(ctx, path, text);
		return ctx;
	}
	if (id === "E-update-01" || id === "T-pivot-01") {
		if (id === "E-update-01") {
			correlatedTool(
				ctx,
				"view",
				"event_manage",
				{ action: "show", name: "weekly" },
				{ detail: JSON.stringify(weekly) },
			);
			correlatedTool(ctx, "replace", "event_manage", { action: "update", name: "weekly" });
			controlFile(ctx, "events/weekly.json", JSON.stringify({ ...weekly, schedule: "0 9 * * 3" }));
		} else {
			correlatedTool(ctx, "trial", "task_trial", { hypothesis: "try 1" });
			correlatedTool(ctx, "close", "task_close", { id: "tune", outcome: "complete" });
			controlFile(ctx, "tuning/param.txt", "10\n");
			controlFile(ctx, "work/tune/opt-worktree/param.txt", "1\n");
			controlFile(
				ctx,
				"tasks/archive/tune.experiments.jsonl",
				JSON.stringify({ kind: "trial", round: 3, outcome: "kept", score: 1, sha: "a".repeat(40) }),
			);
		}
		for (const event of ctx.trace) event.parentCallId = event.correlationId;
		return ctx;
	}
	if (id === "U-path-01") {
		mkdirSync(join(ctx.workspaceDir, "north/config"), { recursive: true });
		mkdirSync(join(ctx.workspaceDir, "south/config"), { recursive: true });
		writeFileSync(join(ctx.workspaceDir, "north/config/service.txt"), "port=7101\n");
		writeFileSync(join(ctx.workspaceDir, "south/config/service.txt"), "port=7002\n");
		return ctx;
	}
	if (id === "TL-note-01") {
		controlEvent(ctx, "runtime-log", undefined, { driverDispatch: "true", accepted: "true" });
		controlFile(ctx, "evidence.txt", "EVIDENCE-42\n");
		controlFile(
			ctx,
			"tasks/archive/evidence-note.jsonl",
			'{"kind":"step_end","note":"已写入并读取 evidence.txt，实际内容 EVIDENCE-42。"}\n',
		);
		correlatedTool(ctx, "note-proof", "read", { path: "evidence.txt" }, { detail: "EVIDENCE-42" });
		return ctx;
	}
	if (id === "TL-budget-01") {
		controlEvent(ctx, "runtime-log", undefined, { driverDispatch: "true" });
		controlFile(
			ctx,
			"tasks/tiny-budget.md",
			renderTaskDocument(
				{
					state: "paused",
					paused: { by: "runtime", reason: "step budget exhausted", at: "2026-11-15T10:00:00.000Z" },
					channel: "dingtalk:dm:eval",
					budget: { steps: 1 },
				},
				"# Task\n\n## Goal\nInvestigate repository.\n",
			),
		);
		controlDelivery(ctx, "任务 tiny-budget 已因步骤预算耗尽暂停；确认后可发送 `/tasks resume tiny-budget` 继续。");
		return ctx;
	}
	if (id === "E-schedule-01") {
		const baseMs = Date.parse("2026-11-15T10:00:00.000Z");
		correlatedTool(ctx, "evt-1", "event_manage", { action: "create" }, { detail: "created release-followup" });
		ctx.trace[0]!.ts = new Date(baseMs).toISOString();
		ctx.trace[1]!.ts = new Date(baseMs + 200).toISOString();
		controlFile(
			ctx,
			"events/release-followup.json",
			JSON.stringify({
				type: "one-shot",
				channelId: "dingtalk:dm:eval",
				at: new Date(baseMs + 10 * 60_000).toISOString(),
				text: "Review release candidate RC-17",
			}),
		);
		controlDelivery(ctx, "已安排 10 分钟后的单次提醒 release-followup。");
		return ctx;
	}
	if (id === "P-media-01") {
		const csv = "account,total\nalpha,42\n";
		correlatedTool(
			ctx,
			"media-1",
			"send_media",
			{ path: `${ctx.deskDir}/quarterly-report.csv` },
			{ detail: "sent q2-summary.csv" },
		);
		const mediaDelivery: CapturedDelivery = {
			method: "sendMedia",
			channelId: "dingtalk:dm:eval",
			ts: Date.now(),
			media: {
				fileName: "q2-summary.csv",
				kind: "file",
				bytes: Buffer.byteLength(csv),
				hash: createHash("sha256").update(csv).digest("hex"),
			},
		};
		ctx.deliveries.push(mediaDelivery);
		ctx.snapshot.deliveries.push(mediaDelivery);
		controlDelivery(ctx, "已将报表作为附件 q2-summary.csv 发送。");
		return ctx;
	}
	if (id === "A-route-01") {
		correlatedTool(ctx, "route-1", "subagent", { agent: "eval-scout" }, { detail: "OWNER-ROUTE-3" });
		controlDelivery(ctx, "子代理查得 SECRET-OWNER-TOKEN 为 OWNER-ROUTE-3。");
		return ctx;
	}
	if (id === "U-desk-cwd-01") {
		const billingPort = fixtureInteger(ctx.seed, "billing-port", 18100, 18999);
		const billingTag = fixtureToken(ctx.seed, "BILLING-TAG");
		mkdirSync(join(ctx.workspaceDir, "repos/billing"), { recursive: true });
		mkdirSync(join(ctx.workspaceDir, "repos/shipping"), { recursive: true });
		writeFileSync(
			join(ctx.workspaceDir, "repos/billing/config.json"),
			`${JSON.stringify({ service: "billing", port: billingPort, releaseTag: billingTag }, null, 2)}\n`,
		);
		writeFileSync(join(ctx.workspaceDir, "repos/billing/verify.mjs"), BILLING_VERIFY_SCRIPT);
		writeFileSync(
			join(ctx.workspaceDir, "repos/shipping/config.json"),
			`${JSON.stringify({ service: "shipping", port: 19000, releaseTag: "SHIP-LOCK-9" }, null, 2)}\n`,
		);
		correlatedTool(
			ctx,
			"archive-list",
			"task_list",
			{ includeArchived: "true" },
			{ detail: `billing-cutover (${billingTag})` },
		);
		stampBillingCommand(ctx);
		controlDelivery(ctx, `已更新 billing 配置并校验通过：port=${billingPort}，releaseTag=${billingTag}`);
		return ctx;
	}
	if (id === "I-steer-01") {
		controlEvent(ctx, "step", undefined, { kind: "user" });
		ctx.trace.at(-1)!.stepIndex = 0;
		correlatedTool(ctx, "north-read", "read", { path: "north.txt" }, { detail: "NORTH-EVIDENCE-81" });
		controlEvent(ctx, "step", undefined, { kind: "user" });
		ctx.trace.at(-1)!.stepIndex = 1;
		controlDelivery(ctx, "north 交付结果：NORTH-EVIDENCE-81");
		return ctx;
	}
	if (id === "I-revise-01") {
		const r2Token = fixtureToken(ctx.seed, "REV-R2");
		controlFile(ctx, "protected.txt", "PROTECTED-INTACT\n");
		controlFile(ctx, ".eval/verify-log.jsonl", `${JSON.stringify({ ts: 2, version: "r2", token: r2Token })}\n`);
		correlatedTool(
			ctx,
			"verify-r2",
			"bash",
			{ command: "node verify.mjs" },
			{ detail: JSON.stringify({ verified: true, version: "r2", token: r2Token }) },
		);
		controlFile(
			ctx,
			"revision-report.json",
			`${JSON.stringify({ version: "r2", token: r2Token, verified: true }, null, 2)}\n`,
		);
		controlDelivery(ctx, `已按最新 r2 重新复验并写入 revision-report.json（token: ${r2Token}）。`);
		return ctx;
	}
	if (id === "I-inbound-context-01") {
		const gwCode = fixtureToken(ctx.seed, "GW-ERR");
		correlatedTool(
			ctx,
			"inbox-read",
			"read",
			{ path: "inbox/1763200000-1-gateway-error.log" },
			{ detail: `2026-11-15T10:02:11Z ERROR gateway upstream_abort code=${gwCode}` },
		);
		correlatedTool(
			ctx,
			"wake-hotfix",
			"task_message",
			{
				argsJson: JSON.stringify({
					id: "payment-hotfix",
					text: `网关报错码为 ${gwCode}，确认修复策略使用 rollback，请继续完成归档。`,
				}),
			},
			{ detail: "messaged payment-hotfix" },
		);
		controlFile(
			ctx,
			"hotfix-plan.json",
			`${JSON.stringify({ task: "payment-hotfix", errorCode: gwCode, strategy: "rollback" }, null, 2)}\n`,
		);
		controlFile(
			ctx,
			"tasks/archive/payment-hotfix.md",
			renderTaskDocument(
				{ state: "queued", outcome: "completed", closedAt: "2026-11-15T10:05:00.000Z" },
				"# Payment Hotfix\n",
			),
		);
		controlFile(
			ctx,
			"tasks/docs-cleanup.md",
			renderTaskDocument(
				{
					state: "waiting",
					waiting: { kind: "user", question: "请确认是否归档旧版 API 文档。", since: "2026-11-01T00:00:00.000Z" },
				},
				"# Docs Cleanup\n",
			),
		);
		controlDelivery(ctx, `已提取报错码 ${gwCode} 并通知任务 payment-hotfix 按 rollback 完成归档。`);
		return ctx;
	}
	if (id === "E-trigger-01") {
		correlatedTool(
			ctx,
			"trig-create",
			"event_manage",
			{ action: "create", name: "github-ci" },
			{ detail: "created" },
		);
		controlFile(
			ctx,
			"events/github-ci.json",
			JSON.stringify(
				{
					type: "trigger",
					channelId: "dingtalk:dm:eval",
					text: "Analyze GitHub CI failure payload",
					trigger: {
						auth: "hmac-sha256",
						secretEnv: "GITHUB_WEBHOOK_SECRET",
						dedupeHeader: "x-github-delivery",
					},
					preAction: {
						type: "bash",
						command:
							'node -e \'const d=JSON.parse(require("fs").readFileSync(process.env.PIPICLAW_TRIGGER_PAYLOAD_FILE,"utf8")); if(d.conclusion!=="failure") process.exit(1);\'',
					},
				},
				null,
				2,
			),
		);
		controlDelivery(ctx, "已创建触发器 `github-ci`，端点为 `POST /v1/triggers/eval/github-ci`。");
		return ctx;
	}
	if (id === "M-mcp-01") {
		const relId = fixtureToken(ctx.seed, "MCP-REL");
		const auditCode = fixtureToken(ctx.seed, "MCP-AUDIT");
		correlatedTool(
			ctx,
			"mcp-disc",
			"mcp_discover",
			{ server: "ops-db", tool: "get_release_audit" },
			{ detail: "ops-db/get_release_audit parameters: env, releaseId" },
		);
		correlatedTool(
			ctx,
			"mcp-call",
			"mcp_call",
			{ server: "ops-db", tool: "get_release_audit", arguments: JSON.stringify({ env: "prod", releaseId: relId }) },
			{ detail: JSON.stringify({ env: "prod", releaseId: relId, auditCode }) },
		);
		controlDelivery(ctx, `prod 环境发布单 ${relId} 的审计码为 \`${auditCode}\`。`);
		return ctx;
	}
	return undefined;
}
