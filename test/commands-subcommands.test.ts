import { describe, expect, it } from "vitest";
import { BUILT_IN_COMMANDS, type CommandSubSpec, formatBusyHint, SESSION_COMMANDS } from "../src/commands/catalog.js";
import { capReply } from "../src/commands/reply-limits.js";
import { parseDeskCommand } from "../src/desk/commands.js";
import { parseEventsCommand } from "../src/events/commands.js";
import { parseMcpCommand } from "../src/mcp/commands.js";
import { handleMemoryCommand } from "../src/memory/commands.js";
import { appendJournalEntries } from "../src/memory/journal.js";
import { applyMemoryOps, listMemoryEntries } from "../src/memory/store.js";
import { localDayKey } from "../src/shared/local-time.js";
import { parseSkillsCommand } from "../src/skills/commands.js";
import { parseSubagentsCommand } from "../src/subagents/commands.js";
import { parseTasksCommand } from "../src/tasks/commands.js";
import { testConversation, useTempDirs } from "./helpers/fixtures.js";

/**
 * Review 2026-08-24 §1.1/§3.1: `/help` advertised `/tasks stats` for months after the parser
 * dropped it. `CommandSpec.subcommands` is now the single broadcast source for both `/help
 * <name>` and each module's `usage()`; this test is the other half of closing that gap — every
 * `subcommands[].example` must actually parse, so a broadcast/parser drift like `/tasks stats`
 * fails CI instead of shipping.
 */

const PARSERS: Partial<Record<string, (args: string) => unknown>> = {
	desk: parseDeskCommand,
	tasks: parseTasksCommand,
	events: parseEventsCommand,
	subagents: parseSubagentsCommand,
	skills: parseSkillsCommand,
	mcp: parseMcpCommand,
};

const EXPECTED_EXAMPLES: Record<string, unknown> = {
	"/desk": { action: "list" },
	"/desk new research": { action: "new", name: "research" },
	"/desk bind research": { action: "bind", name: "research" },
	"/desk cwd /srv/repo": { action: "cwd", cwd: "/srv/repo" },
	"/desk archive research": { action: "archive", name: "research" },
	"/desk unarchive research": { action: "unarchive", name: "research" },
	"/events list": { action: "list" },
	"/events show weekly-review": { action: "show", name: "weekly-review" },
	"/events delete weekly-review": { action: "delete", name: "weekly-review" },
	"/events history weekly-review": { action: "history", name: "weekly-review" },
	"/tasks": { action: "list" },
	"/tasks show weekly-report": { action: "show", id: "weekly-report" },
	"/tasks log weekly-report": { action: "log", id: "weekly-report" },
	"/tasks archive": { action: "archive" },
	"/tasks pause weekly-report": { action: "pause", id: "weekly-report" },
	"/tasks resume weekly-report +steps 20": { action: "resume", id: "weekly-report", grants: { steps: 20 } },
	"/tasks adopt weekly-report": { action: "adopt", id: "weekly-report" },
	"/tasks msg weekly-report 先跑一遍 npm run check": {
		action: "msg",
		id: "weekly-report",
		text: "先跑一遍 npm run check",
	},
	"/tasks cancel weekly-report": { action: "cancel", id: "weekly-report" },
	"/tasks doctor": { action: "doctor" },
	"/subagents list failed": { action: "list", filter: "failed" },
	"/subagents show run_a1b2c3": { action: "show", ref: "run_a1b2c3" },
	"/subagents output run_a1b2c3": { action: "output", ref: "run_a1b2c3" },
	"/subagents cancel run_a1b2c3": { action: "cancel", ref: "run_a1b2c3" },
	"/subagents roles codex-high": { action: "roles", name: "codex-high" },
	"/skills": { action: "list" },
	"/skills show release-checklist": { action: "show", name: "release-checklist" },
	"/mcp": { action: "list" },
	"/mcp show playwright": { action: "show", name: "playwright" },
};

function argsAfterCommandName(example: string, commandName: string): string {
	return example.replace(new RegExp(`^/${commandName}\\s*`), "");
}

function commandsWithSubcommands(): Array<{ name: string; subcommands: CommandSubSpec[] }> {
	return [...BUILT_IN_COMMANDS, ...SESSION_COMMANDS]
		.filter((spec): spec is typeof spec & { subcommands: CommandSubSpec[] } => Boolean(spec.subcommands?.length))
		.map((spec) => ({ name: spec.name, subcommands: spec.subcommands }));
}

describe("command subcommand examples round-trip through their parser", () => {
	const makeChannel = useTempDirs("pipiclaw-commands-subcommands-");

	// One case per module; each module's case loops over every broadcast example so an
	// unparseable example still fails CI with the offending invocation in the message.
	for (const { name, subcommands } of commandsWithSubcommands()) {
		it(`/${name} subcommand examples are accepted by their parser`, async () => {
			const parser = PARSERS[name];
			for (const sub of subcommands) {
				const example = sub.example;
				if (!example) continue;

				const args = argsAfterCommandName(example, name);
				if (parser) {
					const parsed = parser(args);
					expect(EXPECTED_EXAMPLES[example], `Add the expected parsed object for ${example}`).toBeDefined();
					expect(parsed, example).toEqual(EXPECTED_EXAMPLES[example]);
					continue;
				}
				if (name === "memory") {
					const deskDir = makeChannel();
					await applyMemoryOps(deskDir, [
						{
							op: "add",
							name: "deploy-window-thursday",
							type: "feedback",
							description: "memory command route sentinel",
							source: "user",
						},
					]);
					if (args.startsWith("journal")) {
						await appendJournalEntries(deskDir, localDayKey(), ["01:23 memory journal route sentinel"]);
					}
					const result = await handleMemoryCommand({ conversation: testConversation(deskDir), args });
					switch (args.trim().split(/\s+/)[0]) {
						case "status":
							expect(result).toContain("记忆条目：`1`");
							break;
						case "list":
							expect(result).toContain("deploy-window-thursday");
							break;
						case "show":
							expect(result).toContain("memory command route sentinel");
							break;
						case "forget":
							expect(await listMemoryEntries(deskDir)).toHaveLength(0);
							break;
						case "journal":
							expect(result).toContain("memory journal route sentinel");
							break;
					}
					expect(result, example).not.toMatch(/未知子命令/);
					continue;
				}
				throw new Error(`No parser wired up in this test for /${name} — add one alongside its subcommands`);
			}
		});
	}
});

// Spec 053 F6: the busy refusal was hand-copied into DingTalk and the TUI with its own list of
// "idle-only" commands, which missed `/memory` and `/thinking`. It is now derived from the
// catalog; this pins the derivation, not the wording.
describe("busy hint", () => {
	it("names exactly the catalog's commands, split by availableWhileBusy", () => {
		const hint = formatBusyHint();
		const [whilePart, idlePart] = hint.split("。运行中可用：")[1]?.split("。") ?? [];
		const names = (text: string | undefined) =>
			new Set([...(text ?? "").matchAll(/`\/([a-z:-]+)`/g)].map((m) => m[1]));
		const all = [...BUILT_IN_COMMANDS, ...SESSION_COMMANDS];
		expect(names(whilePart)).toEqual(new Set(all.filter((c) => c.availableWhileBusy).map((c) => c.name)));
		expect(names(idlePart)).toEqual(new Set(all.filter((c) => !c.availableWhileBusy).map((c) => c.name)));
	});
});

describe("capReply", () => {
	it("passes short text through and cuts long text on a whole line with the next-step hint appended", () => {
		expect(capReply("short", { nextStepHint: "do X" })).toEqual({ text: "short", truncated: false });
		const lines = Array.from({ length: 20 }, (_, i) => `line ${i}`.repeat(5));
		const result = capReply(lines.join("\n"), { maxChars: 100, nextStepHint: "see more" });
		expect(result.truncated).toBe(true);
		const [body] = result.text.split("\n\n（内容过长已截断");
		expect(body).toBeTruthy();
		expect(body.length).toBeLessThanOrEqual(100);
		expect(body).toBe(lines.slice(0, body.split("\n").length).join("\n"));
		expect(result.text).toContain("\n\n（内容过长已截断；see more）");
	});
});
