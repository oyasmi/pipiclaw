import { AlertCircle, Check, CheckCircle2, ChevronDown, ExternalLink, Plus, Waypoints } from "lucide-react";
import { useRef, useState } from "react";
import { ModelOptions } from "@/components/chat/ModelSelector";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { requestJson } from "@/lib/api-client";
import type { ModelsCatalog } from "@/lib/types";
import { cn } from "@/lib/utils";
import type { SearchChoice, SettingsSnapshot } from "../../../../src/webapi/console/settings-types";
import {
  Actions,
  changed,
  Choice,
  Disclosure,
  type Editor,
  Group,
  Lines,
  ListLink,
  Row,
  Secret,
  Segmented,
  Text,
  Toggle,
  write,
} from "./fields";

type Props = { editor: Editor; data: SettingsSnapshot };
const docs = "https://github.com/oyasmi/pipiclaw/blob/master/docs/";
const LOG_LEVELS: Record<string, string> = { debug: "Debug", info: "Info", warn: "Warn", error: "Error" };
const SOURCE_LABELS: Record<string, string> = {
  auto: "自动选择",
  duckduckgo: "DuckDuckGo",
  tavily: "Tavily",
  parallel: "Parallel",
  jina: "Jina",
  searxng: "SearXNG",
};
function formatSourceLabel(value: string | null | undefined) {
  if (!value) return "关闭";
  return SOURCE_LABELS[value.toLowerCase()] ?? value;
}

function Picker({
  label,
  value,
  models,
  empty,
  set,
}: {
  label: string;
  value: string | null;
  models: ModelsCatalog | null;
  empty: string;
  set: (v: string | null) => void;
}) {
  const [open, show] = useState(false);
  function select(v: string | null) {
    set(v);
    show(false);
  }
  return (
    <Popover open={open} onOpenChange={show} modal>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          aria-label={label}
          title={value ?? empty}
          className="h-9 w-full justify-between gap-2 font-normal sm:w-auto sm:max-w-[54%]"
        >
          <span className="truncate">{value ?? empty}</span>
          <ChevronDown className="size-4 shrink-0 text-muted-foreground" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[410px] max-w-[90vw] space-y-2">
        <button
          type="button"
          onClick={() => select(null)}
          className={cn(
            "flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-2 text-left text-ui transition-colors",
            value === null ? "bg-primary/10 font-medium text-primary-text dark:bg-primary/18" : "text-foreground hover:bg-accent/60",
          )}
        >
          <span>{empty}</span>
          {value === null && <Check className="h-3.5 w-3.5 shrink-0 text-primary-text" />}
        </button>
        <div className="my-1 border-t border-border" />
        <ModelOptions modelsCatalog={models} current={value} onSelect={select} />
      </PopoverContent>
    </Popover>
  );
}
export function ModelPage({ editor, data, models }: Props & { models: ModelsCatalog | null }) {
  const [model, set] = useState(data.model);
  const patch = changed(data.model, model);
  const selected =
    models?.models.find((m) => m.ref === model.default) ?? models?.models.find((m) => m.ref === models.automaticModel);
  const levels =
    models?.availableThinkingLevels && models.availableThinkingLevels.length > 0
      ? models.availableThinkingLevels
      : ["off", "minimal", "low", "medium", "high", "xhigh"];
  const thinkingOptions = levels.includes(model.thinking) ? levels : [...levels, model.thinking];
  function updateModel(next: typeof model) {
    editor.clearError();
    set(next);
  }
  function picker(key: "default" | "fallback" | "subagent", label: string, hint: string, empty: string) {
    const ref = model[key];
    const unavailable = ref && models && !models.models.some((m) => m.ref === ref);
    return (
      <Row
        label={label}
        hint={
          <>
            {hint}
            {unavailable && <span className="mt-0.5 block text-warning">已选模型不可用，请检查供应商。</span>}
            {key === "default" && (!ref || unavailable) && models?.automaticModel && (
              <span className="mt-0.5 block break-all">自动选择将使用 {models.automaticModel}</span>
            )}
          </>
        }
      >
        <Picker
          label={label}
          models={models}
          value={ref}
          empty={empty}
          set={(v) => updateModel({ ...model, [key]: v })}
        />
      </Row>
    );
  }
  const empty = models?.models.length === 0;
  return (
    <>
      {empty && (
        <div className="mb-3 rounded-lg border bg-muted/60 p-4">
          <p className="mb-3 text-ui">暂无可用模型。接入供应商后即可开始对话。</p>
          <Button type="button" onClick={() => editor.go({ section: "providers", adding: "choose" })}>
            <Plus className="size-4" />
            添加模型供应商
          </Button>
        </div>
      )}
      {picker("default", "默认模型", "用于新会话，当前会话保持原选择。", "自动选择")}
      <Row
        label="默认思考档位"
        hint={
          selected && !selected.reasoning
            ? "此模型不支持推理，保留偏好供其他模型使用。"
            : "实际档位会按模型能力自动调整。"
        }
      >
        <div role="radiogroup" aria-label="默认思考档位" className="flex flex-wrap gap-1.5 sm:justify-end">
          {thinkingOptions.map((level) => {
            const active = level === model.thinking;
            return (
              <button
                key={level}
                type="button"
                role="radio"
                aria-checked={active}
                onClick={() => updateModel({ ...model, thinking: level })}
                className={cn(
                  "h-8 rounded-md border px-2.5 font-mono text-xs font-medium transition-colors",
                  active
                    ? "border-primary bg-primary text-primary-foreground shadow-xs"
                    : "border-border bg-secondary/70 text-foreground hover:bg-accent",
                )}
              >
                {level}
              </button>
            );
          })}
        </div>
      </Row>
      {picker("fallback", "备用模型", "主模型重试耗尽后尝试切换。", "不使用")}
      {picker("subagent", "子智能体模型", "用于未单独指定模型的内置角色。", "跟随主模型")}
      <div className="mt-4 pb-4">
        <div className="rounded-lg border border-border/80 bg-secondary/30 px-1.5">
          <ListLink
            icon={
              <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-primary/12 text-primary-text">
                <Waypoints className="size-4" />
              </span>
            }
            title="管理模型供应商"
            detail="接入官方服务或自定义网关"
            action={() => editor.go({ section: "providers" })}
          />
        </div>
      </div>
      <Actions
        editor={editor}
        dirty={!!Object.keys(patch).length}
        save={() =>
          editor.save(
            () => write("settings", data.revision, { changes: { model: patch } }, "PATCH"),
            "已保存。默认模型与思考档位用于新会话。",
          )
        }
      />
    </>
  );
}
export function GeneralPage({ editor, data }: Props) {
  const { active } = data;
  const initial = {
    notices: data.delegation.notices,
    memory: data.memoryMaintenance.enabled,
    tasks: data.tools.tasks.enabled,
    level: data.logging.level,
    file: data.logging.file.enabled,
  };
  const [form, set] = useState(initial);
  const changes = changed(initial, form);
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
    const restart = "level" in changes || "file" in changes;
    const patch = {
      delegation: "notices" in changes ? { notices: form.notices } : undefined,
      memoryMaintenance: "memory" in changes ? { enabled: form.memory } : undefined,
      tools: "tasks" in changes ? { tasks: { enabled: form.tasks } } : undefined,
      logging: restart
        ? { level: changes.level, file: "file" in changes ? { enabled: form.file } : undefined }
        : undefined,
    };
    editor.save(
      () => write("settings", data.revision, { changes: patch }, "PATCH"),
      [
        "已保存。",
        ("notices" in changes || "memory" in changes || "tasks" in changes) && "后台设置从下次通知或调度起生效。",
        "tasks" in changes && "已有会话需重载任务工具。",
        restart && "日志设置需执行 pipiclaw restart 后生效。",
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
      <Group>日志 · 全局（重启后生效）</Group>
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

export function DingPage({ editor, data }: Props) {
  const initial = data.channels.dingtalk;
  const [form, set] = useState(initial);
  const [secret, setSecret] = useState<string | null>();
  const [check, show] = useState<{ kind: "success" | "error"; text: string } | null>(null);
  const [testing, test] = useState(false);
  const patch = changed(initial, form);
  const credsChanged = () => show(null);
  function updateForm(next: typeof form) {
    editor.clearError();
    set(next);
  }
  async function verify() {
    test(true);
    show(null);
    try {
      const result = await requestJson<{ verified: boolean }>("/v1/console/dingtalk/verify", {
        method: "POST",
        body: JSON.stringify({
          revision: data.revision,
          clientId: form.clientId,
          clientSecret: secret ?? (secret === null ? "" : undefined),
        }),
      });
      show(
        result.verified
          ? { kind: "success", text: "应用凭据有效。重启后请在钉钉发送 /status 验证机器人。" }
          : { kind: "error", text: "验证失败，请检查应用凭据或网络。" },
      );
    } catch (e) {
      show({ kind: "error", text: (e as Error).message });
    } finally {
      test(false);
    }
  }
  async function save() {
    const broad = (["allowFrom", "allowFromGroup"] as const).filter(
      (key) => form[key].includes("*") && (!initial[key].includes("*") || (!initial.enabled && form.enabled)),
    );
    if (
      broad.length &&
      !(await editor.confirm({
        title: "确认放行全部范围？",
        description:
          "将允许" +
          broad.map((k) => (k === "allowFrom" ? "应用可见范围内的所有成员" : "所有群聊")).join("和") +
          "使用具备命令与文件能力的助手。",
        confirmLabel: "确认放行",
        destructive: true,
      }))
    )
      return;
    editor.save(
      () =>
        write(
          "settings",
          data.revision,
          { changes: { channels: { dingtalk: { ...patch, clientSecret: secret === null ? "" : secret } } } },
          "PATCH",
        ),
      "已保存。请执行 pipiclaw restart，重启前仍沿用原渠道与名单。",
      { copyCommand: "pipiclaw restart" },
    );
  }
  const errField = editor.errorField;
  return (
    <>
      <Toggle
        label="启用钉钉"
        hint={data.active.dingtalkEnabled ? "当前已启用，修改后需重启。" : "当前未启用，保存后需重启。"}
        value={form.enabled}
        set={(enabled) => updateForm({ ...form, enabled })}
      />
      <div className="flex flex-wrap gap-2 pt-3">
        <Button
          type="button"
          size="sm"
          variant="outline"
          asChild
          className="text-primary-text hover:border-primary/40 hover:bg-primary/8 hover:text-primary-text"
        >
          <a href="https://open-dev.dingtalk.com/" target="_blank" rel="noreferrer">
            创建钉钉应用
            <ExternalLink className="size-3" />
          </a>
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          asChild
          className="text-primary-text hover:border-primary/40 hover:bg-primary/8 hover:text-primary-text"
        >
          <a href={docs + "quickstart.md"} target="_blank" rel="noreferrer">
            接入指南
            <ExternalLink className="size-3" />
          </a>
        </Button>
      </div>
      <Group>应用凭据</Group>
      <fieldset disabled={testing}>
        <Text
          label="Client ID"
          value={form.clientId}
          error={errField === "clientId"}
          set={(clientId) => {
            updateForm({ ...form, clientId });
            credsChanged();
          }}
        />
        <Secret
          label="Client Secret"
          exists={initial.hasSecret}
          value={secret}
          error={errField === "clientSecret"}
          onConfirmClear={() =>
            editor.confirm({
              title: "清除 Client Secret？",
              description: "保存后将清除已存凭据，恢复时需要重新输入。",
              confirmLabel: "确认清除",
              destructive: true,
            })
          }
          set={(v) => {
            editor.clearError();
            setSecret(v);
            credsChanged();
          }}
        />
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!form.clientId || secret === null || (!secret && !initial.hasSecret)}
          onClick={verify}
        >
          {testing ? "正在验证…" : "验证应用凭据"}
        </Button>
        {check && (
          <div
            role="status"
            className={cn(
              "mt-3 flex items-center gap-2 rounded-lg border px-3 py-2 text-ui",
              check.kind === "success"
                ? "border-success/30 bg-success/10 text-success"
                : "border-destructive/30 bg-destructive/8 text-destructive",
            )}
          >
            {check.kind === "success" ? (
              <CheckCircle2 className="size-4 shrink-0" />
            ) : (
              <AlertCircle className="size-4 shrink-0" />
            )}
            <span>{check.text}</span>
          </div>
        )}
      </fieldset>
      <Group>允许使用的人员和群聊</Group>
      <p className="text-ui text-muted-foreground">
        启用时至少放行一名成员或一个群。成员 ID 可从通讯录查看，群 ID
        可从未授权消息日志获取。获准成员可单聊或在任意群使用，获准群内的所有成员均可使用。
      </p>
      <Lines
        title="人员（staffId）"
        allowAll
        error={errField === "allowFrom"}
        values={form.allowFrom}
        set={(allowFrom) => updateForm({ ...form, allowFrom })}
      />
      <Lines
        title="群聊（conversationId）"
        allowAll
        error={errField === "allowFromGroup"}
        values={form.allowFromGroup}
        set={(allowFromGroup) => updateForm({ ...form, allowFromGroup })}
      />
      <Row label="忙碌时收到新消息">
        <Segmented
          label="忙碌时收到新消息"
          value={form.busyMessageDefault}
          set={(busyMessageDefault) => updateForm({ ...form, busyMessageDefault })}
          options={[
            { value: "steer", label: "中途插话" },
            { value: "followup", label: "排队下一轮" },
          ]}
        />
      </Row>
      <Disclosure title="AI 过程卡片" badge={form.cardTemplateId ? "已配置" : undefined}>
        <Text
          label="卡片模板 ID"
          value={form.cardTemplateId}
          set={(cardTemplateId) => updateForm({ ...form, cardTemplateId })}
          placeholder="留空关闭过程卡片"
        />
        <Text
          label="卡片内容变量名"
          value={form.cardTemplateKey}
          set={(cardTemplateKey) => updateForm({ ...form, cardTemplateKey })}
        />
      </Disclosure>
      <div className="pb-4">
        <Disclosure title="高级设置" bordered={false} badge={form.robotCode ? "已配置" : undefined}>
          <Text
            label="机器人编码"
            value={form.robotCode}
            set={(robotCode) => updateForm({ ...form, robotCode })}
            placeholder="默认复用 Client ID"
          />
        </Disclosure>
      </div>
      <Actions editor={editor} dirty={!!Object.keys(patch).length || secret !== undefined} save={() => void save()} />
    </>
  );
}

type Source = SearchChoice & { apiKey?: string | null };
function SourceFields({
  label,
  value,
  set,
  initial,
  actual,
  editor,
  isBackup,
}: {
  label: string;
  value: Source;
  set: (v: Source) => void;
  initial: Source;
  actual: string;
  editor: Editor;
  isBackup: boolean;
}) {
  const provider = value.provider ?? "auto";
  const initialProvider = initial.provider ?? "auto";
  const baseUrlField = isBackup ? "tools.web.search.fallback.baseUrl" : "tools.web.search.baseUrl";
  return (
    <>
      <Row label={label} hint={"当前生效：" + formatSourceLabel(actual)}>
        <Choice
          label={label}
          value={provider}
          options={isBackup ? { ...SOURCE_LABELS, none: "关闭" } : SOURCE_LABELS}
          set={(v) => {
            editor.clearError();
            set(initialProvider === v ? initial : { provider: v, hasKey: false, mode: "fast", baseUrl: "" });
          }}
        />
      </Row>
      {initialProvider !== provider && (initial.hasKey || initial.baseUrl) && (
        <p className="py-2 text-ui text-warning">保存后将清除原搜索服务的专用设置及密钥。</p>
      )}
      {["parallel", "tavily", "jina"].includes(provider) && (
        <Secret
          exists={value.hasKey}
          value={value.apiKey}
          hint={
            !value.hasKey && actual === provider
              ? "当前使用环境变量凭据，填写可覆盖写入配置。"
              : undefined
          }
          onConfirmClear={() =>
            editor.confirm({
              title: "清除搜索服务密钥？",
              description: "保存后将清除已存密钥，恢复时需要重新输入。",
              confirmLabel: "确认清除",
              destructive: true,
            })
          }
          set={(apiKey) => {
            editor.clearError();
            set({ ...value, apiKey });
          }}
        />
      )}
      {provider === "searxng" && (
        <Text
          label="实例地址"
          value={value.baseUrl}
          error={editor.errorField === baseUrlField}
          set={(baseUrl) => {
            editor.clearError();
            set({ ...value, baseUrl });
          }}
        />
      )}
      {provider === "parallel" && (
        <Row label="搜索模式">
          <Segmented
            label="搜索模式"
            options={[
              { value: "fast", label: "快速" },
              { value: "advanced", label: "深入" },
            ]}
            value={value.mode}
            set={(mode) => {
              editor.clearError();
              set({ ...value, mode });
            }}
          />
        </Row>
      )}
    </>
  );
}
export function WebPage({ editor, data }: Props) {
  const web = data.tools.web;
  const { fallback, ...main } = web.search;
  const backup: Source = {
    ...fallback,
    provider: fallback === null ? "none" : fallback?.provider,
    hasKey: fallback?.hasKey ?? false,
    mode: fallback?.mode ?? "fast",
    baseUrl: fallback?.baseUrl ?? "",
  };
  const initial = { enabled: web.enabled, main, backup, jina: web.fetch.enableJinaFallback, proxy: web.proxy };
  const [form, set] = useState<{ enabled: boolean; main: Source; backup: Source; jina: boolean; proxy: string | null }>(
    initial,
  );
  const proxyInputRef = useRef<HTMLInputElement>(null);
  const patch = changed(initial, form);
  function updateForm(next: typeof form) {
    editor.clearError();
    set(next);
  }
  async function save() {
    if (
      ((main.hasKey && main.provider !== form.main.provider) ||
        (backup.hasKey && backup.provider !== form.backup.provider)) &&
      !(await editor.confirm({
        title: "切换搜索服务？",
        description: "切换服务将移除原服务的专用配置与已存密钥。",
        confirmLabel: "确认切换",
        destructive: true,
      }))
    )
      return;
    const unset: string[] = [];
    function source(old: Source, next: Source, isBackup: boolean) {
      const prefix = "tools.web.search" + (isBackup ? ".fallback" : "");
      const { provider, apiKey, mode, baseUrl } = next;
      if (provider === "none") return null;
      if (provider === "auto" || !provider) {
        unset.push(prefix + (isBackup ? "" : ".provider"));
        return;
      }
      return {
        provider,
        apiKey: apiKey ?? (apiKey === null ? "" : undefined),
        baseUrl: provider === "searxng" && (baseUrl !== old.baseUrl || provider !== old.provider) ? baseUrl : undefined,
        mode: provider === "parallel" && mode !== old.mode ? mode : undefined,
      };
    }
    const search = {
      ...("main" in patch ? source(main, form.main, false) : {}),
      fallback: "backup" in patch ? source(backup, form.backup, true) : undefined,
    };
    const update = {
      enabled: patch.enabled,
      proxy: patch.proxy,
      fetch: "jina" in patch ? { enableJinaFallback: form.jina } : undefined,
      search: JSON.stringify(search) === "{}" ? undefined : search,
    };
    editor.save(
      () =>
        write(
          "settings",
          data.revision,
          { changes: JSON.stringify(update) === "{}" ? {} : { tools: { web: update } }, unset },
          "PATCH",
        ),
      "联网设置已保存，已有会话需重载工具。",
      { reload: true },
    );
  }
  const isCustomProxy = form.proxy !== null && form.proxy !== "direct";
  return (
    <>
      <Toggle
        label="启用联网搜索和网页读取"
        hint="同时控制内置联网侦察角色。"
        value={form.enabled}
        set={(enabled) => updateForm({ ...form, enabled })}
      />
      <Group>搜索服务</Group>
      <SourceFields
        label="主搜索源"
        initial={main}
        value={form.main}
        set={(v) => updateForm({ ...form, main: v })}
        actual={data.active.search}
        editor={editor}
        isBackup={false}
      />
      <SourceFields
        label="备用搜索源"
        initial={backup}
        value={form.backup}
        set={(v) => updateForm({ ...form, backup: v })}
        actual={data.active.fallback ?? ""}
        editor={editor}
        isBackup
      />
      <Group>网页读取</Group>
      <Toggle
        label="允许通过 Jina Reader 重试"
        hint="直连抓取失败时，可能将网址交给 Jina。"
        value={form.jina}
        set={(jina) => updateForm({ ...form, jina })}
      />
      <div className={cn(!isCustomProxy && "pb-4")}>
        <Row
          bordered={isCustomProxy}
          label="网页代理"
          hint={
            web.proxy && web.proxy !== "direct"
              ? "当前地址 " + web.proxy + "。已隐藏认证信息和查询参数，更换时请填写完整地址。"
              : "仅影响网页工具。"
          }
        >
          <Segmented
            label="网页代理"
            value={form.proxy === null ? "system" : form.proxy === "direct" ? "direct" : "custom"}
            options={[
              { value: "system", label: "跟随系统" },
              { value: "direct", label: "直接连接" },
              { value: "custom", label: "自定义代理" },
            ]}
            set={(v) => {
              const nextProxy =
                v === "system" ? null : v === "direct" ? v : web.proxy && web.proxy !== "direct" ? web.proxy : "";
              updateForm({ ...form, proxy: nextProxy });
              if (v === "custom") {
                window.setTimeout(() => {
                  proxyInputRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
                  proxyInputRef.current?.focus();
                }, 40);
              }
            }}
          />
        </Row>
      </div>
      {isCustomProxy && (
        <div className="pb-4">
          <Text
            inputRef={proxyInputRef}
            label="代理地址"
            type="password"
            revealable
            error={editor.errorField === "tools.web.proxy"}
            placeholder={form.proxy === web.proxy ? "留空保留，输入完整地址以更换" : "http(s):// 或 socks4/5://"}
            value={form.proxy === web.proxy ? "" : (form.proxy ?? "")}
            set={(proxy) => updateForm({ ...form, proxy: proxy || (web.proxy !== "direct" && web.proxy) || "" })}
          />
        </div>
      )}
      <Actions editor={editor} dirty={!!Object.keys(patch).length} save={() => void save()} />
    </>
  );
}
