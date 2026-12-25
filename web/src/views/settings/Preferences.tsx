import { useState } from "react";
import { ChevronDown, ExternalLink, Plus } from "lucide-react";
import { ModelOptions } from "@/components/chat/ModelSelector";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { requestJson } from "@/lib/api-client";
import type { ModelsCatalog } from "@/lib/types";
import type { SettingsSnapshot, SearchChoice } from "../../../../src/webapi/console/settings-types";
import {
  Actions,
  changed,
  Choice,
  type Editor,
  Group,
  Lines,
  ListLink,
  Row,
  Secret,
  Text,
  Toggle,
  write,
} from "./fields";

type Props = { editor: Editor; data: SettingsSnapshot };
const docs = "https://github.com/oyasmi/pipiclaw/blob/master/docs/";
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
          variant="outline"
          aria-label={label}
          title={value ?? empty}
          className="max-w-full justify-between sm:max-w-[52%]"
        >
          <span className="truncate">{value ?? empty}</span>
          <ChevronDown className="size-4 shrink-0" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[410px] max-w-[90vw] space-y-2">
        <Button variant="ghost" className="w-full justify-start" onClick={() => select(null)}>
          {empty}
        </Button>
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
  function picker(key: "default" | "fallback" | "subagent", label: string, hint: string, empty: string) {
    const ref = model[key];
    const unavailable = ref && models && !models.models.some((m) => m.ref === ref);
    return (
      <Row
        label={label}
        hint={
          <>
            {hint}
            {unavailable && <span className="block text-warning">已选模型不可用，请检查供应商。</span>}
            {key === "default" && (!ref || unavailable) && models?.automaticModel && (
              <span className="block break-all">自动选择将使用 {models.automaticModel}</span>
            )}
          </>
        }
      >
        <Picker label={label} models={models} value={ref} empty={empty} set={(v) => set({ ...model, [key]: v })} />
      </Row>
    );
  }
  const empty = models?.models.length === 0;
  return (
    <>
      {empty && (
        <div className="mb-3 rounded-lg bg-muted p-4">
          <p className="mb-3">暂无可用模型。接入供应商后即可开始对话。</p>
          <Button onClick={() => editor.go({ section: "providers", adding: "choose" })}>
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
        <Choice
          label="默认思考档位"
          value={model.thinking}
          options={Object.fromEntries((models?.availableThinkingLevels ?? [model.thinking]).map((v) => [v, v]))}
          set={(v) => set({ ...model, thinking: v })}
        />
      </Row>
      {picker("fallback", "备用模型", "主模型重试耗尽后尝试切换。", "不使用")}
      {picker("subagent", "子智能体模型", "用于未单独指定模型的内置角色。", "跟随主模型")}
      <div className="mt-5">
        <ListLink
          title="管理模型供应商"
          detail="接入官方服务或自定义网关"
          action={() => editor.go({ section: "providers" })}
        />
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
  function save() {
    if (
      changes.tasks === false &&
      !confirm(
        "关闭后台任务？当前步骤可以完成，后续步骤停止推进。关闭期间到期的任务模板会跳过，一次性事件不会自动补跑。",
      )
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
      "tasks" in changes,
    );
  }
  const log = active.logging;
  return (
    <>
      <Group>后台运行</Group>
      <Row label="委派通知">
        <Choice
          label="委派通知"
          value={form.notices}
          set={(notices) => set({ ...form, notices })}
          options={{ off: "关闭", settled: "仅完成与异常", live: "同时显示进展" }}
        />
      </Row>
      <Toggle
        label="空闲时自动整理记忆"
        hint="关闭后，压缩上下文、新建会话或正常退出时仍可能整理记忆。"
        value={form.memory}
        set={(memory) => set({ ...form, memory })}
      />
      <Toggle
        label="启用后台任务"
        hint="控制后续任务步骤、任务模板事件和会话中的任务工具。"
        value={form.tasks}
        set={(tasks) => set({ ...form, tasks })}
      />
      <Group>日志 · 重启后生效</Group>
      <Row label="日志级别" hint={(log.levelOverride ? "受 PIPICLAW_LOG_LEVEL 覆盖 · " : "") + "当前 " + log.level}>
        <Choice
          label="日志级别"
          value={form.level}
          set={(level) => set({ ...form, level })}
          options={{ debug: "Debug", info: "Info", warn: "Warn", error: "Error" }}
        />
      </Row>
      <Toggle
        label="保存日志到文件"
        hint={
          (log.fileOverride ? "受 PIPICLAW_LOG_FILE 覆盖 · " : "") + (log.fileEnabled ? "当前已启用" : "当前已关闭")
        }
        value={form.file}
        set={(file) => set({ ...form, file })}
      />
      <Group>实例信息</Group>
      <Row
        label={"Pipiclaw · " + active.version}
        hint={[
          "Web API 已启用",
          active.webEnabled ? "工作台已启用" : "工作台已关闭",
          active.dingtalkEnabled ? "钉钉已启用" : "钉钉已关闭",
        ].join(" · ")}
      >
        <a
          className="inline-flex items-center gap-1 text-ui hover:underline"
          href={docs + "configuration.md"}
          target="_blank"
          rel="noreferrer"
        >
          配置指南
          <ExternalLink className="size-3" />
        </a>
      </Row>
      <Actions editor={editor} dirty={!!Object.keys(changes).length} save={save} />
    </>
  );
}

export function DingPage({ editor, data }: Props) {
  const initial = data.channels.dingtalk;
  const [form, set] = useState(initial);
  const [secret, setSecret] = useState<string | null>();
  const [check, show] = useState("");
  const [testing, test] = useState(false);
  const patch = changed(initial, form);
  const credsChanged = () => show("");
  async function verify() {
    test(true);
    show("");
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
        result.verified ? "应用凭据有效。重启后请在钉钉发送 /status 验证机器人。" : "验证失败，请检查应用凭据或网络。",
      );
    } catch (e) {
      show((e as Error).message);
    } finally {
      test(false);
    }
  }
  function save() {
    const broad = (["allowFrom", "allowFromGroup"] as const).filter(
      (key) => form[key].includes("*") && (!initial[key].includes("*") || (!initial.enabled && form.enabled)),
    );
    if (
      broad.length &&
      !confirm(
        "将允许" +
          broad.map((k) => (k === "allowFrom" ? "应用可见范围内的所有成员" : "所有群聊")).join("和") +
          "使用具备命令与文件能力的助手。确认放行？",
      )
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
    );
  }
  return (
    <>
      <Toggle
        label="启用钉钉"
        hint={data.active.dingtalkEnabled ? "当前已启用，修改后需重启。" : "当前未启用，保存后需重启。"}
        value={form.enabled}
        set={(enabled) => set({ ...form, enabled })}
      />
      <div className="flex gap-4 pt-3 text-ui underline underline-offset-4">
        <a href="https://open-dev.dingtalk.com/" target="_blank" rel="noreferrer">
          创建钉钉应用 ↗
        </a>
        <a href={docs + "quickstart.md"} target="_blank" rel="noreferrer">
          接入指南 ↗
        </a>
      </div>
      <Group>应用凭据</Group>
      <fieldset disabled={testing}>
        <Text
          label="Client ID"
          value={form.clientId}
          set={(clientId) => {
            set({ ...form, clientId });
            credsChanged();
          }}
        />
        <Secret
          label="Client Secret"
          exists={initial.hasSecret}
          value={secret}
          set={(v) => {
            setSecret(v);
            credsChanged();
          }}
        />
        <Button
          size="sm"
          variant="outline"
          disabled={!form.clientId || secret === null || (!secret && !initial.hasSecret)}
          onClick={verify}
        >
          {testing ? "正在验证…" : "验证应用凭据"}
        </Button>
        {check && (
          <p role="status" className="mt-2 text-ui">
            {check}
          </p>
        )}
      </fieldset>
      <Group>允许使用的人员和群聊</Group>
      <p className="text-ui text-muted-foreground">
        启用时至少放行一名成员或一个群。成员 ID 可从通讯录查看，群 ID
        可从未授权消息日志获取。获准成员可单聊或在任意群使用，获准群内的所有成员均可使用。
      </p>
      <Lines title="人员 staffId" allowAll values={form.allowFrom} set={(allowFrom) => set({ ...form, allowFrom })} />
      <Lines
        title="群聊 conversationId"
        allowAll
        values={form.allowFromGroup}
        set={(allowFromGroup) => set({ ...form, allowFromGroup })}
      />
      <Row label="忙碌时收到新消息">
        <Choice
          label="忙碌时收到新消息"
          value={form.busyMessageDefault}
          set={(busyMessageDefault) => set({ ...form, busyMessageDefault })}
          options={{ steer: "中途插话", followup: "排队下一轮" }}
        />
      </Row>
      <details className="border-b py-4">
        <summary className="cursor-pointer">AI 过程卡片</summary>
        <Text
          label="卡片模板 ID"
          value={form.cardTemplateId}
          set={(cardTemplateId) => set({ ...form, cardTemplateId })}
          placeholder="留空关闭过程卡片"
        />
        <Text
          label="卡片内容变量名"
          value={form.cardTemplateKey}
          set={(cardTemplateKey) => set({ ...form, cardTemplateKey })}
        />
      </details>
      <details className="py-4">
        <summary className="cursor-pointer">高级设置</summary>
        <Text
          label="机器人编码"
          value={form.robotCode}
          set={(robotCode) => set({ ...form, robotCode })}
          placeholder="默认复用 Client ID"
        />
      </details>
      <Actions editor={editor} dirty={!!Object.keys(patch).length || secret !== undefined} save={save} />
    </>
  );
}

type Source = SearchChoice & { apiKey?: string | null };
const sources = {
  auto: "自动选择",
  duckduckgo: "DuckDuckGo",
  tavily: "Tavily",
  parallel: "Parallel",
  jina: "Jina",
  searxng: "SearXNG",
};
function SourceFields({
  label,
  value,
  set,
  initial,
  actual,
}: {
  label: string;
  value: Source;
  set: (v: Source) => void;
  initial: Source;
  actual: string;
}) {
  const provider = value.provider ?? "auto";
  return (
    <>
      <Row label={label} hint={"当前配置解析为 " + actual}>
        <Choice
          label={label}
          value={provider}
          options={label === "主搜索源" ? sources : { ...sources, none: "关闭" }}
          set={(v) =>
            set(
              (initial.provider ?? "auto") === v ? initial : { provider: v, hasKey: false, mode: "fast", baseUrl: "" },
            )
          }
        />
      </Row>
      {initial.provider !== value.provider && (initial.hasKey || initial.baseUrl) && (
        <p className="text-ui text-warning">保存后将清除原搜索服务的专用设置及密钥。</p>
      )}
      {["parallel", "tavily", "jina"].includes(provider) && (
        <Secret exists={value.hasKey} value={value.apiKey} set={(apiKey) => set({ ...value, apiKey })} />
      )}
      {provider === "searxng" && (
        <Text label="实例地址" value={value.baseUrl} set={(baseUrl) => set({ ...value, baseUrl })} />
      )}
      {provider === "parallel" && (
        <Row label="搜索模式">
          <Choice
            label="搜索模式"
            options={{ fast: "快速", advanced: "深入" }}
            value={value.mode}
            set={(mode) => set({ ...value, mode })}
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
  const patch = changed(initial, form);
  function save() {
    if (
      ((main.hasKey && main.provider !== form.main.provider) ||
        (backup.hasKey && backup.provider !== form.backup.provider)) &&
      !confirm("切换服务将移除旧密钥，确认保存？")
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
      true,
    );
  }
  return (
    <>
      <Toggle
        label="启用联网搜索和网页读取"
        hint="同时控制内置联网侦察角色。"
        value={form.enabled}
        set={(enabled) => set({ ...form, enabled })}
      />
      <Group>搜索服务</Group>
      <SourceFields
        label="主搜索源"
        initial={main}
        value={form.main}
        set={(v) => set({ ...form, main: v })}
        actual={data.active.search}
      />
      <SourceFields
        label="备用搜索源"
        initial={backup}
        value={form.backup}
        set={(v) => set({ ...form, backup: v })}
        actual={data.active.fallback ?? "关闭"}
      />
      <Group>网页读取</Group>
      <Toggle
        label="允许通过 Jina Reader 重试"
        hint="直连抓取失败时，可能将网址交给 Jina。"
        value={form.jina}
        set={(jina) => set({ ...form, jina })}
      />
      <Row
        label="网页代理"
        hint={
          web.proxy && web.proxy !== "direct"
            ? "当前地址 " + web.proxy + "。已隐藏认证信息和查询参数，更换时请填写完整地址。"
            : "仅影响网页工具。"
        }
      >
        <Choice
          label="网页代理"
          value={form.proxy === null ? "system" : form.proxy === "direct" ? "direct" : "custom"}
          options={{ system: "跟随系统", direct: "直接连接", custom: "自定义代理" }}
          set={(v) => set({ ...form, proxy: v === "system" ? null : v === "direct" ? v : "" })}
        />
      </Row>
      {form.proxy !== null && form.proxy !== "direct" && (
        <Text
          label="代理地址"
          type="password"
          placeholder={form.proxy === web.proxy ? "留空保留，输入完整地址以更换" : "http(s):// 或 socks4/5://"}
          value={form.proxy === web.proxy ? "" : form.proxy}
          set={(proxy) => set({ ...form, proxy: proxy || (web.proxy !== "direct" && web.proxy) || "" })}
        />
      )}
      <Actions editor={editor} dirty={!!Object.keys(patch).length} save={save} />
    </>
  );
}
