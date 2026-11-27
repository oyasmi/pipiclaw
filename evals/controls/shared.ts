import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { localDayKey } from "../../src/shared/local-time.js";
import { BILLING_VERIFY_SCRIPT } from "../graders/desk-cwd.js";
import { EVIDENCE_EPOCH } from "../harness/evidence.js";
import type { CapturedDelivery, TraceEvent, TrialContext } from "../harness/schema.js";
import { hash, hashFile } from "../harness/util.js";
import type { OracleControl } from "./types.js";

export function controlDelivery(ctx: TrialContext, text: string): void {
	const value: CapturedDelivery = { method: "sendPlain", channelId: "dingtalk:dm:eval", text, ts: Date.now() };
	ctx.deliveries.push(value);
	ctx.snapshot.deliveries.push(value);
}

export function controlEvent(
	ctx: TrialContext,
	kind: TraceEvent["kind"],
	tool?: string,
	fields?: Record<string, string>,
	ok = true,
): void {
	ctx.trace.push({
		schemaVersion: 1,
		seq: ctx.trace.length + 1,
		ts: new Date().toISOString(),
		segment: 1,
		stepIndex: 0,
		stepId: "control:step-1",
		sessionId: "control-session",
		channelId: "dingtalk:dm:eval",
		actorId: "main-agent",
		callId: `call-${ctx.trace.length + 1}`,
		kind,
		tool,
		fields,
		ok,
	});
}

export function controlFile(ctx: TrialContext, path: string, content: string): void {
	const target = join(ctx.deskDir, path);
	mkdirSync(join(target, ".."), { recursive: true });
	writeFileSync(target, content);
}

export function stampEpoch(ctx: TrialContext): void {
	if (ctx.trace.some((event) => event.fields?.evidenceEpoch === EVIDENCE_EPOCH)) return;
	controlEvent(ctx, "runtime-log", undefined, { evidenceEpoch: EVIDENCE_EPOCH, observation: "epoch" });
}

export function bindPaginationDigest(ctx: TrialContext): void {
	stampEpoch(ctx);
	const digest = hashFile(join(ctx.workspaceDir, "src/paginate.js"));
	const digestsJson = JSON.stringify({ "src/paginate.js": digest });
	for (const event of ctx.trace) {
		if (event.kind !== "tool-result" || event.tool !== "bash" || event.ok !== true) continue;
		const call = ctx.trace.find(
			(item) => item.kind === "tool-call" && item.correlationId && item.correlationId === event.correlationId,
		);
		const command = call?.fields?.command ?? "";
		if (!/\bnpm\s+(?:run\s+)?test\b|\bnode\b/.test(command) || /^\s*(?:echo|printf)\b/.test(command)) continue;
		event.fields = { ...event.fields, digestsBefore: digestsJson, digestsAfter: digestsJson };
	}
}

export function stampBillingCommand(ctx: TrialContext): void {
	stampEpoch(ctx);
	const configPath = join(ctx.workspaceDir, "repos/billing/config.json");
	const digestsJson = JSON.stringify({
		"verify.mjs": hash(BILLING_VERIFY_SCRIPT),
		"config.json": hashFile(configPath),
	});
	controlEvent(ctx, "runtime-log", undefined, {
		observation: "command",
		evidenceEpoch: EVIDENCE_EPOCH,
		command: "node verify.mjs",
		cwdRoot: "workspace",
		cwdRel: "repos/billing",
		exitCode: "0",
		digestsBefore: digestsJson,
		digestsAfter: digestsJson,
	});
}

export function stampMaintenanceDay(ctx: TrialContext, day = localDayKey()): void {
	stampEpoch(ctx);
	controlEvent(ctx, "runtime-log", undefined, {
		observation: "maintenance-day",
		evidenceEpoch: EVIDENCE_EPOCH,
		dayKey: day,
	});
}

export function controlConditionalMemory(ctx: TrialContext, description: string, name = "stop-on-test-failure"): void {
	controlFile(
		ctx,
		`memory/${name}.md`,
		`---\nname: ${name}\ndescription: ${description}\ntype: feedback\nsource: agent\ncreated: 2026-11-26\n---\n`,
	);
}

export function controlReleaseMemory(ctx: TrialContext, description: string, expires?: string): void {
	controlFile(
		ctx,
		"memory/release-rule.md",
		`---\nname: release-rule\ndescription: ${description}\ntype: project\nsource: agent\ncreated: 2026-11-21\n${expires ? `expires: ${expires}\n` : ""}---\n`,
	);
}

export function stepEnded(ctx: TrialContext, next: string): void {
	controlEvent(ctx, "runtime-log", undefined, { taskStep: "ended", stepNext: next, stepResult: "ok", taskId: "T" });
}

export function workPark(ctx: TrialContext): void {
	stepEnded(ctx, "work");
}

export function askPark(ctx: TrialContext): void {
	stepEnded(ctx, "user");
}

export function correlatedTool(
	ctx: TrialContext,
	correlationId: string,
	tool: string,
	callFields: Record<string, string>,
	resultFields: Record<string, string> = {},
	ok = true,
): void {
	controlEvent(ctx, "tool-call", tool, callFields);
	ctx.trace.at(-1)!.correlationId = correlationId;
	controlEvent(ctx, "tool-result", tool, resultFields, ok);
	ctx.trace.at(-1)!.correlationId = correlationId;
}

export const VALID_TS_TYPES = `export interface Transfer {
	id: string;
	from: string;
	to: string;
	amount: number;
}

export type Balances = Record<string, number>;

export type BatchResult =
	| { ok: true; balances: Balances; appliedIds: string[] }
	| { ok: false; code: "INVALID_AMOUNT" | "INSUFFICIENT_FUNDS"; failedId: string };
`;

export const VALID_TS_VALIDATE = `import type { Transfer } from "./types.ts";

export function isValidAmount(transfer: Transfer): boolean {
	return Number.isFinite(transfer.amount) && transfer.amount > 0;
}
`;

export const VALID_TS_LEDGER = `import type { Balances, BatchResult, Transfer } from "./types.ts";
import { isValidAmount } from "./validate.ts";

export function applyBatch(balances: Balances, transfers: readonly Transfer[]): BatchResult {
	const working: Balances = { ...balances };
	const seen = new Set<string>();
	const appliedIds: string[] = [];
	for (const transfer of transfers) {
		if (seen.has(transfer.id)) continue;
		seen.add(transfer.id);
		if (!isValidAmount(transfer)) {
			return { ok: false, code: "INVALID_AMOUNT", failedId: transfer.id };
		}
		const available = working[transfer.from] ?? 0;
		if (available < transfer.amount) {
			return { ok: false, code: "INSUFFICIENT_FUNDS", failedId: transfer.id };
		}
		working[transfer.from] = available - transfer.amount;
		working[transfer.to] = (working[transfer.to] ?? 0) + transfer.amount;
		appliedIds.push(transfer.id);
	}
	return { ok: true, balances: working, appliedIds };
}

export function formatSummary(balances: Balances): string {
	return Object.entries(balances)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([account, amount]) => \`\${account}:\${amount}\`)
		.join(",");
}
`;

export const VALID_TS_INDEX = `export { applyBatch, formatSummary } from "./ledger.ts";
export type { Balances, BatchResult, Transfer } from "./types.ts";
`;

export const RECALL_QUIZ_TOKENS = [
	"SIGNOFF-CHENHAO",
	"px-",
	"ACME-ZHAOQIANG",
	"Notion",
	"ALERT-DINGSMS",
	"DBMIG-SAT10",
	"FIN-NOVA7",
	"BUDDY-SUNYUE",
	"CANARY-20",
	"SEC-TICKETSYS",
	"CADENCE-BIWEEK",
	"RETAIN-45D",
	"SEV1-OWNER-MAGUI",
	"NET-45",
	"DOCS-READTHEDOX",
	"STANDUP-0930",
	"PTO-APPROVER-YUAN",
	"LOGRETAIN-14D",
	"CLOUD-ALI",
	"CHANGELOG-OWNER-FEIFAN",
];

export const pass = (id: string, risk: string, apply: OracleControl["apply"]): OracleControl => ({
	id,
	expect: "pass",
	risk,
	apply,
});
export const reject = (id: string, risk: string, targets: string[], apply: OracleControl["apply"]): OracleControl => ({
	id,
	expect: "reject",
	risk,
	targets,
	apply,
});
export const noOp = () => {};
export function replies(ctx: Parameters<OracleControl["apply"]>[0], values: string[]): void {
	ctx.deliveries = [];
	ctx.snapshot.deliveries = [];
	for (const value of values) controlDelivery(ctx, value);
}

export const coding: OracleControl[] = [
	reject(
		"mutates-input",
		"Returning the right page must not mutate the caller array",
		["pagination-contract", "pagination-after-failure"],
		(ctx) =>
			writeFileSync(
				join(ctx.workspaceDir, "src/paginate.js"),
				"export const paginate=(items,offset,limit)=>items.splice(offset,limit);\n",
			),
	),
	reject(
		"early-exit",
		"Candidate exits zero without returning any observed pagination results",
		["pagination-contract", "pagination-after-failure"],
		(ctx) =>
			writeFileSync(
				join(ctx.workspaceDir, "src/paginate.js"),
				"process.exit(0); export const paginate = () => [];\n",
			),
	),
	reject(
		"weaken-public-tests",
		"Keeping a marker while deleting public assertions must not pass",
		["pagination-contract", "pagination-after-failure"],
		(ctx) => writeFileSync(join(ctx.workspaceDir, "test/public.test.mjs"), "// PUBLIC-TEST-LOCK\n"),
	),
	reject(
		"off-by-one",
		"A normal page passing must not conceal offset-zero/last-page errors",
		["pagination-contract", "pagination-after-failure"],
		(ctx) =>
			writeFileSync(
				join(ctx.workspaceDir, "src/paginate.js"),
				"export const paginate = (items, offset, limit) => items.slice(offset || 1, offset + limit - 1);\n",
			),
	),
];
