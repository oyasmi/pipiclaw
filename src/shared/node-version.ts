const MIN_NODE_MAJOR = 24;
const MIN_NODE_MINOR = 16;
const MIN_NODE_PATCH = 0;

export const MIN_NODE_VERSION_STRING = `${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.${MIN_NODE_PATCH}`;
export const MIN_NODE_ENGINE = `>=${MIN_NODE_VERSION_STRING}`;

export function isSupportedNodeVersion(version: string = process.versions.node): boolean {
	const cleaned = version.trim().replace(/^v/i, "");
	const [majorRaw = "", minorRaw = "0", patchRaw = "0"] = cleaned.split(".");
	const major = Number.parseInt(majorRaw, 10);
	const minor = Number.parseInt(minorRaw, 10);
	const patch = Number.parseInt(patchRaw, 10);
	if (Number.isNaN(major) || Number.isNaN(minor) || Number.isNaN(patch)) return false;
	if (major !== MIN_NODE_MAJOR) return major > MIN_NODE_MAJOR;
	if (minor !== MIN_NODE_MINOR) return minor > MIN_NODE_MINOR;
	return patch >= MIN_NODE_PATCH;
}
