import { join } from "node:path";
import { normalizeTaskId } from "./contract.js";

/**
 * Directory for each task's own agent session (one per task), left behind when the task is
 * archived. Kept under `tasks/.sessions/` rather than `<deskDir>` root so `session_search`'s
 * channel scan and `/new`'s session listing do not mistake a task transcript for a chat session.
 */
export const TASK_SESSIONS_DIRNAME = ".sessions";

export function taskSessionsDir(deskDir: string): string {
	return join(deskDir, "tasks", TASK_SESSIONS_DIRNAME);
}

export function taskSessionPath(deskDir: string, taskId: string): string {
	return join(taskSessionsDir(deskDir), `${normalizeTaskId(taskId)}.jsonl`);
}
