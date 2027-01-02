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
  return runStatusLabelZh(status);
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
    case "auth_required":
    case "auth":
      return "凭据认证失败";
    case "quota_exceeded":
      return "额度不足";
    case "transient_upstream":
      return "上游服务临时异常";
    case "invalid_model":
      return "模型配置无效";
    case "resume_rejected":
      return "会话续接被拒";
    case "schema_drift":
      return "外部 CLI 输出格式异常";
    case "timeout":
      return "执行超时";
    case "runtime_error":
      return "运行时错误";
    case "cancelled":
      return "已取消";
    case "rate_limit":
      return "触发限流";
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
    case "invalid":
      return "配置异常";
    default:
      return type;
  }
}

export function eventPayloadKindLabelZh(kind: string): string {
  switch (kind) {
    case "task":
      return "任务模板";
    case "text":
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
    case "queued":
      return "已排队";
    case "queue_full":
      return "队列已满";
    case "dispatch_failed":
      return "派发失败";
    case "invalid":
      return "配置异常";
    case "pre_action_started":
      return "前置检查开始";
    case "pre_action_passed":
      return "前置检查通过";
    case "pre_action_blocked":
      return "前置检查拦截";
    case "pre_action_failed":
      return "前置检查失败";
    case "cancelled":
      return "已取消";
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
    case "report_delivered":
      return "汇报已送达";
    case "ask":
      return "向你提问";
    case "ask_delivered":
      return "提问已送达";
    case "wait":
      return "进入等待";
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
    case "close":
      return "任务结束";
    case "close_rejected":
      return "结案被拒";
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

export function taskStepReasonLabelZh(reason: string): string {
  switch (reason) {
    case "start":
      return "开始执行本步";
    case "input":
      return "收到新进展，继续执行";
    case "continue":
      return "继续推进下一步";
    case "resume":
      return "恢复任务后继续执行";
    case "retry":
      return "重试执行本步";
    default:
      return reason;
  }
}

export function formatTaskMessageOutcomeZh(outcome: string): {
  level: "success" | "warning";
  message: string;
} {
  switch (outcome) {
    case "woke":
      return { level: "success", message: "已回复并唤醒任务" };
    case "injected":
      return { level: "success", message: "已注入正在执行的步骤" };
    case "queued_for_next_step":
      return { level: "success", message: "已留言，将在下一步生效" };
    case "held_paused":
      return {
        level: "warning",
        message: "留言已记录，但任务处于暂停状态，恢复后才会继续推进",
      };
    case "held_frozen":
      return {
        level: "warning",
        message: "留言已记录，但原汇报频道已失效，请先接管任务后再继续推进",
      };
    default:
      return { level: "success", message: "已留言，将在下一步生效" };
  }
}

const WEEKDAY_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

function formatWeekdayZh(token: string): string | undefined {
  if (/^[0-7]$/.test(token)) return WEEKDAY_ZH[Number(token) % 7];
  return undefined;
}

/** Humanize common 5-field cron schedules into concise Chinese; falls back to the raw expression. */
export function formatCronScheduleZh(expr: string): string {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return expr;
  const [min, hour, dom, mon, dow] = parts as [string, string, string, string, string];

  const everyMin = /^\*\/(\d+)$/.exec(min);
  if (everyMin && hour === "*" && dom === "*" && mon === "*" && dow === "*") {
    return `每 ${everyMin[1]} 分钟`;
  }
  const everyHour = /^\*\/(\d+)$/.exec(hour);
  if (min === "0" && everyHour && dom === "*" && mon === "*" && dow === "*") {
    return `每 ${everyHour[1]} 小时`;
  }

  if (!/^\d{1,2}$/.test(min) || !/^\d{1,2}$/.test(hour)) return expr;
  const m = Number(min);
  const h = Number(hour);
  if (m > 59 || h > 23) return expr;
  const time = `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;

  if (dom !== "*" || mon !== "*") return expr;
  if (dow === "*") return `每天 ${time}`;
  if (dow === "1-5") return `工作日 ${time}`;
  if (dow === "0,6" || dow === "6,0") return `周末 ${time}`;

  const rangeMatch = /^([0-7])-([0-7])$/.exec(dow);
  if (rangeMatch) {
    const start = formatWeekdayZh(rangeMatch[1]!);
    const end = formatWeekdayZh(rangeMatch[2]!);
    if (start && end) return `${start}至${end} ${time}`;
  }

  const singleDow = formatWeekdayZh(dow);
  if (singleDow) return `每${singleDow} ${time}`;

  return expr;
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

export function formatRunNoteZh(raw: string): string {
  const trimmed = raw.trim();
  if (/^This operation was aborted\.?$/i.test(trimmed)) return "操作已中止";
  if (/^The operation was aborted\.?$/i.test(trimmed)) return "操作已中止";
  if (/^Request timed out\.?$/i.test(trimmed)) return "请求超时";
  return formatExecutionSummaryZh(raw);
}

const API_ERROR_MESSAGES_ZH: Record<string, string> = {
  desk_busy: "当前工位有活跃回合正在执行，请稍后再试。",
  desk_has_open_tasks: "该工位仍有未结束的长程任务，请先处理或取消后再归档。",
  desk_has_bound_channels: "该工位仍绑定了频道，请先解绑或迁移后再归档。",
  desk_in_use: "当前对话正绑定该工位，请先切换工位后再归档。",
  default_desk_protected: "默认工位不可归档。",
  desk_not_allowed: "当前密钥无权访问该工位。",
  settings_forbidden: "当前密钥仅授权部分工位，无权修改全局设置。",
  conversation_busy: "当前对话正在运行中，请等待本轮结束或先停止。",
  nothing_to_compact: "当前会话内容较少，暂无需要压缩的上下文。",
  path_blocked: "该路径受安全策略保护，无法直接预览。",
  file_too_large: "文件超过 10 MB 预览上限，请在宿主机直接查看。",
  input_too_large: "消息或附件体积超过限制（单文件 ≤ 10 MB，单次总计 ≤ 20 MB），请精简后重试。",
  request_too_large: "请求体积超过服务端上限，请减少附件数量或体积后重试。",
  response_not_found: "当前对话回合已结束或不存在，请刷新后重试。",
  task_closing: "该任务正在结案中，暂时无法接收留言。",
  task_stopping: "该任务正在停止上一步，请稍后再重试恢复。",
  steer_not_supported: "该委派类型不支持运行中插话引导。",
  invalid_desk_name: "工位名称不合法，请使用 1–32 位小写字母、数字或连字符 -。",
  invalid_cwd: "工作目录必须是宿主机上已存在的绝对路径。",
  desk_exists: "同名工位已存在，请更换名称或直接切换。",
  desk_unavailable: "目标工位当前不可用，请检查工位目录状态。",
  desk_forbidden: "当前密钥无权访问该工位。",
  conversation_desk_mismatch: "该对话当前绑定的工位与请求不一致，请刷新后重试。",
  conversation_unbound: "该对话尚未绑定工位，请先选择工位。",
  invalid_task_id: "任务 ID 格式不正确。",
  invalid_rev: "Git 提交版本（rev）格式不正确。",
  invalid_path: "路径格式不正确或越界。",
  settings_changed: "设置文件已被其他会话修改，请重新加载后再保存。",
  csrf_origin_mismatch: "请求来源校验未通过，请刷新页面后重试。",
};

export function formatApiErrorZh(err: unknown, fallback: string): string {
  if (err && typeof err === "object") {
    const code = "code" in err && typeof err.code === "string" ? err.code : undefined;
    if (code && API_ERROR_MESSAGES_ZH[code]) return API_ERROR_MESSAGES_ZH[code]!;
  }
  if (err instanceof Error && err.message) {
    if (/[\u4e00-\u9fff]/.test(err.message)) return err.message;
  }
  return fallback;
}

export function stripWrappingBackticks(raw: string): string {
  let out = raw.trim();
  while (out.length >= 2 && out.startsWith("`") && out.endsWith("`")) {
    out = out.slice(1, -1).trim();
  }
  return out.replace(/`([^`]+)`/g, "$1");
}

export function formatDiffTruncatedReasonZh(reason?: string): string {
  if (!reason) return "超过 5,000 行或 1 MiB 预览上限，请在宿主机终端查看完整差异。";
  if (/[\u4e00-\u9fff]/.test(reason)) return reason;
  const linesMatch = /(\d[\d,]*)\s*(?:changed\s+)?lines?/i.exec(reason);
  if (linesMatch) {
    return `差异共 ${linesMatch[1]} 行，超过浏览器单文件预览上限，请在宿主机终端查看完整差异。`;
  }
  const bytesMatch = /(\d[\d.,]*\s*(?:bytes|B|KB|KiB|MB|MiB))/i.exec(reason);
  if (bytesMatch) {
    return `差异体积达 ${bytesMatch[1]}，超过浏览器预览上限，请在宿主机终端查看完整差异。`;
  }
  return "差异体积超过浏览器预览上限，请在宿主机终端查看完整差异。";
}

export function collapseToolNames(tools: readonly string[]): Array<{ name: string; count: number }> {
  const counts = new Map<string, number>();
  for (const tool of tools) {
    counts.set(tool, (counts.get(tool) ?? 0) + 1);
  }
  return Array.from(counts.entries(), ([name, count]) => ({ name, count }));
}
