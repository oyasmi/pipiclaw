import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { repairId } from "../../src/tasks/repair.js";
export const repair = { source: "src/page.ts", tests: ["test/page.test.ts", "test/regression.test.ts"] };
export const original = "export const page = (n: number) => n+1;\n";
export function seed(cwd: string) {
	mkdirSync(join(cwd, "src"), { recursive: true });
	mkdirSync(join(cwd, "test"), { recursive: true });
	symlinkSync(resolve("node_modules"), join(cwd, "node_modules"), "dir");
	writeFileSync(join(cwd, repair.source), original);
	writeFileSync(
		join(cwd, repair.tests[0]!),
		`import {it,expect} from "vitest";
import {page} from "../src/page";
it("normal",()=>expect(page(3)).toBe(3));
it("negative",()=>expect(page(-1)).toBe(0));`,
	);
	writeFileSync(
		join(cwd, repair.tests[1]!),
		`import {it,expect} from "vitest";
import {page} from "../src/page";
it("clamps negative values",()=>expect(page(-8)).toBe(0));
it("preserves zero",()=>expect(page(0)).toBe(0));
it("preserves positive values",()=>expect(page(9)).toBe(9));`,
	);
	const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
	git("init", "-b", "main");
	git("add", "src", "test");
	git("-c", "user.name=e2e", "-c", "user.email=test@localhost", "commit", "-m", "fixture");
	const plan = { ...repair, baseHead: git("rev-parse", "HEAD") };
	return { plan, id: repairId(plan), git };
}
export const supported =
	process.platform === "linux" &&
	spawnSync("/usr/bin/bwrap", ["--unshare-all", "--ro-bind", "/", "/", "true"]).status === 0;
