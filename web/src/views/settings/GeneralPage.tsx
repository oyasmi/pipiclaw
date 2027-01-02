import { useState } from "react";
import {
  getBrowserNotificationPermission,
  isBrowserNotificationSupported,
  readBrowserNotificationsEnabled,
  requestBrowserNotificationPermission,
  writeBrowserNotificationsEnabled,
} from "@/lib/notifications";
import { Actions, changed, type Editor, Group, Row, Segmented, Toggle, write } from "./fields";
import type { SettingsSnapshot } from "./settings-types";

const LOG_LEVELS: Record<string, string> = { debug: "Debug", info: "Info", warn: "Warn", error: "Error" };

export function GeneralPage({ editor, data }: { editor: Editor; data: SettingsSnapshot }) {
  const { active } = data;
  const initial = {
    notices: data.delegation.notices,
    memory: data.memoryMaintenance.enabled,
    tasks: data.tools.tasks.enabled,
    autoTitle: data.channels.web?.autoTitle ?? true,
    level: data.logging.level,
    file: data.logging.file.enabled,
  };
  const [form, set] = useState(initial);
  const [browserNotify, setBrowserNotify] = useState(readBrowserNotificationsEnabled);
  const [notifyPermission, setNotifyPermission] = useState(getBrowserNotificationPermission);
  const changes = changed(initial, form);

  const handleToggleBrowserNotify = async (next: boolean) => {
    if (!next) {
      writeBrowserNotificationsEnabled(false);
      setBrowserNotify(false);
      return;
    }
    if (!isBrowserNotificationSupported()) {
      setNotifyPermission("unsupported");
      return;
    }
    let perm = getBrowserNotificationPermission();
    if (perm === "default") {
      perm = await requestBrowserNotificationPermission();
    }
    setNotifyPermission(perm);
    if (perm === "granted") {
      writeBrowserNotificationsEnabled(true);
      setBrowserNotify(true);
    } else {
      writeBrowserNotificationsEnabled(false);
      setBrowserNotify(false);
    }
  };
  function updateForm(next: typeof form) {
    editor.clearError();
    set(next);
  }
  async function save() {
    if (
      changes.tasks === false &&
      !(await editor.confirm({
        title: "关闭后台任务？",
        description: "当前步骤可以完成，后续步骤将停止推进。关闭期间到期的任务模板会跳过，一次性事件不会自动补跑。",
        confirmLabel: "确认关闭",
        destructive: true,
      }))
    )
      return;
    const logChanged = "level" in changes || "file" in changes;
    const restart = "file" in changes;
    const patch = {
      delegation: "notices" in changes ? { notices: form.notices } : undefined,
      memoryMaintenance: "memory" in changes ? { enabled: form.memory } : undefined,
      tools: "tasks" in changes ? { tasks: { enabled: form.tasks } } : undefined,
      channels: "autoTitle" in changes ? { web: { autoTitle: form.autoTitle } } : undefined,
      logging: logChanged
        ? { level: changes.level, file: "file" in changes ? { enabled: form.file } : undefined }
        : undefined,
    };
    editor.save(
      () => write("settings", data.revision, { changes: patch }, "PATCH"),
      [
        "已保存。",
        ("notices" in changes || "memory" in changes || "tasks" in changes) && "后台设置从下次通知或调度起生效。",
        "tasks" in changes && "已有会话需重载任务工具。",
        "autoTitle" in changes && "自动标题设置将在后续新对话的首轮完成时生效。",
        "level" in changes && !restart && "日志级别已立即生效。",
        restart && "文件日志开关需执行 pipiclaw restart 后生效。",
      ]
        .filter(Boolean)
        .join(""),
      { reload: "tasks" in changes, copyCommand: restart ? "pipiclaw restart" : undefined },
    );
  }
  const log = active.logging;
  const activeLevelLabel = LOG_LEVELS[log.level.toLowerCase()] ?? log.level;
  return (
    <>
      <Group>后台运行 · 全局</Group>
      <Row label="委派通知">
        <Segmented
          label="委派通知"
          value={form.notices}
          set={(notices) => updateForm({ ...form, notices })}
          options={[
            { value: "off", label: "关闭" },
            { value: "settled", label: "仅完成与异常" },
            { value: "live", label: "同时显示进展" },
          ]}
        />
      </Row>
      <Toggle
        label="空闲时自动整理记忆"
        hint="关闭后，压缩上下文、新建会话或正常退出时仍可能整理记忆。"
        value={form.memory}
        set={(memory) => updateForm({ ...form, memory })}
      />
      <Toggle
        label="启用后台任务"
        hint="控制后续任务步骤、任务模板事件和会话中的任务工具。"
        value={form.tasks}
        set={(tasks) => updateForm({ ...form, tasks })}
      />
      {data.channels.web && (
        <Toggle
          label="首轮对话自动生成标题"
          hint="开启后在首轮正常完成时调用无缓存轻量模型生成简短标题（默认开启，不会覆盖手动重命名的标题）。"
          value={form.autoTitle}
          set={(autoTitle) => updateForm({ ...form, autoTitle })}
        />
      )}
      <Group>此浏览器</Group>
      <Toggle
        label="系统桌面通知"
        hint={
          notifyPermission === "unsupported"
            ? "当前浏览器不支持桌面通知。"
            : notifyPermission === "denied"
              ? "通知权限已被拒绝，请在浏览器站点设置中重新允许后开启。"
              : "仅在标签页处于后台时提醒任务待回复、委派失败或耗时回复完成（默认关闭）。"
        }
        value={browserNotify && notifyPermission === "granted"}
        set={(next) => void handleToggleBrowserNotify(next)}
      />
      <Group>日志 · 全局（文件日志开关需重启生效）</Group>
      <Row
        label="日志级别"
        hint={
          log.levelOverride
            ? `受环境变量 PIPICLAW_LOG_LEVEL 覆盖（当前生效：${activeLevelLabel}）。修改会写入配置，移除环境变量后生效。`
            : `当前生效：${activeLevelLabel}`
        }
      >
        <Segmented
          label="日志级别"
          value={form.level}
          set={(level) => updateForm({ ...form, level })}
          options={[
            { value: "debug", label: "Debug" },
            { value: "info", label: "Info" },
            { value: "warn", label: "Warn" },
            { value: "error", label: "Error" },
          ]}
        />
      </Row>
      <div className="pb-4">
        <Toggle
          bordered={false}
          label="保存日志到文件"
          hint={
            log.fileOverride
              ? `受环境变量 PIPICLAW_LOG_FILE 覆盖（当前${log.fileEnabled ? "已启用" : "已关闭"}）。修改会写入配置，移除环境变量后生效。`
              : log.fileEnabled
                ? "当前已启用"
                : "当前已关闭"
          }
          value={form.file}
          set={(file) => updateForm({ ...form, file })}
        />
      </div>
      <Actions editor={editor} dirty={!!Object.keys(changes).length} save={() => void save()} />
    </>
  );
}
