import { AlertCircle, CheckCircle2, ExternalLink } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { requestJson } from "@/lib/api-client";
import { cn } from "@/lib/utils";
import type { SettingsSnapshot } from "../../../../src/webapi/console/settings-types";
import {
  Actions,
  changed,
  Disclosure,
  type Editor,
  Group,
  Row,
  Secret,
  Segmented,
  Text,
  Toggle,
  write,
} from "./fields";
import { Lines } from "./PairFields";

const DOCS_BASE = "https://github.com/oyasmi/pipiclaw/blob/master/docs/";

export function DingPage({ editor, data }: { editor: Editor; data: SettingsSnapshot }) {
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
          <a href={DOCS_BASE + "quickstart.md"} target="_blank" rel="noreferrer">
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
