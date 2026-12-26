import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WakeEvent } from "../src/channel/channel-event.js";
import { handleEventsCommand } from "../src/events/commands.js";
import { parseScheduledEventContent } from "../src/events/parse.js";
import { TriggerService } from "../src/events/trigger.js";
import { TriggerDedupeStore } from "../src/events/trigger-dedupe.js";
import type { SpawnTaskRequest, TriggerEvent } from "../src/events/types.js";
import { validateScheduledEvent } from "../src/events/validation.js";
import { createEventsWatcher } from "../src/events/watcher.js";
import { createExecutor, type Executor } from "../src/executor.js";
import { manageEvent } from "../src/tools/event-manage.js";

const dirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	while (dirs.length > 0) {
		const dir = dirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("trigger event parsing and validation", () => {
	it("parses default webapi trigger and explicit hmac-sha256 trigger", () => {
		const webapi = parseScheduledEventContent(
			JSON.stringify({
				type: "trigger",
				channelId: "dingtalk:dm:u1",
				text: "Handle deploy hook",
			}),
			"deploy.json",
		);
		expect(webapi.type).toBe("trigger");
		if (webapi.type === "trigger") {
			expect(webapi.trigger.auth).toBe("webapi");
			expect(webapi.trigger.dedupeWindowSec).toBe(300);
		}

		const hmac = parseScheduledEventContent(
			JSON.stringify({
				type: "trigger",
				channelId: "dingtalk:dm:u1",
				text: "Handle GitHub PR webhook",
				trigger: {
					auth: "hmac-sha256",
					secretEnv: "GITHUB_WEBHOOK_SECRET",
					signatureHeader: "X-Hub-Signature-256",
					dedupeHeader: "X-GitHub-Delivery",
					dedupeWindowSec: 600,
					cooldownSec: 15,
				},
			}),
			"pr.json",
		);
		expect(hmac.type).toBe("trigger");
		if (hmac.type === "trigger") {
			expect(hmac.trigger).toEqual({
				auth: "hmac-sha256",
				secretEnv: "GITHUB_WEBHOOK_SECRET",
				signatureHeader: "x-hub-signature-256",
				dedupeHeader: "x-github-delivery",
				dedupeWindowSec: 600,
				cooldownSec: 15,
			});
		}
		expect(() => validateScheduledEvent(hmac)).not.toThrow();
	});

	it("rejects plaintext secrets, invalid secretEnv, optimize task templates, and slow preAction timeouts", () => {
		expect(() =>
			parseScheduledEventContent(
				JSON.stringify({
					type: "trigger",
					channelId: "dingtalk:dm:u1",
					text: "bad",
					trigger: { auth: "hmac-sha256", secret: "hardcoded-secret" },
				}),
				"bad.json",
			),
		).toThrow(/Plaintext 'secret' is forbidden/);

		expect(() =>
			parseScheduledEventContent(
				JSON.stringify({
					type: "trigger",
					channelId: "dingtalk:dm:u1",
					text: "bad",
					trigger: { auth: "hmac-sha256", secretEnv: "not-valid-env" },
				}),
				"bad.json",
			),
		).toThrow(/secretEnv/);

		expect(() =>
			parseScheduledEventContent(
				JSON.stringify({
					type: "trigger",
					channelId: "dingtalk:dm:u1",
					task: { title: "opt", goal: "g", dod: "- [ ] x", mode: "optimize" },
					trigger: { auth: "webapi" },
				}),
				"opt.json",
			),
		).toThrow(/optimize/);

		const slow = parseScheduledEventContent(
			JSON.stringify({
				type: "trigger",
				channelId: "dingtalk:dm:u1",
				text: "slow filter",
				trigger: { auth: "webapi" },
				preAction: { type: "bash", command: "exit 0", timeoutMs: 20_000 },
			}),
			"slow.json",
		);
		expect(() => validateScheduledEvent(slow)).toThrow(/15000/);
	});

	it("supports event_manage (with reachable trigger endpoint hints) and /events list rendering for triggers", async () => {
		const deskDir = makeTempDir("pipiclaw-ev-trig-desk-");
		const historyPath = join(deskDir, "history.jsonl");
		const baseOpts = {
			deskDir,
			channelId: "dingtalk:dm:u1",
			tasksEnabled: true,
			commandGuardConfig: { enabled: true, additionalDenyPatterns: [], allowPatterns: [] },
		};
		const emptyList = await manageEvent(
			{ ...baseOpts, triggerEndpoints: { socketPath: "/tmp/pi/api.sock" } },
			{ action: "list" },
		);
		expect(emptyList.notice).toContain("/tmp/pi/api.sock");
		expect(emptyList.notice).toContain("TCP is off");

		const created = await manageEvent(
			{
				...baseOpts,
				triggerEndpoints: { socketPath: "/tmp/pi/api.sock", tcpBaseUrl: "http://127.0.0.1:8787" },
			},
			{
				action: "create",
				name: "gh-ci",
				definition: {
					type: "trigger",
					text: "Check CI failure",
					trigger: {
						auth: "hmac-sha256",
						secretEnv: "GH_HOOK_SECRET_UNSET_TEST",
						dedupeHeader: "x-github-delivery",
					},
				},
			},
		);
		expect(created.eventType).toBe("trigger");
		expect(created.notice).toContain("/v1/triggers/");
		expect(created.notice).toContain("GH_HOOK_SECRET_UNSET_TEST");
		expect(created.notice).toContain("/tmp/pi/api.sock");
		expect(created.notice).toContain("http://127.0.0.1:8787/v1/triggers/");
		expect(created.notice).toContain("currently unset");

		const disabledRuntime = await manageEvent(
			{ ...baseOpts, triggerEndpoints: {} },
			{
				action: "update",
				name: "gh-ci",
				definition: {
					type: "trigger",
					text: "Check CI failure v2",
					trigger: { auth: "webapi" },
				},
			},
		);
		expect(disabledRuntime.notice).toContain("channels.webapi is disabled");

		const listed = await handleEventsCommand({
			args: "list",
			desk: "alpha",
			deskDir,
			historyPath,
			describeChannel: () => ({ label: "私聊「测试」", boundHere: true, reachable: true }),
		});
		expect(listed).toContain("gh-ci");
		expect(listed).toContain("POST /v1/triggers/alpha/gh-ci");
	});
});

describe("TriggerService execution, dedupe, preAction, and task spawn", () => {
	function setupTriggerEnv(event: TriggerEvent, options?: { executor?: Executor; now?: () => number }) {
		const root = makeTempDir("pipiclaw-trig-svc-");
		const deskDir = join(root, "workspace", "desk-default");
		const stateDir = join(root, "state");
		mkdirSync(join(deskDir, "events"), { recursive: true });
		writeFileSync(join(deskDir, "events", "ci-hook.json"), `${JSON.stringify(event, null, 2)}\n`);

		const dispatches: WakeEvent[] = [];
		const spawns: SpawnTaskRequest[] = [];
		const watcher = createEventsWatcher({
			desk: "default",
			deskDir,
			sink: { enqueueEvent: () => true },
			executor: options?.executor ?? createExecutor(),
			isBound: () => true,
			isReachable: () => true,
			historyPath: join(stateDir, "events", "history.jsonl"),
		});
		watcher.start();

		const makeService = () =>
			new TriggerService({
				stateDir,
				getWatcher: (desk) => (desk === "default" ? watcher : undefined),
				getDeskDir: () => deskDir,
				getDeskCwd: () => deskDir,
				executor: options?.executor ?? createExecutor(),
				getCommandGuardConfig: () => ({ enabled: true, additionalDenyPatterns: [], allowPatterns: [] }),
				isBound: () => true,
				isReachable: () => true,
				isTasksEnabled: () => true,
				dispatch: async (wake) => {
					dispatches.push(wake);
					return "delivered" as const;
				},
				spawnTask: async (req) => {
					spawns.push(req);
					return { outcome: "spawned", id: `${req.eventName}-${req.deliveryKey ?? "1"}` };
				},
				historyPath: join(stateDir, "events", "history.jsonl"),
				now: options?.now,
			});

		return { root, deskDir, stateDir, watcher, dispatches, spawns, makeService };
	}

	it("resolves newly created, updated, and deleted triggers immediately (zero debounce wait), sets awaited presentation, and persists dedupe across restarts", async () => {
		let now = 1_700_000_000_000;
		const env = setupTriggerEnv(
			{
				type: "trigger",
				channelId: "dingtalk:dm:u1",
				text: "Investigate CI alert",
				trigger: { auth: "webapi", dedupeHeader: "x-github-delivery", dedupeWindowSec: 300 },
			},
			{ now: () => now },
		);
		try {
			// No artificial sleep: `lookupAuth`/`handleTrigger` sync on demand without waiting for initial scan or 100ms debounce.
			const service1 = env.makeService();
			expect((await service1.lookupAuth("default", "ci-hook"))?.auth).toBe("webapi");

			const rawBody = Buffer.from(JSON.stringify({ conclusion: "failure", sha: "abc1234" }));
			const first = await service1.handleTrigger({
				desk: "default",
				name: "ci-hook",
				rawBody,
				contentType: "application/json",
				headers: { "x-github-delivery": "deliv-42" },
				listener: "socket",
				principalName: "local",
			});
			expect(first.status).toBe("accepted");
			expect(env.dispatches).toHaveLength(1);
			expect(env.dispatches[0]!.producer).toBe("TRIGGER");
			expect(env.dispatches[0]!.presentation).toBe("awaited");
			expect(env.dispatches[0]!.text).toContain('<trigger_payload untrusted="true"');
			expect(env.dispatches[0]!.text).toContain("abc1234");
			const match = /path="([^"]+)"/.exec(env.dispatches[0]!.text);
			expect(match?.[1] && existsSync(match[1])).toBe(true);
			expect(readFileSync(match![1]!, "utf-8")).toContain("abc1234");

			// Immediate hot create -> update -> delete must reflect on the very next call with zero debounce sleep.
			const hotPath = join(env.deskDir, "events", "hot-hook.json");
			writeFileSync(
				hotPath,
				JSON.stringify({
					type: "trigger",
					channelId: "dingtalk:dm:u1",
					text: "HOT_V1",
					trigger: { auth: "webapi" },
				}),
			);
			expect((await service1.lookupAuth("default", "hot-hook"))?.auth).toBe("webapi");

			writeFileSync(
				hotPath,
				JSON.stringify({
					type: "trigger",
					channelId: "dingtalk:dm:u1",
					text: "HOT_V2",
					trigger: { auth: "hmac-sha256", secretEnv: "HOT_SECRET" },
				}),
			);
			expect(await service1.lookupAuth("default", "hot-hook")).toMatchObject({
				auth: "hmac-sha256",
				secretEnv: "HOT_SECRET",
			});
			const hotRes = await service1.handleTrigger({
				desk: "default",
				name: "hot-hook",
				rawBody: Buffer.from('{"v":2}'),
				contentType: "application/json",
				headers: {},
				listener: "socket",
				principalName: "local",
			});
			expect(hotRes.status).toBe("accepted");
			expect(env.dispatches.at(-1)!.text).toContain("HOT_V2");

			rmSync(hotPath);
			expect(await service1.lookupAuth("default", "hot-hook")).toBeUndefined();
			const afterDelete = await service1.handleTrigger({
				desk: "default",
				name: "hot-hook",
				rawBody: Buffer.from('{"v":3}'),
				contentType: "application/json",
				headers: {},
				listener: "socket",
				principalName: "local",
			});
			expect(afterDelete.status).toBe("not_found");

			// New service instance simulates a daemon restart: dedupe must still suppress replay.
			const service2 = env.makeService();
			const replay = await service2.handleTrigger({
				desk: "default",
				name: "ci-hook",
				rawBody,
				contentType: "application/json",
				headers: { "x-github-delivery": "deliv-42" },
				listener: "socket",
				principalName: "local",
			});
			expect(replay.status).toBe("duplicate");
			expect(env.dispatches).toHaveLength(2);

			// Past dedupeWindowSec: same key is accepted again.
			now += 301_000;
			const afterExpiry = await service2.handleTrigger({
				desk: "default",
				name: "ci-hook",
				rawBody,
				contentType: "application/json",
				headers: { "x-github-delivery": "deliv-42" },
				listener: "socket",
				principalName: "local",
			});
			expect(afterExpiry.status).toBe("accepted");
			expect(env.dispatches).toHaveLength(3);
		} finally {
			env.watcher.stop();
		}
	});

	it("runs fast preAction with env vars: nonzero filters with 0 dispatch, error does not commit dedupe", async () => {
		const calls: Array<{ cmd: string; env?: Record<string, string> }> = [];
		let mode: "block" | "fail" | "pass" = "block";
		const fakeExec: Executor = {
			async exec(cmd, opts) {
				calls.push({ cmd, env: opts?.env });
				if (mode === "fail") throw new Error("transient script failure");
				if (mode === "block") return { stdout: "", stderr: "", code: 1 };
				return { stdout: "SUMMARY: PR #42 checks failed on lint\n", stderr: "", code: 0 };
			},
			spawnManaged: async () => {
				throw new Error("not implemented");
			},
		};
		const env = setupTriggerEnv(
			{
				type: "trigger",
				channelId: "dingtalk:dm:u1",
				text: "Check PR",
				trigger: { auth: "webapi", dedupeField: "eventId", dedupeWindowSec: 300 },
				preAction: { type: "bash", command: "node filter.mjs", timeout: 5000 },
			},
			{ executor: fakeExec },
		);
		try {
			const service = env.makeService();

			// 1. Filtered (exit 1) -> 0 dispatch, commits dedupe so retry is duplicate.
			const filtered = await service.handleTrigger({
				desk: "default",
				name: "ci-hook",
				rawBody: Buffer.from(JSON.stringify({ eventId: "e-filtered" })),
				contentType: "application/json",
				headers: {},
				listener: "socket",
				principalName: "local",
			});
			expect(filtered.status).toBe("filtered");
			expect(env.dispatches).toHaveLength(0);
			expect(calls[0]?.env?.PIPICLAW_TRIGGER_NAME).toBe("ci-hook");
			expect(calls[0]?.env?.PIPICLAW_TRIGGER_PAYLOAD_FILE).toBeTruthy();

			const retryFiltered = await service.handleTrigger({
				desk: "default",
				name: "ci-hook",
				rawBody: Buffer.from(JSON.stringify({ eventId: "e-filtered" })),
				contentType: "application/json",
				headers: {},
				listener: "socket",
				principalName: "local",
			});
			expect(retryFiltered.status).toBe("duplicate");

			// 2. Transient script error -> returns error and MUST NOT commit dedupe so retry succeeds.
			mode = "fail";
			const errored = await service.handleTrigger({
				desk: "default",
				name: "ci-hook",
				rawBody: Buffer.from(JSON.stringify({ eventId: "e-retry" })),
				contentType: "application/json",
				headers: {},
				listener: "socket",
				principalName: "local",
			});
			expect(errored.status).toBe("error");
			expect(env.dispatches).toHaveLength(0);

			mode = "pass";
			const recovered = await service.handleTrigger({
				desk: "default",
				name: "ci-hook",
				rawBody: Buffer.from(JSON.stringify({ eventId: "e-retry" })),
				contentType: "application/json",
				headers: {},
				listener: "socket",
				principalName: "local",
			});
			expect(recovered.status).toBe("accepted");
			expect(env.dispatches).toHaveLength(1);
			expect(env.dispatches[0]!.text).toContain("SUMMARY: PR #42 checks failed on lint");
		} finally {
			env.watcher.stop();
		}
	});

	it("enforces cooldown and spawns task instances for task-template triggers", async () => {
		const now = 1_700_000_000_000;
		const env = setupTriggerEnv(
			{
				type: "trigger",
				channelId: "dingtalk:dm:u1",
				task: { title: "Fix CI", goal: "Diagnose and fix failure", dod: "- [ ] green" },
				trigger: { auth: "webapi", cooldownSec: 60 },
			},
			{ now: () => now },
		);
		try {
			const service = env.makeService();
			const first = await service.handleTrigger({
				desk: "default",
				name: "ci-hook",
				rawBody: Buffer.from(JSON.stringify({ run: 1 })),
				contentType: "application/json",
				headers: {},
				listener: "socket",
				principalName: "local",
			});
			expect(first.status).toBe("accepted");
			expect(env.spawns).toHaveLength(1);
			expect(env.spawns[0]!.template.goal).toContain('<trigger_payload untrusted="true"');

			const duringCooldown = await service.handleTrigger({
				desk: "default",
				name: "ci-hook",
				rawBody: Buffer.from(JSON.stringify({ run: 2 })),
				contentType: "application/json",
				headers: {},
				listener: "socket",
				principalName: "local",
			});
			expect(duringCooldown.status).toBe("cooldown");
			expect(env.spawns).toHaveLength(1);
		} finally {
			env.watcher.stop();
		}
	});

	it("clips multi-byte UTF-8 preAction stdout by byte budget and still accepts when dedupe commit fails after dispatch", async () => {
		const env = setupTriggerEnv({
			type: "trigger",
			channelId: "dingtalk:dm:u1",
			text: "Check CJK output",
			trigger: { auth: "webapi" },
			preAction: {
				type: "bash",
				command: `node -e "process.stdout.write('中'.repeat(1200))"`,
			},
		});
		const commitSpy = vi.spyOn(TriggerDedupeStore.prototype, "commit").mockRejectedValueOnce(new Error("ENOSPC"));
		try {
			const service = env.makeService();
			const res = await service.handleTrigger({
				desk: "default",
				name: "ci-hook",
				rawBody: Buffer.from('{"ok":true}'),
				contentType: "application/json",
				headers: {},
				listener: "socket",
				principalName: "local",
			});
			expect(res.status).toBe("accepted");
			expect(env.dispatches).toHaveLength(1);
			const match = /<trigger_payload untrusted="true"[^>]*>\n([\s\S]*?)\n<\/trigger_payload>/.exec(
				env.dispatches[0]!.text,
			);
			expect(match?.[1]).toBeDefined();
			expect(Buffer.byteLength(match![1]!, "utf-8")).toBeLessThanOrEqual(2_048);
		} finally {
			commitSpy.mockRestore();
			env.watcher.stop();
		}
	});
});
