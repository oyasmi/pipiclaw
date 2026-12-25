/**
 * Centralized Chinese UI labels and formatters aligned with
 * `docs/interaction-and-commands.md#界面用语与内部术语对照`.
 */

export function formatDurationZh(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return "< 1 秒";
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec} 秒`;
  const totalMin = Math.floor(totalSec / 60);
  const remSec = totalSec % 60;
  if (totalMin < 60) {
    return remSec > 0 ? `${totalMin} 分 ${remSec} 秒` : `${totalMin} 分`;
  }
  const hr = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  return remMin > 0 ? `${hr} 小时 ${remMin} 分` : `${hr} 小时`;
}

export function formatTrialDurationZh(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} 秒`;
  return formatDurationZh(ms);
}

export function runStatusLabelZh(status: string): string {
  switch (status) {
    case "running":
      return "运行中";
    case "completed":
      return "已完成";
    case "failed":
      return "失败";
    case "cancelled":
      return "已取消";
    case "timed_out":
      return "已超时";
    case "lost":
      return "已失联";
    default:
      return status;
  }
}

export function jobStatusLabelZh(status: string): string {
  switch (status) {
    case "running":
      return "运行中";
    case "completed":
      return "已完成";
    case "failed":
      return "失败";
    case "cancelled":
      return "已取消";
    case "timed_out":
      return "已超时";
    default:
      return status;
  }
}

export function memoryTypeLabelZh(type: string): string {
  switch (type) {
    case "user":
      return "用户偏好";
    case "feedback":
      return "行为反馈";
    case "project":
      return "项目事实";
    case "reference":
      return "参考指针";
    default:
      return type;
  }
}

export function memorySourceLabelZh(source: string): string {
  switch (source) {
    case "agent":
      return "助手记录";
    case "reflect":
      return "后台整理";
    case "user":
    case "manual":
      return "手动记录";
    case "migrated":
      return "历史导入";
    case "task":
      return "任务沉淀";
    case "digest":
      return "任务归档整理";
    default:
      return source;
  }
}

export function failureKindLabelZh(kind: string): string {
  switch (kind) {
    case "transient_upstream":
      return "上游服务临时异常";
    case "timeout":
      return "执行超时";
    case "cancelled":
      return "已取消";
    case "rate_limit":
      return "触发限流";
    case "auth":
      return "认证失败";
    case "invalid_request":
      return "请求参数错误";
    case "process_exit":
      return "进程异常退出";
    case "lost":
      return "进程失联";
    case "unknown":
      return "未知错误";
    default:
      return kind;
  }
}

export function eventTypeLabelZh(type: string, compact = false): string {
  switch (type) {
    case "periodic":
      return compact ? "周期" : "周期定时";
    case "one-shot":
      return compact ? "单次" : "单次定时";
    case "immediate":
      return "立即";
    case "trigger":
      return "Webhook";
    default:
      return type;
  }
}

export function eventPayloadKindLabelZh(kind: string): string {
  switch (kind) {
    case "task":
      return "任务模板";
    case "prompt":
      return "消息唤醒";
    case "command":
      return "命令";
    default:
      return kind;
  }
}

export function eventActionLabelZh(action: string): string {
  switch (action) {
    case "triggered":
    case "fired":
      return "已触发";
    case "skipped":
      return "已跳过";
    case "deduped":
      return "已去重";
    case "cooldown":
      return "冷却跳过";
    case "error":
    case "failed":
      return "执行失败";
    case "scheduled":
      return "已排程";
    case "loaded":
      return "已加载";
    case "deleted":
      return "已删除";
    case "completed":
      return "已完成";
    case "enqueued":
      return "已入队";
    case "dispatched":
      return "已派发";
    case "rejected":
      return "已拒绝";
    default:
      return action;
  }
}

export function formatEventReasonZh(reason: string): string {
  const trimmed = reason.trim();
  const spawned = /^spawned task\s+(.+)$/i.exec(trimmed);
  if (spawned) return `已创建任务 ${spawned[1]}`;
  const enq = /^enqueued\s+(.+)$/i.exec(trimmed);
  if (enq) return `已入队 ${enq[1]}`;
  return reason;
}

export function isEventLifecycleAction(action: string): boolean {
  return action === "loaded" || action === "scheduled";
}

export function taskTimelineKindLabelZh(kind: string): string {
  switch (kind) {
    case "step":
      return "步骤开始";
    case "step_end":
      return "步骤完成";
    case "report":
      return "进度汇报";
    case "ask":
      return "向你提问";
    case "ask_delivered":
      return "提问已送达";
    case "message":
      return "收到留言";
    case "pause":
      return "已暂停";
    case "resume":
      return "已恢复";
    case "cancel":
      return "已取消";
    case "complete":
      return "已完成";
    case "stall":
      return "委派静默告警";
    case "dispatch":
      return "发起委派";
    case "settle":
      return "委派结束";
    case "verdict":
      return "验证结论";
    default:
      return kind;
  }
}

export function trialOutcomeLabelZh(outcome: string): string {
  switch (outcome) {
    case "kept":
      return "保留";
    case "reverted":
      return "已回滚";
    case "eval_error":
      return "评测报错";
    default:
      return outcome;
  }
}

export function skillDiagnosticTypeLabelZh(type: string): string {
  switch (type) {
    case "collision":
      return "同名覆盖";
    case "invalid":
    case "error":
      return "加载异常";
    case "warning":
      return "提醒";
    default:
      return type;
  }
}

export function formatSkillDiagnosticMessageZh(type: string, message: string): string {
  if (type === "collision") {
    const match =
      /^Skill\s+"([^"]+)"\s+is\s+shadowed\s+by\s+(.+?)\.(?:\s*Edit the winning file or choose another name\.)?$/i.exec(
        message.trim(),
      );
    if (match) {
      return `技能「${match[1]}」已被 ${match[2]} 覆盖（工作区技能优先）。如需启用，请编辑生效文件或重命名。`;
    }
  }
  return message;
}

export function formatExecutionSummaryZh(raw: string): string {
  return raw
    .replace(/^(\d+)\s+turns?,\s*(\d+)\s+tool calls?\b/i, "$1 回合 · $2 次工具调用")
    .replace(/^(\d+)\s+turns?\b/i, "$1 回合");
}

export function stripWrappingBackticks(raw: string): string {
  let out = raw.trim();
  while (out.length >= 2 && out.startsWith("`") && out.endsWith("`")) {
    out = out.slice(1, -1).trim();
  }
  return out.replace(/`([^`]+)`/g, "$1");
}

export function collapseToolNames(tools: readonly string[]): Array<{ name: string; count: number }> {
  const counts = new Map<string, number>();
  for (const tool of tools) {
    counts.set(tool, (counts.get(tool) ?? 0) + 1);
  }
  return Array.from(counts.entries(), ([name, count]) => ({ name, count }));
}
