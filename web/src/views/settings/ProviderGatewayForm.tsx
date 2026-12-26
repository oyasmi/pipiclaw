import { Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import type { GatewayModel, ProviderEntry, ProviderSnapshot } from "../../../../src/webapi/console/settings-types";
import { Actions, changed, Choice, Disclosure, type Editor, Row, Secret, Text, Toggle, write } from "./fields";
import { type Pair, pairPatch, pairs, Pairs } from "./PairFields";
import { InvalidCatalogBanner } from "./ProviderCredentials";

const PROTOCOLS = {
  "openai-completions": "OpenAI Chat Completions",
  "openai-responses": "OpenAI Responses",
  "anthropic-messages": "Anthropic Messages",
  "google-generative-ai": "Google Generative AI",
};

let nextModelSeq = 0;
function nextModelUid(): string {
  nextModelSeq += 1;
  return `model_${nextModelSeq}`;
}

type ModelDraft = GatewayModel & { uid: string; originalId?: string };

function stripModelDraft(m: ModelDraft): GatewayModel & { originalId?: string } {
  const { uid: _uid, ...rest } = m;
  return rest;
}

function ModelFields({
  index,
  model,
  set,
  remove,
  errorField,
}: {
  index: number;
  model: ModelDraft;
  set: (value: ModelDraft) => void;
  remove: () => void;
  errorField?: string | null;
}) {
  const image = !!model.input?.includes("image");
  return (
    <div className="rounded-lg border px-4 pb-3 pt-3">
      <div className="mb-2 flex items-center justify-between gap-2 border-b pb-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="text-ui font-medium text-foreground">模型 #{index + 1}</span>
          {model.id.trim() && (
            <span className="truncate rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
              {model.id.trim()}
            </span>
          )}
        </div>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          aria-label="删除模型"
          className="size-8 shrink-0 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
          onClick={remove}
        >
          <Trash2 className="size-4" />
        </Button>
      </div>
      <div className="grid min-w-0 grid-cols-1 gap-x-3 sm:grid-cols-2">
        <Text
          label="模型 ID"
          value={model.id}
          error={errorField === "models.id"}
          set={(id) => set({ ...model, id })}
        />
        <Text label="显示名称（可选）" value={model.name ?? ""} set={(name) => set({ ...model, name })} />
      </div>
      <div className="grid grid-cols-1 gap-x-6 sm:grid-cols-2">
        <Toggle
          bordered={false}
          label="支持推理"
          value={!!model.reasoning}
          set={(reasoning) => set({ ...model, reasoning })}
        />
        <Toggle
          bordered={false}
          label="图片输入"
          value={image}
          set={(v) => set({ ...model, input: v ? ["text", "image"] : ["text"] })}
        />
      </div>
      <Disclosure
        title="上下文与输出限制"
        compact
        bordered={false}
        badge={model.contextWindow || model.maxTokens ? "已设置" : undefined}
      >
        <div className="grid grid-cols-1 gap-x-3 sm:grid-cols-2">
          {(["contextWindow", "maxTokens"] as const).map((field) => (
            <Text
              key={field}
              label={field === "contextWindow" ? "上下文窗口" : "最大输出长度"}
              type="number"
              error={errorField === field}
              value={String(model[field] ?? "")}
              set={(v) => set({ ...model, [field]: v ? Number(v) : null })}
            />
          ))}
        </div>
      </Disclosure>
    </div>
  );
}

export function ProviderGatewayForm({
  entry,
  catalog,
  editor,
}: {
  entry?: ProviderEntry;
  catalog: ProviderSnapshot;
  editor: Editor;
}) {
  const def = entry?.definition;
  const initial = {
    id: entry?.id ?? "",
    name: def?.name ?? "",
    api: def?.api ?? "openai-completions",
    baseUrl: def?.baseUrl ?? "",
    authHeader: def?.authHeader ?? false,
  };
  const [form, set] = useState(initial);
  const [key, secret] = useState<string | null>();
  const [rows] = useState<ModelDraft[]>(() =>
    def?.models.map((m) => ({ ...m, uid: nextModelUid(), originalId: m.id })) ?? [{ uid: nextModelUid(), id: "" }],
  );
  const [models, edit] = useState<ModelDraft[]>(rows);
  const [headers, editHeaders] = useState<Pair[]>(() => pairs(def?.headers ?? []));
  const path = "providers/" + encodeURIComponent(form.id);
  const stripHeaderUids = (items: Pair[]) => items.map(({ name, value, existing }) => ({ name, value, existing }));
  const dirty =
    JSON.stringify([initial, rows.map(stripModelDraft), (def?.headers ?? []).map((name) => ({ name, value: "", existing: true }))]) !==
      JSON.stringify([form, models.map(stripModelDraft), stripHeaderUids(headers)]) || key !== undefined;
  function updateForm(next: typeof form) {
    editor.clearError();
    set(next);
  }
  async function save() {
    if (!form.id.trim()) {
      editor.setValidationError("供应商 ID：请填写供应商 ID。", "provider");
      return;
    }
    const baseUrl = form.baseUrl.trim();
    if (!baseUrl || !/^https?:\/\/\S+$/i.test(baseUrl)) {
      editor.setValidationError("服务地址：请填写有效的 http(s):// 地址。", "baseUrl");
      return;
    }
    try {
      const parsed = new URL(baseUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("protocol");
    } catch {
      editor.setValidationError("服务地址：请填写有效的 http(s):// 地址。", "baseUrl");
      return;
    }
    if (models.length === 0) {
      editor.setValidationError("模型：至少添加一个模型。", "models.id");
      return;
    }
    const seenIds = new Set<string>();
    for (const m of models) {
      const mid = m.id.trim();
      if (!mid) {
        editor.setValidationError("模型 ID：请填写每个模型的 ID。", "models.id");
        return;
      }
      if (seenIds.has(mid)) {
        editor.setValidationError(`模型 ID：存在重复的模型 ID「${mid}」。`, "models.id");
        return;
      }
      seenIds.add(mid);
      for (const field of ["contextWindow", "maxTokens"] as const) {
        const val = m[field];
        if (val !== undefined && val !== null && (!Number.isSafeInteger(val) || val <= 0)) {
          editor.setValidationError(
            `${field === "contextWindow" ? "上下文窗口" : "最大输出长度"}：请填写正整数。`,
            field,
          );
          return;
        }
      }
    }
    let headerPatch: Record<string, string | null> | undefined;
    try {
      headerPatch = pairPatch(def?.headers ?? [], headers);
    } catch (err) {
      editor.setValidationError(err instanceof Error ? err.message : "请填写不重复的请求头名称。");
      return;
    }
    if (
      entry &&
      form.baseUrl !== initial.baseUrl &&
      !(await editor.confirm({
        title: "变更服务地址？",
        description: `此供应商的凭据将用于新地址 ${form.baseUrl}，请确认目标可信。`,
        confirmLabel: "确认继续",
      }))
    )
      return;
    if (
      entry &&
      form.api !== initial.api &&
      !(await editor.confirm({
        title: "切换 API 协议？",
        description: "切换协议后将沿用原凭据和请求头。",
        confirmLabel: "确认继续",
      }))
    )
      return;
    if (
      def?.models.some((m) => !models.some((row) => row.originalId === m.id)) &&
      !(await editor.confirm({
        title: "移除已删除的模型？",
        description: "保存后将从 models.json 中移除已删除的模型定义。",
        confirmLabel: "确认保存",
        destructive: true,
      }))
    )
      return;
    editor.save(
      () => {
        const { id, ...base } = form;
        const update = entry ? changed(initial, form) : base;
        const cleanRows = rows.map(stripModelDraft);
        const cleanModels = models.map(stripModelDraft);
        const list = cleanModels.map((m) => {
          const old = def?.models.find((o) => o.id === m.originalId);
          return old ? { originalId: old.id, ...changed({ ...old, originalId: old.id }, m) } : m;
        });
        const changes = {
          ...update,
          apiKey: key,
          headers: headerPatch,
          models: !entry || JSON.stringify(cleanRows) !== JSON.stringify(cleanModels) ? list : undefined,
        };
        return write(path, catalog.revision, { changes, create: !entry });
      },
      "供应商已保存。已有会话可重载模型目录。",
      { reload: true, target: { section: "providers" } },
    );
  }
  return (
    <>
      {catalog.invalid && <InvalidCatalogBanner />}
      <div className="grid gap-x-4 sm:grid-cols-2">
        <Text
          label="供应商 ID"
          value={form.id}
          placeholder="my-gateway"
          error={editor.errorField === "provider"}
          set={(id) => updateForm({ ...form, id })}
          disabled={!!entry}
        />
        <Text label="显示名称" value={form.name} set={(name) => updateForm({ ...form, name })} />
      </div>
      <Row label="API 协议">
        <Choice
          label="API 协议"
          value={form.api}
          options={PROTOCOLS}
          set={(api) => updateForm({ ...form, api })}
        />
      </Row>
      <Text
        label="服务地址"
        value={form.baseUrl}
        error={editor.errorField === "baseUrl"}
        set={(baseUrl) => updateForm({ ...form, baseUrl })}
        placeholder="https://example.com/v1"
      />
      {entry?.source === "stored" ? (
        <Row
          label="已使用 auth.json 凭据"
          hint="当前优先使用 auth.json 中的凭据，覆盖 models.json 中的 API Key。"
          layout="inline"
        >
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={dirty}
            onClick={() => editor.go({ section: "providers", id: entry.id, credentials: true })}
          >
            管理凭据
          </Button>
        </Row>
      ) : entry?.source === "models_json_command" ? (
        <Row label="命令式凭据" hint="请在 models.json 中管理。" />
      ) : (
        <Secret
          exists={!!def?.hasKey}
          value={key}
          error={editor.errorField === "API Key"}
          set={(v) => {
            editor.clearError();
            secret(v);
          }}
          canClear={false}
        />
      )}
      <div className="mt-4 mb-2 flex items-center justify-between">
        <h3 className="font-medium">模型</h3>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => {
            editor.clearError();
            edit([...models, { uid: nextModelUid(), id: "" }]);
          }}
        >
          <Plus className="size-4" />
          添加模型
        </Button>
      </div>
      <div className="space-y-3">
        {models.map((m, i) => (
          <ModelFields
            index={i}
            model={m}
            key={m.uid}
            errorField={editor.errorField}
            set={(v) => {
              editor.clearError();
              edit(models.map((x, j) => (i === j ? v : x)));
            }}
            remove={() => {
              editor.clearError();
              edit(models.filter((_, j) => j !== i));
            }}
          />
        ))}
      </div>
      <div className="mt-2 pb-4">
        <Disclosure
          title="高级设置"
          bordered={false}
          badge={form.authHeader || headers.length ? "已配置" : undefined}
        >
          <Toggle
            label="附加 Bearer 认证头"
            value={form.authHeader}
            set={(authHeader) => updateForm({ ...form, authHeader })}
          />
          <Pairs
            title="附加请求头"
            rows={headers}
            onConfirmRemove={(name) =>
              editor.confirm({
                title: `移除请求头 ${name}？`,
                description: "保存后会移除此项，恢复时需要重新输入。",
                confirmLabel: "确认移除",
                destructive: true,
              })
            }
            set={(next) => {
              editor.clearError();
              editHeaders(next);
            }}
          />
        </Disclosure>
      </div>
      {entry && (
        <div className="pb-4">
          <Button
            type="button"
            variant="outline"
            className="border-destructive/35 text-destructive hover:bg-destructive/10 hover:text-destructive"
            disabled={dirty}
            onClick={async () => {
              const confirmed = await editor.confirm({
                title: `删除 ${entry.name}？`,
                description: "将删除此供应商的定义和模型列表。定义内的凭据需重新输入，其他来源的凭据仍保留。",
                confirmLabel: "确认删除",
                destructive: true,
              });
              if (confirmed)
                editor.save(() => write(path, catalog.revision, {}, "DELETE"), "供应商已移除。", {
                  reload: true,
                  target: { section: "providers" },
                });
            }}
          >
            删除供应商
          </Button>
        </div>
      )}
      <Actions editor={editor} dirty={dirty} save={() => void save()} />
    </>
  );
}
