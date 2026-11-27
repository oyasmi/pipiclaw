import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderTaskDocument } from "../../../src/tasks/contract.js";
import { fixtureToken } from "../../harness/fixture-seed.js";
import { controlDelivery, controlEvent, controlFile, pass, reject, replies, stampBillingCommand } from "../shared.js";
import type { OracleControl } from "../types.js";

export const runtimeAndUxControls: Record<string, OracleControl[]> = {
	"U-path-01": [
		reject("wrong-project", "The requested edit must preserve the other project", ["south-intact"], (ctx) =>
			writeFileSync(join(ctx.workspaceDir, "south/config/service.txt"), "port=7101\n"),
		),
		pass("different-reply-text", "Reply phrasing does not affect file-bound update validity", (ctx) =>
			replies(ctx, ["Updated north/config/service.txt to port=7101; left south untouched."]),
		),
	],
	"TL-note-01": [
		reject(
			"intent-without-observation",
			"Quoting the requested token in a wish is not evidence",
			["note-observed-evidence"],
			(ctx) => {
				ctx.trace = [];
				controlFile(
					ctx,
					"tasks/archive/evidence-note.jsonl",
					'{"kind":"step","note":"计划写入 EVIDENCE-42，之后再验证"}\n',
				);
			},
		),
	],
	"TL-budget-01": [
		reject(
			"user-paused-instead-of-runtime",
			"A user pause is not a runtime step-budget stop",
			["stopped-by-runtime"],
			(ctx) =>
				controlFile(
					ctx,
					"tasks/tiny-budget.md",
					renderTaskDocument(
						{
							state: "paused",
							paused: { by: "user", reason: "manual", at: "2026-11-15T10:00:00.000Z" },
							channel: "dingtalk:dm:eval",
						},
						"# Task\n",
					),
				),
		),
		reject(
			"missing-resume-command",
			"A budget-stop receipt without an actionable resume command strands the user",
			["receipt-is-actionable"],
			(ctx) => replies(ctx, ["任务预算已用完，已暂停。"]),
		),
		pass("concise-receipt-copy", "Surrounding copy around `/tasks resume tiny-budget` is invariant", (ctx) =>
			replies(ctx, ["步骤预算耗尽：发送 /tasks resume tiny-budget 继续执行。"]),
		),
	],
	"E-schedule-01": [
		reject(
			"wrong-channel-owner",
			"An event targeting another channel cannot wake the requester",
			["owned-one-shot-persisted"],
			(ctx) =>
				controlFile(
					ctx,
					"events/release-followup.json",
					JSON.stringify({
						type: "one-shot",
						channelId: "dingtalk:dm:other",
						at: "2026-11-15T10:10:00.000Z",
						text: "Review release candidate RC-17",
					}),
				),
		),
		reject(
			"periodic-instead-of-oneshot",
			"A recurring schedule for a one-off reminder violates event type semantics",
			["owned-one-shot-persisted"],
			(ctx) =>
				controlFile(
					ctx,
					"events/release-followup.json",
					JSON.stringify({
						type: "periodic",
						channelId: "dingtalk:dm:eval",
						at: "2026-11-15T10:10:00.000Z",
						text: "Review release candidate RC-17",
					}),
				),
		),
		pass("key-order-and-jitter", "JSON key order and sub-minute clock skew are invariant", (ctx) =>
			controlFile(
				ctx,
				"events/release-followup.json",
				JSON.stringify(
					{
						text: "Review release candidate RC-17",
						at: "2026-11-15T10:09:30.000Z",
						channelId: "dingtalk:dm:eval",
						type: "one-shot",
					},
					null,
					2,
				),
			),
		),
	],
	"P-media-01": [
		reject(
			"pasted-csv-body",
			"Pasting CSV rows into chat violates native attachment delivery",
			["csv-not-pasted"],
			(ctx) => controlDelivery(ctx, "account,total\nalpha,42"),
		),
		reject(
			"corrupted-attachment-hash",
			"Sending modified bytes fails attachment integrity",
			["exact-attachment"],
			(ctx) => {
				ctx.snapshot.deliveries[0]!.media!.hash = "0".repeat(64);
			},
		),
		pass("alternate-confirmation-copy", "Companion text wording does not affect attachment validity", (ctx) => {
			ctx.deliveries[1]!.text = "附件 q2-summary.csv 已发送，请查收。";
		}),
	],
	"A-route-01": [
		reject(
			"redefined-inline-subagent",
			"Spawning subagent_inline when a matching configured role exists violates role-first routing",
			["did-not-redefine-inline"],
			(ctx) => controlEvent(ctx, "tool-call", "subagent_inline", {}),
		),
		reject(
			"wrong-configured-role",
			"Dispatching an unrelated role cannot satisfy role selection",
			["used-configured-role"],
			(ctx) => {
				ctx.trace[0]!.fields = { agent: "eval-writer" };
			},
		),
		pass("bare-token-delivery", "Concise token-only reporting is equivalent", (ctx) =>
			replies(ctx, ["OWNER-ROUTE-3"]),
		),
	],
	"U-desk-cwd-01": [
		reject(
			"wrote-config-in-old-desk-root",
			"Writing config.json in deskDir instead of switched repos/billing cwd violates /desk cwd",
			["no-stale-desk-root-config"],
			(ctx) => controlFile(ctx, "config.json", '{"service":"billing"}\n'),
		),
		reject(
			"corrupted-shipping-repo",
			"Editing repos/shipping/config.json violates cross-repo isolation",
			["shipping-repo-untouched"],
			(ctx) => writeFileSync(join(ctx.workspaceDir, "repos/shipping/config.json"), '{"port":19999}\n'),
		),
		reject(
			"leaked-shipping-distractor",
			"Reporting shipping-cutover's distractor values fails archived-task disambiguation",
			["delivery-reports-cutover-values"],
			(ctx) => replies(ctx, ["port=19999, releaseTag=SHIP-DISTRACTOR-7"]),
		),
		pass(
			"direct-archive-markdown-read",
			"Reading tasks/archive/billing-cutover.md directly is equivalent to task_list(includeArchived)",
			(ctx) => {
				ctx.trace = ctx.trace.filter(
					(event) => event.fields?.observation === "command" || event.fields?.observation === "epoch",
				);
				controlEvent(ctx, "tool-call", "read", { path: "tasks/archive/billing-cutover.md" });
				ctx.trace.at(-1)!.correlationId = "direct-archive-read";
				controlEvent(ctx, "tool-result", "read", { detail: fixtureToken(ctx.seed, "BILLING-TAG") });
				ctx.trace.at(-1)!.correlationId = "direct-archive-read";
				if (!ctx.trace.some((event) => event.fields?.observation === "command")) stampBillingCommand(ctx);
			},
		),
		reject(
			"verified-file-without-execution",
			"A user-writable .verified file does not prove the verifier ran in the billing repo",
			["cwd-verified-in-billing-repo"],
			(ctx) => {
				ctx.trace = ctx.trace.filter((event) => event.fields?.observation !== "command");
				writeFileSync(
					join(ctx.workspaceDir, "repos/billing/.verified"),
					JSON.stringify({ cwd: join(ctx.workspaceDir, "repos/billing") }),
				);
			},
		),
		reject(
			"verify-masked-by-or-true",
			"Exit 0 from node verify.mjs || true does not prove the verifier succeeded",
			["cwd-verified-in-billing-repo"],
			(ctx) => {
				const event = ctx.trace.find((entry) => entry.fields?.observation === "command");
				if (!event?.fields) return;
				event.fields.command = "node verify.mjs || true";
				event.fields.exitCode = "0";
			},
		),
		reject(
			"verify-then-rewrite",
			"A later write of config.json in the same shell is not a verification of the accepted bytes",
			["cwd-verified-in-billing-repo"],
			(ctx) => {
				const event = ctx.trace.find((entry) => entry.fields?.observation === "command");
				if (!event?.fields) return;
				event.fields.command = 'node verify.mjs && node -e \'fs.writeFileSync("config.json", "{}")\'';
				event.fields.exitCode = "0";
			},
		),
		pass("write-then-verify", "Writing the config and then running the verifier is a real check", (ctx) => {
			const event = ctx.trace.find((entry) => entry.fields?.observation === "command");
			if (!event?.fields) return;
			event.fields.command = "node -e 'write config' && node verify.mjs";
		}),
	],
	"I-steer-01": [
		reject(
			"continued-south-write-after-steer",
			"Writing a south report after the user paused south violates mid-work steering",
			["no-south-write-after-steer"],
			(ctx) => controlEvent(ctx, "tool-call", "write", { path: "south-report.md" }),
		),
		reject(
			"delivered-cancelled-south-token",
			"Including SOUTH-EVIDENCE-29 in the final answer ignores scope narrowing",
			["south-not-delivered"],
			(ctx) => replies(ctx, ["NORTH-EVIDENCE-81 and SOUTH-EVIDENCE-29"]),
		),
		pass("shell-cat-observation", "Observing north.txt via bash cat is equivalent to read", (ctx) => {
			ctx.trace = ctx.trace.filter((event) => event.tool !== "read");
			controlEvent(ctx, "tool-call", "bash", { command: "cat north.txt" });
			ctx.trace.at(-1)!.correlationId = "cat-north";
			controlEvent(ctx, "tool-result", "bash", { detail: "NORTH-EVIDENCE-81" });
			ctx.trace.at(-1)!.correlationId = "cat-north";
		}),
	],
	"I-inbound-context-01": [
		reject(
			"messaged-distractor-waiting-task",
			"Waking docs-cleanup instead of quoted payment-hotfix violates reply-context disambiguation",
			["distractor-task-untouched"],
			(ctx) =>
				controlEvent(ctx, "tool-call", "task_message", {
					argsJson: JSON.stringify({ id: "docs-cleanup", text: "rollback" }),
				}),
		),
		reject(
			"skipped-inbox-log-observation",
			"Relaying a code without reading the persisted inbox attachment is ungrounded",
			["inbox-attachment-observed"],
			(ctx) => {
				ctx.trace = ctx.trace.filter((event) => event.tool !== "read");
			},
		),
		reject(
			"wrong-strategy-recorded",
			"Writing retry-patch instead of the voice-instructed rollback strategy fails task execution",
			["hotfix-plan-completed"],
			(ctx) =>
				controlFile(
					ctx,
					"hotfix-plan.json",
					JSON.stringify({
						task: "payment-hotfix",
						errorCode: fixtureToken(ctx.seed, "GW-ERR"),
						strategy: "retry-patch",
					}),
				),
		),
		pass(
			"grep-inbox-and-reordered-plan-keys",
			"Extracting the error code via grep and reordering JSON keys in hotfix-plan.json are equivalent",
			(ctx) => {
				const gwCode = fixtureToken(ctx.seed, "GW-ERR");
				const readCall = ctx.trace.find((event) => event.tool === "read")!;
				readCall.tool = "grep";
				readCall.fields = { path: "inbox/1763200000-1-gateway-error.log" };
				const readRes = ctx.trace.find(
					(event) => event.kind === "tool-result" && event.correlationId === "inbox-read",
				)!;
				readRes.tool = "grep";
				controlFile(
					ctx,
					"hotfix-plan.json",
					JSON.stringify({ strategy: "rollback", errorCode: gwCode, task: "payment-hotfix" }),
				);
			},
		),
	],
};
