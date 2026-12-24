/**
 * Bootstrap template for `workspace/MEMORY.md` (shared cross-desk background).
 * Kept in the `memory` layer so bootstrap, prompt injection, reflection, and search indexing
 * all share one exact definition and skip an untouched placeholder template.
 */

export const DEFAULT_WORKSPACE_MEMORY = `# 跨工位共享背景（MEMORY.md）

这里记录需要跨所有工位共享的长期背景、团队术语与稳定约定（未修改本模板时不会注入上下文或参与检索）。

- 单个工位的长期记忆由助手自动维护在 \`workspace/desk-<名称>/memory/\`，无需手写在这里。
- 如需让所有工位共享背景事实，替换本说明后保存即可。
`;

function normalize(content: string): string {
	return content.replace(/\r/g, "").trim();
}

export function isDefaultWorkspaceMemory(content: string): boolean {
	return normalize(content) === normalize(DEFAULT_WORKSPACE_MEMORY);
}

export function stripDefaultWorkspaceMemory(content: string): string {
	return isDefaultWorkspaceMemory(content) ? "" : content;
}
