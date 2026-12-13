import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createExecutor } from "../../../src/executor.js";
import { createTaskSpawner } from "../../../src/runtime/task-spawn.js";
import { createTaskDocument } from "../../../src/tasks/create.js";
import { pinRepair, repairId, verifyRepairProof } from "../../../src/tasks/repair.js";
import { readStoredTask } from "../../../src/tasks/store.js";
import { crash, startDaemon } from "../../support/daemon-process.js";
import { startMockProvider } from "../../support/mock-provider/server.js";
import { original, repair, seed, supported } from "../../support/repair.js";
import { bindChannelOnDisk, createDeterministicHarness, reply } from "../../support/runtime-harness.js";
import { cleanupE2ETestHome, createDeterministicHome } from "../../support/setup.js";

function audit(deskDir: string) {
	return JSON.parse(execFileSync(process.execPath, ["examples/repair/report.mjs", deskDir], { encoding: "utf8" }));
}

describe.skipIf(!supported)("automatic repair", () => {
	it("delivers a tested patch after one counterexample, deduplicates the revision and preserves local edits", async () => {
		// A partial fix must reach rework. Mutation: accepting the first failing candidate prevents the second request.
		let id = "";
		const h = await createDeterministicHarness({
			services: true,
			events: true,
			seed: ({ deskDir, homeDir }) => {
				const path = join(homeDir, "models.json");
				const models = JSON.parse(readFileSync(path, "utf8"));
				models.providers["e2e-mock"].models[0].cost = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 };
				writeFileSync(path, JSON.stringify(models));
				id = seed(deskDir).id;
			},
		});
		const when = (r: { lastUserText: string }) => r.lastUserText.startsWith("[REPAIR ");
		h.model.script.route({
			name: "repair",
			when,
			respond: [
				{
					...reply.json({ edits: [{ oldText: "n+1", newText: "n===-1?0:n" }] }),
					usage: { prompt_tokens: 180, completion_tokens: 20, total_tokens: 200 },
				},
				{
					...reply.json({ edits: [{ oldText: "=> n===-1?0:n;", newText: "=> Math.max(0,n);" }] }),
					usage: { prompt_tokens: 200, completion_tokens: 30, total_tokens: 230 },
				},
			],
		});
		const held = h.model.script.hold({ when: (r) => r.lastUserText.startsWith("[REPAIR 2]"), timeoutMs: 30000 });
		const publish = (at: string) => {
			const path = join(h.deskDir, "events", "repair.pending");
			writeFileSync(path, JSON.stringify({ type: "one-shot", at, channelId: h.channelId, task: { repair } }));
			utimesSync(path, new Date(at), new Date(at));
			renameSync(path, join(h.deskDir, "events", "repair.json"));
		};
		try {
			const local = `${original}// local\n`;
			writeFileSync(join(h.deskDir, repair.source), local);
			publish("2020-01-06T09:00:00+08:00");
			const second = await held.arrived;
			const first = h.model.requests.find(when)!;
			expect(first.lastUserText).not.toContain("regression.test.ts");
			expect(Object.keys(JSON.parse(second.lastUserText.split("\n")[1]!).tests)).toEqual([repair.tests[1]]);
			expect(JSON.parse(second.lastUserText.split("\n")[1]!).failures).toEqual([
				expect.stringContaining("negative"),
			]);
			expect(second.tools).toHaveLength(0);
			held.release();
			await h.runtime.taskLane.drained();
			expect(h.deliveries).toHaveLength(0);
			const archived = await readStoredTask(h.deskDir, id, true);
			expect(archived?.fields).toMatchObject({ outcome: "completed", usage: { steps: 2 } });
			const dir = join(h.deskDir, "work", id);
			await verifyRepairProof(dir, archived!.fields.repair!);
			const patch = join(dir, "candidate.patch");
			execFileSync("git", ["apply", "--cached", "--check", patch], { cwd: h.deskDir });
			expect(readFileSync(join(h.deskDir, repair.source), "utf8")).toBe(local);
			const spawn = createTaskSpawner({
				getDeskDir: () => h.deskDir,
				pinRepair: () => pinRepair(createExecutor(), h.deskDir, repair),
				wake: () => {
					throw new Error("duplicate admission");
				},
				notify: async () => {},
			});
			expect(
				await spawn({
					eventName: "repair",
					desk: "e2e",
					channelId: h.channelId,
					template: { title: "repeat", goal: "repair", repair },
					occurrence: new Date(),
				}),
			).toEqual({ outcome: "exists", id });
			expect(h.model.requests.filter(when)).toHaveLength(2);
			expect(audit(h.deskDir)).toMatchObject({
				recovered: 1,
				knownTokens: 430,
				unknownCosts: 0,
				patches: 1,
				proposalAttempts: 2,
				incomplete: [],
			});
			writeFileSync(patch, "changed");
			expect(audit(h.deskDir)).toMatchObject({ patches: 0, incomplete: [id], patchesPerMillionKnownTokens: null });
			await expect(verifyRepairProof(dir, archived!.fields.repair!)).rejects.toThrow();
		} finally {
			held.release();
			await h.shutdown();
		}
	});
	it("stops on a spent budget, then checks a clean revision without calling the provider", async () => {
		// A spent repair cannot wait for extra budget. Mutation: removing the clean exit causes an extra provider request.
		const h = await createDeterministicHarness();
		try {
			const { git } = seed(h.deskDir);
			const run = async (steps: number) => {
				const plan = await pinRepair(createExecutor(), h.deskDir, repair);
				const id = repairId(plan);
				await createTaskDocument({
					deskDir: h.deskDir,
					id,
					channel: h.channelId,
					origin: "repair",
					repair: plan,
					input: { title: "repair", goal: "repair", dod: "- [ ] verified", budget: { steps } },
				});
				await h.runtime.taskLane.runOnce();
				await h.runtime.taskLane.drained();
				const dir = join(h.deskDir, "work", id);
				expect(existsSync(join(dir, "candidate.patch"))).toBe(false);
				return [
					(await readStoredTask(h.deskDir, id, true))?.fields.outcome,
					JSON.parse(readFileSync(join(dir, "result.json"), "utf8")).outcome,
				];
			};
			h.model.script.route({
				name: "partial",
				when: (r) => r.lastUserText.startsWith("[REPAIR "),
				respond: [
					reply.json({ edits: [{ oldText: "n+1", newText: "n" }] }),
					reply.json({ edits: [{ oldText: "n+1", newText: "n + 1" }] }),
				],
			});
			expect(await run(1)).toEqual(["cancelled", "exhausted"]);
			expect(h.model.requests).toHaveLength(1);
			writeFileSync(join(h.deskDir, repair.source), original.replace("n+1", "n<0?0:n"));
			git("-c", "user.name=e2e", "-c", "user.email=test@localhost", "commit", "-am", "fixed");
			expect(await run(2)).toEqual(["completed", "clean"]);
			expect(audit(h.deskDir)).toMatchObject({
				patches: 0,
				clean: 1,
				stopped: { exhausted: 1 },
				proposalAttempts: 1,
			});
			expect(h.model.requests).toHaveLength(1);
			writeFileSync(join(h.deskDir, repair.source), `${original}// regression\n`);
			git("-c", "user.name=e2e", "-c", "user.email=test@localhost", "commit", "-am", "regression");
			expect(await run(2)).toEqual(["cancelled", "unchanged"]);
			expect(h.model.requests).toHaveLength(2);
			expect(h.deliveries).toHaveLength(0);
		} finally {
			await h.shutdown();
		}
	});
	it("never repeats a paid request after process death and terminates without user input", async () => {
		// A claimed step has unknown spend. Mutation: rerunning the first attempt after interruption dispatches twice.
		const model = await startMockProvider();
		const home = createDeterministicHome({ mockBaseUrl: model.baseUrl });
		const channel = "dingtalk:dm:e2e_user";
		const deskDir = join(home.workspaceDir, "desk-e2e");
		let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
		const held = model.script.hold({ when: (r) => r.lastUserText.startsWith("[REPAIR "), timeoutMs: 15000 });
		try {
			await bindChannelOnDisk(home.workspaceDir, channel);
			const { id, plan } = seed(deskDir);
			await createTaskDocument({
				deskDir,
				id,
				origin: "repair",
				channel,
				input: { title: "repair", goal: "repair", dod: "- [ ] verified" },
				repair: plan,
			});
			model.script.route({
				name: "interrupted",
				when: (r) => r.lastUserText.startsWith("[REPAIR "),
				respond: [reply.json({ edits: [] })],
				repeat: true,
			});
			daemon = await startDaemon(home.homeDir);
			await daemon.call("task-scan");
			await held.arrived;
			await crash(daemon.child);
			held.release();
			daemon = await startDaemon(home.homeDir);
			await daemon.call("task-scan");
			await daemon.call("task-drain");
			expect(model.requests).toHaveLength(1);
			expect(audit(deskDir)).toMatchObject({
				incomplete: [id],
				unknownCosts: 1,
				patchesPerMillionKnownTokens: null,
			});
			expect((await readStoredTask(deskDir, id, true))?.fields).toMatchObject({
				outcome: "cancelled",
				usage: { unknownCostCount: 1 },
			});
		} finally {
			held.release();
			if (daemon) await crash(daemon.child);
			await model.close();
			cleanupE2ETestHome(home.homeDir);
		}
	});
});
