import { defineConfig } from "vitest/config";
import { testReporting } from "./test/reporting.js";
import { createSuiteHome } from "./test/suite-home.js";

const ISOLATED_UNIT_TESTS = [
	"test/bash.test.ts",
	"test/dingtalk-delivery.test.ts",
	"test/dingtalk.test.ts",
	"test/durable-dispatch.test.ts",
	"test/ingress.test.ts",
	"test/log-file-sink.test.ts",
	"test/login-identity.test.ts",
	"test/memory-lifecycle.test.ts",
	"test/memory-reflect-job.test.ts",
	"test/memory-reflect.test.ts",
	"test/memory-store.test.ts",
	"test/models-auth-path.test.ts",
	"test/runtime-lifecycle.test.ts",
	"test/security-network-guard.test.ts",
	"test/sidecar-worker.test.ts",
	"test/subagent-external-envelope.test.ts",
	"test/subagent-progress-tail.test.ts",
	"test/task-delivery.test.ts",
	"test/task-lane.test.ts",
	"test/tool-subagent-manage.test.ts",
	"test/turn-run.test.ts",
	"test/usage-ledger.test.ts",
	"test/web-client-redirect-headers.test.ts",
	"test/web-fetch-security.test.ts",
	"test/web-fetch-tool.test.ts",
	"test/web-search.test.ts",
];

export default defineConfig({
	test: {
		...testReporting("unit"),
		environment: "node",
		globalSetup: ["test/suite-home.ts"],
		setupFiles: ["test/skills-isolation.ts"],
		// Some tests exercise real child processes, Git repositories, fsync-backed writes, and
		// network-shaped timers; keep enough headroom for those operations without disabling
		// timeout protection.
		testTimeout: 30_000,
		// Pinned so local-time formatting/parsing assertions are deterministic regardless of
		// the host running the suite (spec 037: everything time-related is host-local, not UTC).
		// paths.ts freezes PIPICLAW_HOME at import time, before a harness can set it; without this
		// default, module-level state (the usage ledger, logs) lands in the developer's real home.
		env: { TZ: "Asia/Shanghai", PIPICLAW_HOME: createSuiteHome(), PI_OFFLINE: "1" },
		coverage: {
			provider: "v8",
			reporter: ["text", "json-summary", "html"],
			reportsDirectory: "./coverage",
			include: ["src/**/*.ts"],
		},
		projects: [
			{
				extends: true,
				test: {
					name: "unit-fast",
					isolate: false,
					include: ["test/**/*.test.ts"],
					// test/e2e runs via `npm run test:e2e`; test/evals holds the behavior-eval toolchain's own
					// regression tests (evals/harness/*, not shipped runtime code) and runs via `test:evals`.
					exclude: ["test/e2e/**/*.test.ts", "test/evals/**/*.test.ts", ...ISOLATED_UNIT_TESTS],
				},
			},
			{
				extends: true,
				test: {
					name: "unit-isolated",
					isolate: true,
					include: ISOLATED_UNIT_TESTS,
				},
			},
		],
	},
});
