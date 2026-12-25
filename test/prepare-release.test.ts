import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = resolve("scripts/prepare-release.mjs");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function writePackageFiles(dir: string, version: string, lockVersion = version, rootPkgVersion = version): void {
	writeFileSync(
		join(dir, "package.json"),
		JSON.stringify({ name: "@oyasmi/pipiclaw", version, engines: { node: ">=22.19.0" } }, null, 2),
	);
	writeFileSync(
		join(dir, "package-lock.json"),
		JSON.stringify(
			{
				name: "@oyasmi/pipiclaw",
				version: lockVersion,
				lockfileVersion: 3,
				packages: { "": { name: "@oyasmi/pipiclaw", version: rootPkgVersion } },
			},
			null,
			2,
		),
	);
}

function parseGithubOutputs(outputFile: string): Record<string, string> {
	const result: Record<string, string> = {};
	for (const line of readFileSync(outputFile, "utf8").split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		const eq = trimmed.indexOf("=");
		result[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
	}
	return result;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("prepare-release.mjs", () => {
	it("verifies version consistency across package.json, package-lock.json, and tag, and detects prereleases", () => {
		const dir = makeTempDir("pipiclaw-rel-verify-");
		writePackageFiles(dir, "1.2.3-beta.1");
		const out = join(dir, "github-output.txt");
		writeFileSync(out, "");

		execFileSync(process.execPath, [SCRIPT, "verify", "--root", dir], {
			env: {
				...process.env,
				EVENT_NAME: "push",
				REF_NAME: "v1.2.3-beta.1",
				GITHUB_OUTPUT: out,
			},
		});

		expect(parseGithubOutputs(out)).toEqual({
			version: "1.2.3-beta.1",
			tag: "v1.2.3-beta.1",
			is_prerelease: "true",
			package_name: "@oyasmi/pipiclaw",
			tarball_name: "oyasmi-pipiclaw-1.2.3-beta.1.tgz",
			node_engine: ">=22.19.0",
		});
	});

	it("rejects mismatched tag or out-of-sync package-lock.json versions", () => {
		const mismatchDir = makeTempDir("pipiclaw-rel-tag-");
		writePackageFiles(mismatchDir, "1.2.3");
		expect(() =>
			execFileSync(process.execPath, [SCRIPT, "verify", "--root", mismatchDir], {
				env: { ...process.env, EVENT_NAME: "push", REF_NAME: "v1.2.4" },
				stdio: "pipe",
			}),
		).toThrow();

		const lockDriftDir = makeTempDir("pipiclaw-rel-lock-");
		writePackageFiles(lockDriftDir, "1.2.3", "1.2.3", "1.2.2");
		expect(() =>
			execFileSync(process.execPath, [SCRIPT, "verify", "--root", lockDriftDir], {
				env: { ...process.env, EVENT_NAME: "push", REF_NAME: "v1.2.3" },
				stdio: "pipe",
			}),
		).toThrow();
	});

	it("extracts matching bilingual changelog sections and rewrites relative links outside code", () => {
		const dir = makeTempDir("pipiclaw-rel-notes-");
		writePackageFiles(dir, "0.9.6");
		writeFileSync(
			join(dir, "CHANGELOG.zh-CN.md"),
			[
				"# 更新日志",
				"",
				"## [Unreleased]",
				"",
				"## [0.9.6] - 2026-12-04",
				"",
				"见[升级说明](docs/migrations/sdk-upgrades.md)与 `[保留](docs/inline.md)`，外链 [npm](https://npmjs.com)。",
				"",
				"```md",
				"[代码块不改](docs/code.md)",
				"```",
				"",
				"## [0.9.6-beta.5] - 2026-12-02",
				"",
				"旧条目不应出现。",
				"",
			].join("\n"),
		);
		writeFileSync(
			join(dir, "CHANGELOG.md"),
			[
				"# Changelog",
				"",
				"## [0.9.6] - 2026-12-04",
				"",
				"See [upgrade notes](./docs/migrations/sdk-upgrades.md).",
				"",
				"## [0.9.5] - 2026-11-08",
				"",
				"Older entry.",
				"",
			].join("\n"),
		);
		const sumsPath = join(dir, "SHA256SUMS.txt");
		writeFileSync(sumsPath, "deadbeef  oyasmi-pipiclaw-0.9.6.tgz\n");
		const notesPath = join(dir, "RELEASE_NOTES.md");
		const out = join(dir, "github-output.txt");
		writeFileSync(out, "");

		execFileSync(
			process.execPath,
			[
				SCRIPT,
				"notes",
				"--root",
				dir,
				"--version",
				"0.9.6",
				"--tag",
				"v0.9.6",
				"--tarball",
				"oyasmi-pipiclaw-0.9.6.tgz",
				"--checksums",
				sumsPath,
				"--repo",
				"oyasmi/pipiclaw",
				"--out",
				notesPath,
			],
			{ env: { ...process.env, GITHUB_OUTPUT: out } },
		);

		const rendered = readFileSync(notesPath, "utf8");
		expect(parseGithubOutputs(out).has_changelog).toBe("true");
		expect(rendered).toContain(
			"见[升级说明](https://github.com/oyasmi/pipiclaw/blob/v0.9.6/docs/migrations/sdk-upgrades.md)",
		);
		expect(rendered).toContain("`[保留](docs/inline.md)`");
		expect(rendered).toContain("[代码块不改](docs/code.md)");
		expect(rendered).toContain("[npm](https://npmjs.com)");
		expect(rendered).toContain(
			"See [upgrade notes](https://github.com/oyasmi/pipiclaw/blob/v0.9.6/docs/migrations/sdk-upgrades.md).",
		);
		expect(rendered).not.toContain("旧条目不应出现");
		expect(rendered).toContain("deadbeef  oyasmi-pipiclaw-0.9.6.tgz");
	});

	it("verifies tarball required files, bundled playbooks, and rejects leaked dev directories", () => {
		const dir = makeTempDir("pipiclaw-rel-tar-");
		const pkgRoot = join(dir, "stage", "package");
		mkdirSync(join(pkgRoot, "dist", "playbooks"), { recursive: true });
		mkdirSync(join(pkgRoot, "dist", "web"), { recursive: true });
		mkdirSync(join(pkgRoot, "dist", "web-ui"), { recursive: true });
		mkdirSync(join(pkgRoot, "examples", "sub-agents"), { recursive: true });
		mkdirSync(join(dir, "src", "playbooks"), { recursive: true });

		writeFileSync(join(dir, "src", "playbooks", "task-lead.md"), "# lead\n");
		writeFileSync(join(pkgRoot, "package.json"), "{}");
		writeFileSync(join(pkgRoot, "dist", "main.js"), "#!/usr/bin/env node\n");
		writeFileSync(join(pkgRoot, "dist", "index.js"), "export {};\n");
		writeFileSync(join(pkgRoot, "dist", "index.d.ts"), "export {};\n");
		writeFileSync(join(pkgRoot, "dist", "playbooks", "task-lead.md"), "# lead\n");
		writeFileSync(join(pkgRoot, "dist", "web", "config.js"), "export {};\n");
		writeFileSync(join(pkgRoot, "dist", "web-ui", "index.html"), "<!doctype html>\n");
		writeFileSync(join(pkgRoot, "examples", "sub-agents", "README.md"), "# ex\n");
		writeFileSync(join(pkgRoot, "README.md"), "# readme\n");
		writeFileSync(join(pkgRoot, "LICENSE"), "AGPL\n");

		const goodTarball = join(dir, "good.tgz");
		execFileSync("tar", ["-czf", goodTarball, "-C", join(dir, "stage"), "package"]);
		execFileSync(process.execPath, [SCRIPT, "verify-tarball", goodTarball, "--root", dir]);

		mkdirSync(join(pkgRoot, "test"), { recursive: true });
		writeFileSync(join(pkgRoot, "test", "leak.test.ts"), "");
		const badTarball = join(dir, "bad.tgz");
		execFileSync("tar", ["-czf", badTarball, "-C", join(dir, "stage"), "package"]);
		expect(() =>
			execFileSync(process.execPath, [SCRIPT, "verify-tarball", badTarball, "--root", dir], { stdio: "pipe" }),
		).toThrow();
	});
});
