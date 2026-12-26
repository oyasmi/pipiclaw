import { AlertTriangle, ChevronRight, Globe, LoaderCircle, Plus, Server, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { requestJson } from "@/lib/api-client";
import type { GatewayModel, ProviderEntry, ProviderSnapshot } from "../../../../src/webapi/console/settings-types";
import {
  Actions,
  changed,
  Choice,
  CommandBox,
  Disclosure,
  type Editor,
  Group,
  ListLink,
  type Location,
  type Pair,
  pairPatch,
  pairs,
  Pairs,
  Row,
  Secret,
  Text,
  Toggle,
  write,
} from "./fields";

type Props = { editor: Editor; location: Location; onDetailLabelChange?: (label: string | undefined) => void };
const protocols = {
  "openai-completions": "OpenAI Chat Completions",
  "openai-responses": "OpenAI Responses",
  "anthropic-messages": "Anthropic Messages",
  "google-generative-ai": "Google Generative AI",
};
const MODEL_SLOT_LABELS = {
  default: "默认模型",
  fallback: "备用模型",
  subagent: "子智能体模型",
} as const;
function formatSlots(slots?: ("default" | "fallback" | "subagent")[]) {
  return slots?.map((slot) => MODEL_SLOT_LABELS[slot]).join("、") ?? "";
}
function source(entry: ProviderEntry) {
  if (entry.source === "stored") return entry.oauth ? "OAuth · auth.json" : "API Key · auth.json";
  if (entry.source === "environment") return "环境变量";
  if (entry.source === "models_json_command") return "命令式凭据 · models.json";
  return entry.source ? "models.json" : "未配置凭据";
}
function InvalidCatalogBanner() {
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
export function Providers({ editor, location, onDetailLabelChange }: Props) {
  const [catalog, set] = useState<ProviderSnapshot>();
  const [error, report] = useState("");
  const [query, search] = useState("");
  useEffect(() => {
    let done = false;
    requestJson<ProviderSnapshot>("/v1/console/providers")
      .then((v) => {
        if (!done) set(v);
      })
      .catch((e) => {
        if (!done) report(e.message);
      });
    return () => {
      done = true;
    };
  }, []);
  const { id, adding, credentials } = location;
  useEffect(() => {
    if (!onDetailLabelChange) return;
    if (!id || !catalog) {
      onDetailLabelChange(undefined);
      return;
    }
    const found = catalog.providers.find((p) => p.id === id);
    onDetailLabelChange(found?.name || undefined);
  }, [catalog, id, onDetailLabelChange]);
  if (error)
    return (
      <div
        role="alert"
        className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/8 p-4 text-ui text-destructive"
      >
        <span>{error}</span>
        <Button type="button" variant="outline" size="sm" onClick={editor.cancel}>
          重新读取
        </Button>
      </div>
    );
  if (!catalog) return <LoaderCircle className="mx-auto mt-20 size-5 animate-spin text-muted-foreground" />;
  if (adding === "choose")
    return (
      <>
        {catalog.invalid && <InvalidCatalogBanner />}
        <div className="grid grid-cols-1 gap-3 pb-4 sm:grid-cols-2">
          <button
            type="button"
            onClick={() => editor.go({ section: "providers", adding: "official" })}
            className="group flex flex-col gap-3 rounded-xl border border-border/80 bg-card p-4 text-left transition-all hover:border-primary/40 hover:bg-secondary/40"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-gradient-to-b from-[#2B8AF7] to-[#1266D6] text-white shadow-xs ring-1 ring-inset ring-white/20">
                <Globe className="size-5" />
              </span>
              <ChevronRight className="size-4 text-muted-foreground/60 transition-transform group-hover:translate-x-0.5 group-hover:text-foreground" />
            </div>
            <div>
              <div className="text-sm font-semibold text-foreground">官方供应商</div>
              <p className="mt-1 text-ui text-muted-foreground">使用内置目录中的服务，连接 API Key 或查看订阅登录方式。</p>
            </div>
          </button>
          <button
            type="button"
            onClick={() => editor.go({ section: "providers", adding: "custom" })}
            className="group flex flex-col gap-3 rounded-xl border border-border/80 bg-card p-4 text-left transition-all hover:border-primary/40 hover:bg-secondary/40"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-gradient-to-b from-[#7C6AF0] to-[#5B45DB] text-white shadow-xs ring-1 ring-inset ring-white/20">
                <Server className="size-5" />
              </span>
              <ChevronRight className="size-4 text-muted-foreground/60 transition-transform group-hover:translate-x-0.5 group-hover:text-foreground" />
            </div>
            <div>
              <div className="text-sm font-semibold text-foreground">自定义供应商</div>
              <p className="mt-1 text-ui text-muted-foreground">接入中转站、自部署模型或兼容接口。</p>
            </div>
          </button>
        </div>
      </>
    );
  const entry = catalog.providers.find((p) => p.id === id);
  if (id && !entry) return <p className="py-8 text-ui text-muted-foreground">供应商已移除，请返回列表。</p>;
  if (entry && credentials)
    return <Credentials entry={entry} editor={editor} revision={catalog.authRevision} invalid={catalog.invalid} />;
  if (adding === "custom" || entry?.definition) return <Gateway editor={editor} catalog={catalog} entry={entry} />;
  if (entry)
    return entry.custom ? (
      <>
        {catalog.invalid && <InvalidCatalogBanner />}
        <p className="py-6 text-ui text-muted-foreground">此供应商使用高级配置，请在 models.json 中管理。</p>
      </>
    ) : (
      <Credentials entry={entry} editor={editor} revision={catalog.authRevision} invalid={catalog.invalid} />
    );
  const official = adding === "official";
  const list = catalog.providers.filter((p) =>
    official
      ? !p.custom &&
        (p.supportsKey || p.supportsOAuth) &&
        (p.name + " " + p.id).toLowerCase().includes(query.trim().toLowerCase())
      : p.custom || p.source || p.configured,
  );
  return (
    <>
      {catalog.invalid && <InvalidCatalogBanner />}
      {official ? (
        <Input
          placeholder="搜索供应商名称或 ID"
          aria-label="搜索供应商"
          value={query}
          onChange={(e) => search(e.target.value)}
          className="mb-3"
        />
      ) : (
        <div className="mb-4 flex items-center justify-between">
          <span className="text-ui text-muted-foreground">已接入 · {list.length}</span>
          <Button type="button" size="sm" onClick={() => editor.go({ section: "providers", adding: "choose" })}>
            <Plus className="size-4" />
            添加供应商
          </Button>
        </div>
      )}
      {!list.length && (
        <p className="py-12 text-center text-ui text-muted-foreground">
          {official ? "未找到匹配项。" : "暂无供应商。添加官方服务或自定义网关。"}
        </p>
      )}
      <div className="divide-y pb-4">
        {list.map((item) => (
          <ListLink
            key={item.id}
            title={item.name}
            icon={
              item.custom ? (
                <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-indigo-500/12 text-indigo-600 dark:text-indigo-400">
                  <Server className="size-4" />
                </span>
              ) : (
                <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-sky-500/12 text-sky-600 dark:text-sky-400">
                  <Globe className="size-4" />
                </span>
              )
            }
            detail={
              official
                ? item.id
                : [item.custom ? "自定义" : null, source(item)].filter(Boolean).join(" · ")
            }
            trailing={
              !official && (
                <>
                  {item.referencedBy?.map((slot) => (
                    <Badge key={slot} variant="info">
                      {slot === "default" ? "默认" : slot === "fallback" ? "备用" : "子智能体"}
                    </Badge>
                  ))}
                  {item.configured ? (
                    <Badge variant={item.count > 0 ? "success" : "secondary"}>{item.count} 个模型</Badge>
                  ) : (
                    <Badge variant="warning">需检查凭据</Badge>
                  )}
                </>
              )
            }
            action={() => editor.go({ section: "providers", id: item.id })}
          />
        ))}
      </div>
    </>
  );
}

function Credentials({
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
      <Row label={entry.name} hint={source(entry)} layout="inline">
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

function Gateway({ entry, catalog, editor }: { entry?: ProviderEntry; catalog: ProviderSnapshot; editor: Editor }) {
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
          options={protocols}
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
