/**
 * `pipiclaw webapi key add|list|remove`: manage Web API bearer key hashes stored in
 * `state/webapi/keys.json` without touching human-maintained `config.jsonc`.
 */
import {
	BootstrapExitError,
	type BootstrapIO,
	type BootstrapPaths,
	bootstrapAppHome,
	DEFAULT_BOOTSTRAP_PATHS,
	printBootstrapSummary,
} from "../app/home.js";
import { generateWebApiKey, hashWebApiKey } from "../channel/config.js";
import { DEFAULT_DESK, isDeskName } from "../desk/paths.js";
import { webapiKeysPath } from "../paths.js";
import { readJsoncFile } from "../shared/jsonc.js";
import { isPlainObject } from "../shared/type-guards.js";
import { WILDCARD_DESK } from "./auth.js";
import { KEY_NAME_PATTERN, RESERVED_KEY_NAME } from "./config.js";
import { loadWebApiKeysFile, saveWebApiKeysFile } from "./keys-store.js";

const USAGE = [
	"用法：",
	"  pipiclaw webapi key add <名称> [--desk <工位>… | --all-desks]  创建访问密钥（明文仅展示一次；省略时默认授权 default 工位）",
	"  pipiclaw webapi key list                                       查看已创建的密钥名称及授权工位",
	"  pipiclaw webapi key remove <名称>                              删除指定密钥",
];

function formatKeyDesks(desks: readonly string[]): string {
	return desks.includes(WILDCARD_DESK) ? "全部工位 (*)" : desks.join(", ");
}

function fail(io: BootstrapIO, message: string): never {
	io.error(message);
	throw new BootstrapExitError(1);
}

function readConfiguredTcp(configFilePath: string): string | undefined {
	const read = readJsoncFile(configFilePath);
	if (!read.exists || !read.ok || !isPlainObject(read.value)) return undefined;
	const channels = isPlainObject(read.value.channels) ? read.value.channels : undefined;
	const webapi = channels && isPlainObject(channels.webapi) ? channels.webapi : undefined;
	return typeof webapi?.tcp === "string" && webapi.tcp.trim() ? webapi.tcp.trim() : undefined;
}

function parseDesks(args: string[], io: BootstrapIO): string[] {
	const desks: string[] = [];
	let allDesks = false;
	for (let index = 0; index < args.length; index += 1) {
		if (args[index] === "--all-desks") {
			allDesks = true;
			continue;
		}
		if (args[index] !== "--desk") fail(io, `未知参数：${args[index]}\n${USAGE.join("\n")}`);
		const desk = args[++index];
		if (desk === WILDCARD_DESK) {
			allDesks = true;
			continue;
		}
		if (!desk || !isDeskName(desk))
			fail(
				io,
				`--desk 需要合法的工位名称（小写字母、数字、连字符 '-'，或 '*' 代表全部工位），收到：${desk ?? "空"}`,
			);
		if (!desks.includes(desk)) desks.push(desk);
	}
	if (allDesks) return [WILDCARD_DESK];
	return desks.length > 0 ? desks : [DEFAULT_DESK];
}

export async function runWebApiCommand(
	argv: string[],
	paths: BootstrapPaths = DEFAULT_BOOTSTRAP_PATHS,
	io: BootstrapIO = console,
): Promise<void> {
	const args = argv.slice(3);
	if (argv[2] === "webapi" && args.some((arg) => arg === "--help" || arg === "-h")) {
		io.log(USAGE.join("\n"));
		return;
	}
	const [group, action, name, ...rest] = args;
	if (argv[2] !== "webapi" || group !== "key") fail(io, USAGE.join("\n"));

	if (action !== "list" && action !== "add" && action !== "remove") {
		fail(io, USAGE.join("\n"));
	}

	if (action === "list" && (name !== undefined || rest.length > 0)) {
		const unexpected = [name, ...rest].filter((item): item is string => item !== undefined).join(" ");
		fail(io, `未知参数：${unexpected}\n${USAGE.join("\n")}`);
	}

	printBootstrapSummary(bootstrapAppHome(paths), io, paths);
	const keysPath = webapiKeysPath(paths.appHomeDir);
	const loaded = loadWebApiKeysFile(keysPath);
	if (loaded.issues.length > 0) {
		fail(io, `无法读取密钥文件 ${keysPath}：\n${loaded.issues.map((item) => `  - ${item}`).join("\n")}`);
	}

	if (action === "list") {
		if (loaded.keys.length === 0) io.log("当前未配置任何密钥。可执行 `pipiclaw webapi key add default` 创建。");
		for (const key of loaded.keys) io.log(`${key.name}\t工位: ${formatKeyDesks(key.desks)}`);
		return;
	}

	if (action === "add") {
		if (name === RESERVED_KEY_NAME) {
			fail(io, `名称 '${RESERVED_KEY_NAME}' 为本机 socket 保留标识，请换一个名称。`);
		}
		if (!name || !KEY_NAME_PATTERN.test(name)) {
			fail(io, `密钥名称需为 1–32 位的小写字母、数字或 '-'，且以字母或数字开头。\n${USAGE.join("\n")}`);
		}
		const desks = parseDesks(rest, io);
		const keys = [...loaded.keys];
		if (keys.some((key) => key.name === name)) {
			fail(io, `名为 "${name}" 的密钥已存在；如需重置请先执行 \`pipiclaw webapi key remove ${name}\`。`);
		}
		const key = generateWebApiKey();
		keys.push({ name, sha256: hashWebApiKey(key), desks });
		await saveWebApiKeysFile(keysPath, keys);
		io.log(`✅ 已创建密钥 "${name}"（授权工位：${formatKeyDesks(desks)}）。明文仅显示这一次，请立即保存：`);
		io.log("");
		io.log(`  ${key}`);
		io.log("");
		io.log(`已写入 ${keysPath}，正在运行的服务会自动加载生效。`);
		if (!readConfiguredTcp(paths.configPath)) {
			io.log(
				'提示：当前未开启 TCP 监听；如需通过 HTTP 访问，请在 config.jsonc 中设置 `channels.webapi.tcp`（如 `"127.0.0.1:8787"`）并重启服务。',
			);
		}
		return;
	}

	if (!name || rest.length > 0) fail(io, USAGE.join("\n"));
	const keys = [...loaded.keys];
	const index = keys.findIndex((key) => key.name === name);
	if (index < 0) fail(io, `未找到名为 "${name}" 的密钥。`);
	keys.splice(index, 1);
	await saveWebApiKeysFile(keysPath, keys);
	io.log(`已移除密钥 "${name}"，正在运行的服务会自动生效。`);
}
