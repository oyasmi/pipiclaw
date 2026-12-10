/**
 * Minimal ANSI color helpers for the TUI. pipiclaw has no chalk dependency, so
 * these are hand-rolled SGR wrappers. Honors NO_COLOR (https://no-color.org) and
 * a non-TTY stdout by degrading to identity functions.
 */
import { homedir } from "node:os";

const enabled = !process.env.NO_COLOR && process.stdout.isTTY === true;

function sgr(open: number, close: number): (text: string) => string {
	if (!enabled) return (text) => text;
	return (text) => `\x1b[${open}m${text}\x1b[${close}m`;
}

export const bold = sgr(1, 22);
export const dim = sgr(2, 22);
export const italic = sgr(3, 23);
export const underline = sgr(4, 24);
export const strikethrough = sgr(9, 29);

export const red = sgr(31, 39);
export const green = sgr(32, 39);
export const yellow = sgr(33, 39);
export const blue = sgr(34, 39);
export const magenta = sgr(35, 39);
export const cyan = sgr(36, 39);
export const gray = sgr(90, 39);

/** Replace a leading home directory prefix with `~` for compact status/banner display. */
export function shortenHomePath(path: string, home = homedir()): string {
	if (!home || !path) return path;
	const normalizedHome = home.endsWith("/") ? home.slice(0, -1) : home;
	if (path === normalizedHome) return "~";
	if (path.startsWith(`${normalizedHome}/`)) return `~${path.slice(normalizedHome.length)}`;
	return path;
}
