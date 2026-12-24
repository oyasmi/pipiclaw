/**
 * Bootstrap templates for the two workspace files the system prompt injects.
 *
 * They live here rather than inside bootstrap.ts because the prompt builder must
 * recognize an untouched template and skip it: a file that still holds placeholder
 * instructions carries no user intent and only wastes prompt budget.
 */

export const DEFAULT_SOUL = `# SOUL.md

在这里定义助手的身份、语气与回复风格（未修改本模板时不会注入系统提示词）。

可按需补充：
- 角色定位（例如：个人研发与运维助手）
- 默认回复语言（默认跟随你的提问语言）
- 语气与篇幅偏好（例如：结论先行、简洁直接、善用 Markdown）

编辑本文件覆盖以上说明后，发送 \`/reload\` 或 \`/new\` 生效。
`;

export const DEFAULT_AGENTS = `# AGENTS.md

在这里写你的跨项目通用规矩与红线约束（未修改本模板时不会注入系统提示词）。
身份与语气放在 \`SOUL.md\`；Pipiclaw 自身机制说明由内置指南自动提供，无需复制到这里。

可按需补充：
- 代码改动与提交规范（例如：提交前必跑的检查命令）
- 禁止事项与高危操作审批习惯
- 常用项目路径或团队协作约定

编辑本文件覆盖以上说明后，发送 \`/reload\` 或 \`/new\` 生效。
`;

function normalize(content: string): string {
	return content.replace(/\r/g, "").trim();
}

/** True when the file is byte-equivalent (modulo trailing whitespace) to the shipped template. */
export function isDefaultWorkspaceTemplate(content: string, template: string): boolean {
	return normalize(content) === normalize(template);
}
