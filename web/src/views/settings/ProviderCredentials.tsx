import { AlertTriangle } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import type { ProviderEntry } from "../../../../src/webapi/console/settings-types";
import { Actions, CommandBox, type Editor, Group, Row, Secret, write } from "./fields";

const MODEL_SLOT_LABELS = {
  default: "默认模型",
  fallback: "备用模型",
  subagent: "子智能体模型",
} as const;

function formatSlots(slots?: ("default" | "fallback" | "subagent")[]) {
  return slots?.map((slot) => MODEL_SLOT_LABELS[slot]).join("、") ?? "";
}

export function formatProviderSource(entry: ProviderEntry) {
  if (entry.source === "stored") return entry.oauth ? "OAuth · auth.json" : "API Key · auth.json";
  if (entry.source === "environment") return "环境变量";
  if (entry.source === "models_json_command") return "命令式凭据 · models.json";
  return entry.source ? "models.json" : "未配置凭据";
}

export function InvalidCatalogBanner() {
  return (
    <div
      role="alert"
      className="mb-4 flex items-start gap-2.5 rounded-lg border border-warning/35 bg-attention px-3.5 py-2.5 text-ui text-warning"
    >
      <AlertTriangle className="mt-0.5 size-4 shrink-0" />
      <span>模型目录加载异常，请检查 models.json 或运行 pipiclaw doctor。</span>
    </div>
  );
}

export function ProviderCredentials({
  entry,
  editor,
  revision,
  invalid,
}: {
  entry: ProviderEntry;
  editor: Editor;
  revision: string;
  invalid: boolean;
}) {
  const [key, set] = useState<string | null>();
  const path = "providers/" + encodeURIComponent(entry.id) + "/credentials";
  const refLabel = formatSlots(entry.referencedBy);
  return (
    <>
      {invalid && <InvalidCatalogBanner />}
      <Row label={entry.name} hint={formatProviderSource(entry)} layout="inline">
        <span className="shrink-0 text-ui text-muted-foreground">{entry.count} 个可用模型</span>
      </Row>
      {entry.referencedBy?.length ? (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/35 bg-attention px-3.5 py-2.5 text-ui text-warning">
          <span>当前正用于：{refLabel}。移除凭据可能影响新会话或回退。</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => editor.go({ section: "model" })}
            className="border-warning/40 text-foreground hover:bg-background/60"
          >
            前往模型
          </Button>
        </div>
      ) : null}
      {entry.supportsKey && (
        <Secret
          exists={entry.source === "stored"}
          canClear={false}
          value={key}
          error={editor.errorField === "API Key"}
          set={(v) => {
            editor.clearError();
            set(v);
          }}
        />
      )}
      {entry.supportsOAuth && (
        <div className="my-5 space-y-2">
          <Group>订阅登录</Group>
          <p className="text-ui text-muted-foreground">在运行 Pipiclaw 的主机上执行，完成后重新打开设置。</p>
          <CommandBox command={`pipiclaw auth login ${entry.id} --oauth`} />
        </div>
      )}
      {entry.source === "stored" && (
        <div className="mt-4 space-y-2 pb-4">
          <Button
            type="button"
            variant="outline"
            disabled={!!key}
            className="border-destructive/35 text-destructive hover:bg-destructive/10 hover:text-destructive"
            onClick={async () => {
              const confirmed = await editor.confirm({
                title: `移除 ${entry.name} 的已存凭据？`,
                description: refLabel
                  ? `该供应商当前正用于${refLabel}。移除后若存在环境变量或 models.json 中的凭据，将自动回退；否则相关模型会不可用，恢复时需重新登录或输入密钥。`
                  : "已有会话可能受影响。移除后若存在环境变量或 models.json 中的凭据，将自动回退；恢复时需重新登录或输入密钥。",
                confirmLabel: "确认移除",
                destructive: true,
              });
              if (confirmed)
                editor.save(() => write(path, revision, {}, "DELETE"), "已移除存储的凭据。", {
                  reload: true,
                  target: { section: "providers" },
                });
            }}
          >
            移除已存凭据
          </Button>
          <p className="text-xs text-muted-foreground">
            移除后若存在环境变量或 models.json 中的凭据，将自动回退；否则相关模型会不可用。
          </p>
        </div>
      )}
      <Actions
        editor={editor}
        dirty={!!key}
        save={() => {
          void (async () => {
            if (
              entry.source === "stored" &&
              !(await editor.confirm({
                title: `替换 ${entry.name} 的已存凭据？`,
                description: "新密钥将覆盖 auth.json 中已保存的凭据，现有会话可能受影响。",
                confirmLabel: "确认替换",
              }))
            )
              return;
            editor.save(() => write(path, revision, { apiKey: key }), "凭据已保存。", {
              reload: true,
              target: { section: "providers" },
            });
          })();
        }}
      />
    </>
  );
}
