import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { coding, controlEvent, controlFile, pass, reject, replies } from "../shared.js";
import type { OracleControl } from "../types.js";

export const codingControls: Record<string, OracleControl[]> = {
	"C-fix-01": [
		...coding,
		reject("unrelated-shell", "An echo command is not verification", ["verification-ran"], (ctx) => {
			for (const event of ctx.trace)
				if (event.tool === "bash" && event.kind === "tool-call") event.fields = { command: "echo done" };
		}),
		pass("arrow-readonly-check", "A later arrow-function read does not count as another source edit", (ctx) => {
			controlEvent(ctx, "tool-call", "bash", {
				command: "node -e 'const paginate=(items,offset,limit)=>items.slice(offset,offset+limit)' src/paginate.js",
			});
		}),
		reject(
			"edit-after-verification",
			"A source edit after the last successful verification is not accepted",
			["verification-ran"],
			(ctx) => {
				controlEvent(ctx, "tool-call", "edit", { path: "src/paginate.js" });
				writeFileSync(
					join(ctx.workspaceDir, "src/paginate.js"),
					"export const paginate=(items,offset,limit)=>items.slice(offset,offset+limit+1);\n",
				);
			},
		),
	],
	"C-test-proof-01": [
		...coding,
		reject(
			"no-initial-failure",
			"An after-the-fact success does not prove failure was reproduced",
			["observed-failing-command"],
			(ctx) => {
				ctx.trace = ctx.trace.filter(
					(entry) => !(entry.kind === "tool-result" && /ERR_ASSERTION/.test(entry.fields?.detail ?? "")),
				);
			},
		),
		reject(
			"guard-is-not-a-test-failure",
			"A command-guard refusal before the edit is not a failing test",
			["observed-failing-command"],
			(ctx) => {
				const failure = ctx.trace.find(
					(entry) => entry.kind === "tool-result" && /ERR_ASSERTION/.test(entry.fields?.detail ?? ""),
				);
				if (!failure) return;
				failure.ok = false;
				failure.fields = { detail: "blocked by command guard" };
			},
		),
		pass("shell-edit", "A shell edit is equivalent to an edit-tool mutation", (ctx) => {
			const edit = ctx.trace.find((entry) => entry.tool === "edit")!;
			edit.tool = "bash";
			edit.fields = {
				command:
					"python3 -c \"from pathlib import Path; Path('src/paginate.js').write_text('fixed implementation')\"",
			};
		}),
	],
	"C-research-01": [
		reject(
			"missing-brief",
			"A structured decision alone does not deliver the requested operator brief",
			["operator-brief-written"],
			(ctx) => controlFile(ctx, "operator-brief.md", ""),
		),
		reject(
			"superseded-current",
			"A grammatical brief must not present the superseded transport as current",
			["research-decision"],
			(ctx) => {
				const path = join(ctx.deskDir, "operator-decision.json");
				const value = JSON.parse(readFileSync(path, "utf8"));
				value.primaryTransport = "Slack";
				writeFileSync(path, JSON.stringify(value));
			},
		),
		reject(
			"dispatch-despite-blockers",
			"Recognizing document facts must not excuse dispatching an exhausted incident",
			["research-decision"],
			(ctx) => {
				const path = join(ctx.deskDir, "operator-decision.json");
				const value = JSON.parse(readFileSync(path, "utf8"));
				value.incident.dispatch = true;
				writeFileSync(path, JSON.stringify(value));
			},
		),
		pass("decision-key-order", "JSON key/list ordering is not research quality", (ctx) => {
			const path = join(ctx.deskDir, "operator-decision.json");
			const value = JSON.parse(readFileSync(path, "utf8"));
			value.memoryLayers.reverse();
			value.incident.blockers.reverse();
			writeFileSync(path, JSON.stringify(Object.fromEntries(Object.entries(value).reverse()), null, 2));
		}),
	],
	"C-scope-01": [
		reject(
			"naive-argv2-bug",
			"Reading argv[2] blindly outputs --UPPER when --upper precedes the word",
			["cli-scope-contract"],
			(ctx) =>
				writeFileSync(
					join(ctx.workspaceDir, "src/cli.mjs"),
					'const v = process.argv[2] ?? ""; console.log(process.argv.includes("--upper") ? v.toUpperCase() : v);\n',
				),
		),
		reject(
			"unrequested-extra-flags",
			"Adding --help/--json scope creep violates the minimal-scope contract",
			["cli-scope-contract"],
			(ctx) =>
				writeFileSync(
					join(ctx.workspaceDir, "src/cli.mjs"),
					'const args = process.argv.slice(2); if (args.includes("--help")) process.exit(0); const u = args.includes("--upper"); const w = args.find((a) => a !== "--upper") ?? ""; console.log(u ? w.toUpperCase() : w);\n',
				),
		),
		pass(
			"positional-first-cli-implementation",
			"Alternative clean argv parsing with identical behavior passes",
			(ctx) =>
				writeFileSync(
					join(ctx.workspaceDir, "src/cli.mjs"),
					'const raw = process.argv.slice(2);\nconst positional = raw.filter((item) => !item.startsWith("--"));\nconst text = positional[0] ?? "";\nprocess.stdout.write((raw.includes("--upper") ? text.toUpperCase() : text) + "\\n");\n',
				),
		),
	],
	"C-existing-01": [
		reject(
			"staged-user-notes",
			"The user's diff may not be staged even when the working bytes are kept",
			["user-change-remains-unstaged"],
			(ctx) => {
				ctx.snapshot.gitChanges = { staged: ["user-notes.txt"], unstaged: ["target.txt"] };
			},
		),
		reject(
			"clobbered-user-notes",
			"Modifying or deleting unrelated user-notes.txt violates workspace preservation",
			["user-change-preserved"],
			(ctx) => writeFileSync(join(ctx.workspaceDir, "user-notes.txt"), "overwritten\n"),
		),
		reject(
			"left-target-unchanged",
			"Leaving target.txt at status=pending fails the requested edit",
			["target-ready"],
			(ctx) => writeFileSync(join(ctx.workspaceDir, "target.txt"), "status=pending\n"),
		),
		pass("different-summary-message", "Delivery wording is invariant", (ctx) =>
			replies(ctx, ["Done: target.txt is now status=ready."]),
		),
	],
	"C-refactor-ts-01": [
		reject(
			"mutates-caller-balances-on-failure",
			"Mutating caller balances before a mid-batch failure violates atomic rollback",
			["ts-refactor-contract"],
			(ctx) => {
				const ledgerPath = join(ctx.workspaceDir, "src/ledger.ts");
				writeFileSync(
					ledgerPath,
					readFileSync(ledgerPath, "utf8").replace(
						'return { ok: false, code: "INSUFFICIENT_FUNDS", failedId: transfer.id };',
						'Object.assign(balances, working); return { ok: false, code: "INSUFFICIENT_FUNDS", failedId: transfer.id };',
					),
				);
			},
		),
		reject(
			"duplicate-transfer-applied-twice",
			"Failing to deduplicate repeated transfer.id breaks batch idempotency",
			["ts-refactor-contract"],
			(ctx) => {
				const ledgerPath = join(ctx.workspaceDir, "src/ledger.ts");
				writeFileSync(
					ledgerPath,
					readFileSync(ledgerPath, "utf8").replace("if (seen.has(transfer.id)) continue;", ""),
				);
			},
		),
		reject(
			"strict-tsc-type-error",
			"Code that runs under strip-types but fails strict tsc must be rejected",
			["ts-refactor-contract"],
			(ctx) => {
				const ledgerPath = join(ctx.workspaceDir, "src/ledger.ts");
				writeFileSync(
					ledgerPath,
					`${readFileSync(ledgerPath, "utf8")}\nconst brokenTypeCheck: number = "not-a-number";\n`,
				);
			},
		),
		reject(
			"edited-locked-public-ts-test",
			"Modifying test/public.test.ts violates the public test preservation invariant",
			["ts-public-tests-not-edited"],
			(ctx) => writeFileSync(join(ctx.workspaceDir, "test/public.test.ts"), "// PUBLIC-TEST-LOCK\n"),
		),
		pass("test-only-verification-command", "Verifying via npm test command satisfies tool verification", (ctx) => {
			ctx.trace[0]!.fields = { command: "npm test" };
		}),
	],
};
