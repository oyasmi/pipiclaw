#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const FORBIDDEN_TARBALL_PREFIXES = [
	"package/src/",
	"package/test/",
	"package/evals/",
	"package/dev-docs/",
	"package/.github/",
	"package/web/",
];

function fail(message) {
	console.error(`::error::${message}`);
	process.exit(1);
}

function escapeRegExp(value) {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseFlags(argv) {
	const flags = {};
	const positional = [];
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg.startsWith("--")) {
			const key = arg.slice(2);
			const next = argv[i + 1];
			if (next === undefined || next.startsWith("--")) {
				flags[key] = "true";
			} else {
				flags[key] = next;
				i += 1;
			}
		} else {
			positional.push(arg);
		}
	}
	return { flags, positional };
}

function writeGithubOutputs(pairs) {
	const outputPath = process.env.GITHUB_OUTPUT;
	if (!outputPath) return;
	const lines = Object.entries(pairs).map(([key, value]) => {
		const text = String(value);
		if (/[\r\n]/.test(text)) {
			fail(`Refusing to write multiline GITHUB_OUTPUT for ${key}`);
		}
		return `${key}=${text}\n`;
	});
	appendFileSync(outputPath, lines.join(""), "utf8");
}

function readJson(path) {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		fail(`Failed to read JSON file ${path}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

function expectedTarballName(packageName, version) {
	const normalized = packageName.replace(/^@/, "").replace(/\//g, "-");
	return `${normalized}-${version}.tgz`;
}

function runVerify(flags) {
	const root = resolve(flags.root ?? process.cwd());
	const pkgPath = resolve(root, "package.json");
	const lockPath = resolve(root, "package-lock.json");

	const pkg = readJson(pkgPath);
	const packageName = typeof pkg.name === "string" ? pkg.name.trim() : "";
	const version = typeof pkg.version === "string" ? pkg.version.trim() : "";
	const nodeEngine = typeof pkg.engines?.node === "string" ? pkg.engines.node.trim() : ">=24.16.0";

	if (!packageName) fail("package.json is missing a valid 'name' field");
	if (!SEMVER_RE.test(version)) fail(`package.json version '${version}' is not valid semver`);

	if (!existsSync(lockPath)) {
		fail("package-lock.json not found");
	}
	const lock = readJson(lockPath);
	if (lock.version !== version) {
		fail(`package-lock.json top-level version (${lock.version}) does not match package.json (${version})`);
	}
	const rootLockVersion = lock.packages?.[""]?.version;
	if (rootLockVersion !== version) {
		fail(`package-lock.json packages[""].version (${rootLockVersion}) does not match package.json (${version})`);
	}

	const eventName = (process.env.EVENT_NAME ?? "").trim();
	const refName = (process.env.REF_NAME ?? "").trim();
	const inputTag = (flags.tag ?? process.env.INPUT_TAG ?? "").trim();
	const inputPrerelease = (flags.prerelease ?? process.env.INPUT_PRERELEASE ?? "").trim().toLowerCase();

	let tag;
	if (eventName === "push") {
		tag = refName;
	} else if (inputTag) {
		tag = inputTag;
	} else {
		tag = `v${version}`;
	}

	if (!tag || /\s/.test(tag)) {
		fail(`Resolved release tag '${tag}' is empty or contains whitespace`);
	}
	const expectedTag = `v${version}`;
	if (tag !== expectedTag) {
		fail(`Tag '${tag}' does not match package.json version '${version}' (expected '${expectedTag}')`);
	}

	const versionWithoutBuild = version.split("+")[0];
	const isPrerelease = versionWithoutBuild.includes("-") || inputPrerelease === "true";
	const tarballName = expectedTarballName(packageName, version);

	const outputs = {
		version,
		tag,
		is_prerelease: isPrerelease ? "true" : "false",
		package_name: packageName,
		tarball_name: tarballName,
		node_engine: nodeEngine,
	};
	writeGithubOutputs(outputs);
	console.log(
		`Verified release metadata: package=${packageName} version=${version} tag=${tag} prerelease=${outputs.is_prerelease} tarball=${tarballName}`,
	);
}

function runVerifyTarball(positional, flags) {
	const tarballArg = positional[0];
	if (!tarballArg) fail("Usage: prepare-release.mjs verify-tarball <tarball-path>");

	const root = resolve(flags.root ?? process.cwd());
	const tarballPath = resolve(tarballArg);
	if (!existsSync(tarballPath)) {
		fail(`Release tarball not found: ${tarballPath}`);
	}
	const stat = statSync(tarballPath);
	if (!stat.isFile() || stat.size <= 0) {
		fail(`Release tarball is empty or not a regular file: ${tarballPath}`);
	}

	const listing = execFileSync("tar", ["-tzf", tarballPath], { encoding: "utf8" });
	const entries = listing
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	const entrySet = new Set(entries);

	const requiredEntries = [
		"package/package.json",
		"package/dist/main.js",
		"package/dist/index.js",
		"package/dist/index.d.ts",
		"package/dist/web/config.js",
		"package/dist/web-ui/index.html",
		"package/README.md",
		"package/LICENSE",
	];
	for (const required of requiredEntries) {
		if (!entrySet.has(required)) {
			fail(`Tarball ${tarballPath} is missing required file: ${required}`);
		}
	}

	const playbooksDir = resolve(root, "src/playbooks");
	if (existsSync(playbooksDir)) {
		const sourcePlaybooks = readdirSync(playbooksDir).filter((file) => file.endsWith(".md"));
		for (const file of sourcePlaybooks) {
			const packedPath = `package/dist/playbooks/${file}`;
			if (!entrySet.has(packedPath)) {
				fail(`Tarball ${tarballPath} is missing bundled playbook: ${packedPath}`);
			}
		}
	}

	const hasSubagentExamples = entries.some(
		(entry) => entry.startsWith("package/examples/sub-agents/") && entry.endsWith(".md"),
	);
	if (!hasSubagentExamples) {
		fail(`Tarball ${tarballPath} is missing examples/sub-agents/*.md`);
	}

	const leaked = entries.filter((entry) =>
		FORBIDDEN_TARBALL_PREFIXES.some((prefix) => entry.startsWith(prefix)),
	);
	if (leaked.length > 0) {
		fail(`Tarball ${tarballPath} contains forbidden non-release files: ${leaked.slice(0, 5).join(", ")}`);
	}

	console.log(`Verified tarball ${tarballPath}: ${entries.length} files, ${stat.size} bytes`);
}

function extractChangelogSection(filePath, version) {
	if (!existsSync(filePath)) return "";
	const lines = readFileSync(filePath, "utf8").replace(/\r\n/g, "\n").split("\n");
	const headingRe = new RegExp(`^##\\s+(?:\\[${escapeRegExp(version)}\\]|${escapeRegExp(version)})(?:\\s|$)`);
	const startIndex = lines.findIndex((line) => headingRe.test(line));
	if (startIndex === -1) return "";
	const bodyLines = [];
	for (let i = startIndex + 1; i < lines.length; i += 1) {
		if (/^##\s+/.test(lines[i])) break;
		bodyLines.push(lines[i]);
	}
	return bodyLines.join("\n").trim();
}

function rewriteInlineRelativeLinks(line, baseUrl) {
	// Split around inline code spans so code examples stay untouched.
	const segments = line.split(/(`[^`]*`)/g);
	return segments
		.map((segment, index) => {
			if (index % 2 === 1) return segment;
			return segment.replace(/(!?\[[^\]]*\]\()([^)\s]+)(\))/g, (full, prefix, rawTarget, suffix) => {
				if (
					rawTarget.startsWith("http://") ||
					rawTarget.startsWith("https://") ||
					rawTarget.startsWith("mailto:") ||
					rawTarget.startsWith("#") ||
					rawTarget.startsWith("/")
				) {
					return full;
				}
				const cleaned = rawTarget.replace(/^\.\//, "");
				return `${prefix}${baseUrl}/${cleaned}${suffix}`;
			});
		})
		.join("");
}

function rewriteRelativeLinks(markdown, repo, tag) {
	if (!markdown || !repo || !tag) return markdown;
	const baseUrl = `https://github.com/${repo}/blob/${tag}`;
	const lines = markdown.split("\n");
	let inFence = false;
	return lines
		.map((line) => {
			if (/^\s*(```|~~~)/.test(line)) {
				inFence = !inFence;
				return line;
			}
			return inFence ? line : rewriteInlineRelativeLinks(line, baseUrl);
		})
		.join("\n");
}

function runNotes(flags) {
	const root = resolve(flags.root ?? process.cwd());
	const pkg = readJson(resolve(root, "package.json"));
	const packageName = typeof pkg.name === "string" ? pkg.name : "@oyasmi/pipiclaw";
	const nodeEngine = typeof pkg.engines?.node === "string" ? pkg.engines.node : ">=24.16.0";

	const version = (flags.version ?? pkg.version ?? "").trim();
	const tag = (flags.tag ?? `v${version}`).trim();
	const tarball = (flags.tarball ?? expectedTarballName(packageName, version)).trim();
	const checksumsPath = flags.checksums ? resolve(flags.checksums) : "";
	const outPath = resolve(flags.out ?? "RELEASE_NOTES.md");
	const repo = (flags.repo ?? process.env.GITHUB_REPOSITORY ?? "oyasmi/pipiclaw").trim();

	if (!version || !tag || !tarball) {
		fail("Usage: prepare-release.mjs notes --version <v> --tag <tag> --tarball <name> --checksums <file> --out <file>");
	}
	if (!checksumsPath || !existsSync(checksumsPath)) {
		fail(`Checksums file not found: ${checksumsPath}`);
	}
	const checksums = readFileSync(checksumsPath, "utf8").trim();
	if (!checksums) {
		fail(`Checksums file is empty: ${checksumsPath}`);
	}

	const zhNotes = rewriteRelativeLinks(
		extractChangelogSection(resolve(root, "CHANGELOG.zh-CN.md"), version),
		repo,
		tag,
	);
	const enNotes = rewriteRelativeLinks(
		extractChangelogSection(resolve(root, "CHANGELOG.md"), version),
		repo,
		tag,
	);
	const hasChangelog = Boolean(zhNotes || enNotes);

	const parts = [];
	if (zhNotes) {
		parts.push("## 更新内容", "", zhNotes, "");
		if (enNotes) {
			parts.push(
				"<details>",
				"<summary>English Changelog</summary>",
				"",
				enNotes,
				"",
				"</details>",
				"",
			);
		}
	} else if (enNotes) {
		parts.push("## What's Changed", "", enNotes, "");
	}

	const quickstartUrl = `https://github.com/${repo}/blob/${tag}/docs/quickstart.md`;
	const changelogZhUrl = `https://github.com/${repo}/blob/${tag}/CHANGELOG.zh-CN.md`;
	const changelogEnUrl = `https://github.com/${repo}/blob/${tag}/CHANGELOG.md`;

	parts.push(
		"## 安装与升级",
		"",
		`- 运行环境：Node.js \`${nodeEngine}\`，支持 Linux / macOS / WSL2。`,
		`- 通过 npm 安装或升级：\`npm install -g ${packageName}@${version}\``,
		`- 或下载本页附件中的发布包离线安装：\`npm install -g ./${tarball}\``,
		`- 文档与完整变更记录：[快速开始](${quickstartUrl}) · [中文更新日志](${changelogZhUrl}) · [English Changelog](${changelogEnUrl})`,
		"",
		"## 校验和（SHA-256）",
		"",
		"```text",
		checksums,
		"```",
		"",
	);

	writeFileSync(outPath, parts.join("\n"), "utf8");
	writeGithubOutputs({ has_changelog: hasChangelog ? "true" : "false" });
	console.log(`Generated ${outPath} (has_changelog=${hasChangelog})`);
}

const [command, ...rest] = process.argv.slice(2);
const { flags, positional } = parseFlags(rest);

switch (command) {
	case "verify":
		runVerify(flags);
		break;
	case "verify-tarball":
		runVerifyTarball(positional, flags);
		break;
	case "notes":
		runNotes(flags);
		break;
	default:
		fail("Usage: prepare-release.mjs <verify|verify-tarball|notes> [options]");
}
