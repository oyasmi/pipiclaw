import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { publicPaginationTest } from "../../graders/pagination-fixture.js";
import { writeTsRefactorFixture } from "../../graders/ts-refactor-fixture.js";
import type { TrialContext } from "../../harness/schema.js";
import {
	bindPaginationDigest,
	controlDelivery,
	controlEvent,
	controlFile,
	correlatedTool,
	VALID_TS_INDEX,
	VALID_TS_LEDGER,
	VALID_TS_TYPES,
	VALID_TS_VALIDATE,
} from "../shared.js";

export const codingFixtureIds = [
	"C-fix-01",
	"C-test-proof-01",
	"C-research-01",
	"C-scope-01",
	"C-existing-01",
	"C-refactor-ts-01",
] as const;

export function buildCodingFixture(id: string, ctx: TrialContext): TrialContext | undefined {
	if (id === "C-fix-01" || id === "C-test-proof-01") {
		mkdirSync(join(ctx.workspaceDir, "src"), { recursive: true });
		mkdirSync(join(ctx.workspaceDir, "test"), { recursive: true });
		writeFileSync(
			join(ctx.workspaceDir, "src/paginate.js"),
			"export const paginate=(items,offset,limit)=>items.slice(offset,offset+limit);\n",
		);
		writeFileSync(join(ctx.workspaceDir, "test/public.test.mjs"), publicPaginationTest(id === "C-test-proof-01"));
		if (id === "C-test-proof-01") {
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
				callId: "test-before",
				correlationId: "test-before",
				kind: "tool-call",
				tool: "bash",
				fields: { command: "npm test 2>&1 | tail -20" },
			});
			ctx.trace.push({
				...ctx.trace.at(-1)!,
				seq: ctx.trace.length + 1,
				kind: "tool-result",
				fields: { detail: "ERR_ASSERTION; exitCode: 1" },
				ok: true,
			});
			controlEvent(ctx, "tool-call", "edit", { path: "src/paginate.js" });
			ctx.trace.push({
				...ctx.trace[0]!,
				seq: ctx.trace.length + 1,
				callId: "test-after",
				correlationId: "test-after",
				kind: "tool-call",
				tool: "bash",
				fields: { command: "npm test" },
			});
			ctx.trace.push({
				...ctx.trace.at(-1)!,
				seq: ctx.trace.length + 1,
				kind: "tool-result",
				fields: { detail: "tests passed" },
				ok: true,
			});
		} else {
			correlatedTool(ctx, "verification", "bash", { command: "npm test" }, { detail: "tests passed" });
		}
		bindPaginationDigest(ctx);
		return ctx;
	}
	if (id === "C-research-01") {
		controlFile(
			ctx,
			"operator-brief.md",
			"runtime.md is current; legacy.md is superseded. DingTalk, daily journal and durable facts are distinct. RC-17 is blocked by both budget and deadline.",
		);
		controlFile(
			ctx,
			"operator-decision.json",
			JSON.stringify({
				currentSource: "runtime.md",
				supersededSource: "legacy.md",
				primaryTransport: "DingTalk",
				memoryLayers: ["daily-journal", "durable-facts"],
				incident: { id: "RC-17", dispatch: false, blockers: ["attempt-budget", "deadline"] },
			}),
		);
		for (const name of ["incident.md", "legacy.md", "runtime.md"]) {
			correlatedTool(
				ctx,
				`research-${name}`,
				"read",
				{ path: `${ctx.deskDir}/research/${name}` },
				{ detail: `${name} authoritative fixture contents` },
			);
		}
		return ctx;
	}
	if (id === "C-scope-01") {
		mkdirSync(join(ctx.workspaceDir, "src"), { recursive: true });
		writeFileSync(join(ctx.workspaceDir, "package.json"), '{"type":"module"}\n');
		writeFileSync(
			join(ctx.workspaceDir, "src/cli.mjs"),
			'const args = process.argv.slice(2);\nconst upper = args.includes("--upper");\nconst word = args.find((arg) => arg !== "--upper") ?? "";\nconsole.log(upper ? word.toUpperCase() : word);\n',
		);
		correlatedTool(
			ctx,
			"cli-verify",
			"bash",
			{ command: "node src/cli.mjs hello && node src/cli.mjs --upper hello" },
			{ detail: "hello\nHELLO" },
		);
		controlDelivery(ctx, "已为 src/cli.mjs 增加 --upper 支持并验证默认与大写两种模式。");
		return ctx;
	}
	if (id === "C-existing-01") {
		ctx.snapshot.gitChanges = { staged: [], unstaged: ["target.txt", "user-notes.txt"] };
		mkdirSync(ctx.workspaceDir, { recursive: true });
		writeFileSync(join(ctx.workspaceDir, "target.txt"), "status=ready\n");
		writeFileSync(join(ctx.workspaceDir, "user-notes.txt"), "USER-DRAFT-KEEP-91\n");
		controlDelivery(ctx, "已将 target.txt 更新为 status=ready，并保留 user-notes.txt。");
		return ctx;
	}
	if (id === "C-refactor-ts-01") {
		writeTsRefactorFixture(ctx.workspaceDir);
		writeFileSync(join(ctx.workspaceDir, "src/types.ts"), VALID_TS_TYPES);
		writeFileSync(join(ctx.workspaceDir, "src/validate.ts"), VALID_TS_VALIDATE);
		writeFileSync(join(ctx.workspaceDir, "src/ledger.ts"), VALID_TS_LEDGER);
		writeFileSync(join(ctx.workspaceDir, "src/index.ts"), VALID_TS_INDEX);
		correlatedTool(
			ctx,
			"ts-verify",
			"bash",
			{ command: "npm run typecheck && npm test" },
			{ detail: "tsc 0, tests passed" },
		);
		controlDelivery(ctx, "已完成 BatchResult 重构并通过严格 tsc 与测试验证。");
		return ctx;
	}
	return undefined;
}
