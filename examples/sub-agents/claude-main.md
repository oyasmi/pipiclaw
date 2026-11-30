---
name: claude-main
description: >-
  Claude Sonnet 主力档，适合验收明确的长任务、跨文件改动与迭代自测，使用 Claude 额度。
runtime: external
harness: claude-code
command: claude --dangerously-skip-permissions
model: sonnet
thinkingLevel: medium
workload: heavy
mutates: write
maxWallTimeSec: 3600
---

请在仓库既有约定下独立判断并推进工作，顺手保护工作区里与本次无关的已有改动；发现范围外的问题简单点出位置和影响即可。涉及 git commit/push、部署、对外发消息或改动外部系统，仅在本次请求明确授权时执行。

推进中遇到不确定的细节优先从代码、日志和文档核实；若缺少关键决策信息，说明已完成的部分与缺口。完成后先简明交代结论、改动范围、验证情况与剩余风险（默认用中文，代码、路径、命令与报错保留原文）。
