import { useEffect, useState } from "react";
import { Globe, LoaderCircle, Plus, Server, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { requestJson } from "@/lib/api-client";
import type { GatewayModel, ProviderEntry, ProviderSnapshot } from "../../../../src/webapi/console/settings-types";
import {
  Actions,
  changed,
  Choice,
  type Editor,
  Group,
  ListLink,
  type Location,
  type Pair,
  pairs,
  pairPatch,
  Pairs,
  Row,
  Secret,
  Text,
  Toggle,
  write,
} from "./fields";

type Props = { editor: Editor; location: Location };
const protocols = {
  "openai-completions": "OpenAI Chat Completions",
  "openai-responses": "OpenAI Responses",
  "anthropic-messages": "Anthropic Messages",
  "google-generative-ai": "Google Generative AI",
};
function source(entry: ProviderEntry) {
  if (entry.source === "stored") return entry.oauth ? "OAuth · auth.json" : "API Key · auth.json";
  if (entry.source === "environment") return "环境变量";
  if (entry.source === "models_json_command") return "命令式凭据 · models.json";
  return entry.source ? "models.json" : "未配置凭据";
}
export function Providers({ editor, location }: Props) {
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
  const { id, adding } = location;
  if (error)
    return (
      <p role="alert">
        {error} <Button onClick={editor.cancel}>重新读取</Button>
      </p>
    );
  if (!catalog) return <LoaderCircle className="mx-auto mt-20 size-5 animate-spin" />;
  if (adding === "choose")
    return (
      <>
        <ListLink
          title="官方供应商"
          detail="使用内置目录中的服务，连接 API Key 或查看订阅登录方式。"
          icon={<Globe className="size-5" />}
          action={() => editor.go({ section: "providers", adding: "official" })}
        />
        <ListLink
          title="自定义供应商"
          detail="接入中转站、自部署模型或兼容接口。"
          icon={<Server className="size-5" />}
          action={() => editor.go({ section: "providers", adding: "custom" })}
        />
      </>
    );
  const entry = catalog.providers.find((p) => p.id === id);
  if (id && !entry) return <p>供应商已移除，请返回列表。</p>;
  if (adding === "custom" || entry?.definition) return <Gateway editor={editor} catalog={catalog} entry={entry} />;
  if (entry)
    return entry.custom ? (
      <p>此供应商使用高级配置，请在 models.json 中管理。</p>
    ) : (
      <Credentials entry={entry} editor={editor} revision={catalog.authRevision} />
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
      {catalog.invalid && (
        <p className="mb-3 text-warning">模型目录加载异常，请检查 models.json 或运行 pipiclaw doctor。</p>
      )}
      {official ? (
        <Input
          placeholder="搜索供应商名称或 ID"
          aria-label="搜索供应商"
          value={query}
          onChange={(e) => search(e.target.value)}
        />
      ) : (
        <div className="mb-4 flex items-center justify-between">
          <span className="text-ui text-muted-foreground">已接入 · {list.length}</span>
          <Button size="sm" onClick={() => editor.go({ section: "providers", adding: "choose" })}>
            <Plus className="size-4" />
            添加供应商
          </Button>
        </div>
      )}
      {!list.length && (
        <p className="py-12 text-center text-muted-foreground">
          {official ? "未找到匹配项。" : "暂无供应商。添加官方服务或自定义网关。"}
        </p>
      )}
      <div className="divide-y">
        {list.map((item) => (
          <ListLink
            key={item.id}
            title={item.name}
            icon={item.custom ? <Server className="size-4" /> : <Globe className="size-4" />}
            detail={
              official
                ? item.id
                : [item.custom ? "自定义" : null, source(item), item.configured ? item.count + " 个模型" : "请检查凭据"]
                    .filter(Boolean)
                    .join(" · ")
            }
            action={() => editor.go({ section: "providers", id: item.id })}
          />
        ))}
      </div>
    </>
  );
}

function Credentials({ entry, editor, revision }: { entry: ProviderEntry; editor: Editor; revision: string }) {
  const [key, set] = useState<string | null>();
  const path = "providers/" + encodeURIComponent(entry.id) + "/credentials";
  return (
    <>
      <Row label={entry.name} hint={source(entry)}>
        {entry.count} 个可用模型
      </Row>
      {entry.supportsKey && <Secret exists={entry.source === "stored"} canClear={false} value={key} set={set} />}
      {entry.supportsOAuth && (
        <div className="my-5 space-y-2">
          <Group>订阅登录</Group>
          <p className="text-ui text-muted-foreground">在运行 Pipiclaw 的主机上执行，完成后重新打开设置。</p>
          <code className="block select-all rounded-md bg-muted p-3 break-all">
            pipiclaw auth login {entry.id} --oauth
          </code>
        </div>
      )}
      {entry.source === "stored" && (
        <Button
          variant="ghost"
          disabled={!!key}
          className="mt-3 text-destructive"
          onClick={() => {
            if (
              confirm(
                "移除 " +
                  entry.id +
                  " 的已存凭据？已有会话可能受影响，恢复时需重新登录或输入密钥。其他凭据来源仍可能生效。",
              )
            )
              editor.save(() => write(path, revision, {}, "DELETE"), "已移除存储的凭据。", true, {
                section: "providers",
              });
          }}
        >
          移除已存凭据
        </Button>
      )}
      <Actions
        editor={editor}
        dirty={!!key}
        save={() => {
          if (entry.source === "stored" && !confirm("替换已保存的凭据？现有会话可能受影响。")) return;
          editor.save(() => write(path, revision, { apiKey: key }), "凭据已保存。", true, { section: "providers" });
        }}
      />
    </>
  );
}

type ModelDraft = GatewayModel & { originalId?: string };
function ModelFields({
  model,
  set,
  remove,
}: {
  model: ModelDraft;
  set: (value: ModelDraft) => void;
  remove: () => void;
}) {
  const image = !!model.input?.includes("image");
  return (
    <div className="rounded-lg border px-4 pb-3">
      <div className="flex items-center gap-2">
        <div className="grid min-w-0 flex-1 grid-cols-1 gap-x-3 sm:grid-cols-2">
          <Text label="模型 ID" value={model.id} set={(id) => set({ ...model, id })} />
          <Text label="显示名称（可选）" value={model.name ?? ""} set={(name) => set({ ...model, name })} />
        </div>
        <Button size="icon" variant="ghost" aria-label="删除模型" onClick={remove}>
          <Trash2 className="size-4" />
        </Button>
      </div>
      <div className="grid grid-cols-2 gap-4">
        <Toggle label="支持推理" value={!!model.reasoning} set={(reasoning) => set({ ...model, reasoning })} />
        <Toggle
          label="图片输入"
          value={image}
          set={(v) => set({ ...model, input: v ? ["text", "image"] : ["text"] })}
        />
      </div>
      <details>
        <summary className="cursor-pointer text-ui text-muted-foreground">上下文与输出限制</summary>
        <div className="grid grid-cols-2 gap-3">
          {(["contextWindow", "maxTokens"] as const).map((field) => (
            <Text
              key={field}
              label={field === "contextWindow" ? "上下文窗口" : "最大输出长度"}
              type="number"
              value={String(model[field] ?? "")}
              set={(v) => set({ ...model, [field]: v ? Number(v) : null })}
            />
          ))}
        </div>
      </details>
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
  const rows = def?.models.map((m) => ({ ...m, originalId: m.id })) ?? [{ id: "" }];
  const [models, edit] = useState<ModelDraft[]>(rows);
  const [headers, editHeaders] = useState<Pair[]>(pairs(def?.headers ?? []));
  const [manage, show] = useState(false);
  const path = "providers/" + encodeURIComponent(form.id);
  const dirty =
    JSON.stringify([initial, rows, pairs(def?.headers ?? [])]) !== JSON.stringify([form, models, headers]) ||
    key !== undefined;
  if (entry && manage) return <Credentials entry={entry} editor={editor} revision={catalog.authRevision} />;
  function save() {
    if (
      entry &&
      form.baseUrl !== initial.baseUrl &&
      !confirm("此供应商的凭据将用于新地址 " + form.baseUrl + "，是否继续？")
    )
      return;
    if (entry && form.api !== initial.api && !confirm("切换协议后将沿用原凭据和请求头，确认继续？")) return;
    if (
      def?.models.some((m) => !models.some((row) => row.originalId === m.id)) &&
      !confirm("保存后将移除已删除的模型定义，是否继续？")
    )
      return;
    editor.save(
      () => {
        if (!form.id.trim()) throw new Error("请填写供应商 ID。");
        const { id, ...base } = form;
        const update = entry ? changed(initial, form) : base;
        const list = models.map((m) => {
          const old = def?.models.find((o) => o.id === m.originalId);
          return old ? { originalId: old.id, ...changed({ ...old, originalId: old.id }, m) } : m;
        });
        const changes = {
          ...update,
          apiKey: key,
          headers: pairPatch(def?.headers ?? [], headers),
          models: !entry || JSON.stringify(rows) !== JSON.stringify(models) ? list : undefined,
        };
        return write(path, catalog.revision, { changes, create: !entry });
      },
      "供应商已保存。已有会话可重载模型目录。",
      true,
      { section: "providers" },
    );
  }
  return (
    <>
      <div className="grid gap-x-4 sm:grid-cols-2">
        <Text
          label="供应商 ID"
          value={form.id}
          placeholder="my-gateway"
          set={(id) => set({ ...form, id })}
          disabled={!!entry}
        />
        <Text label="显示名称" value={form.name} set={(name) => set({ ...form, name })} />
      </div>
      <Row label="API 协议">
        <Choice label="API 协议" value={form.api} options={protocols} set={(api) => set({ ...form, api })} />
      </Row>
      <Text
        label="服务地址"
        value={form.baseUrl}
        set={(baseUrl) => set({ ...form, baseUrl })}
        placeholder="https://example.com/v1"
      />
      {entry?.source === "stored" ? (
        <Row label="已使用 auth.json 凭据">
          <Button size="sm" variant="outline" disabled={dirty} onClick={() => show(true)}>
            管理凭据
          </Button>
        </Row>
      ) : entry?.source === "models_json_command" ? (
        <Row label="命令式凭据" hint="请在 models.json 中管理。" />
      ) : (
        <Secret exists={!!def?.hasKey} value={key} set={secret} canClear={false} />
      )}
      <div className="mt-3 mb-2 flex items-center justify-between">
        <h3 className="font-medium">模型</h3>
        <Button variant="ghost" size="sm" onClick={() => edit([...models, { id: "" }])}>
          <Plus className="size-4" />
          添加模型
        </Button>
      </div>
      <div className="space-y-3">
        {models.map((m, i) => (
          <ModelFields
            model={m}
            key={i}
            set={(v) => edit(models.map((x, j) => (i === j ? v : x)))}
            remove={() => edit(models.filter((_, j) => j !== i))}
          />
        ))}
      </div>
      <details className="py-4">
        <summary className="cursor-pointer">高级设置</summary>
        <Toggle label="附加 Bearer 认证头" value={form.authHeader} set={(authHeader) => set({ ...form, authHeader })} />
        <Pairs title="附加请求头" rows={headers} set={editHeaders} />
      </details>
      {entry && (
        <Button
          variant="ghost"
          className="text-destructive"
          disabled={dirty}
          onClick={() => {
            if (confirm("删除 " + entry.name + " 的定义和模型？定义内的凭据需重新输入，其他来源的凭据仍保留。"))
              editor.save(() => write(path, catalog.revision, {}, "DELETE"), "供应商已移除。", true, {
                section: "providers",
              });
          }}
        >
          删除供应商
        </Button>
      )}
      <Actions editor={editor} dirty={dirty} save={save} />
    </>
  );
}
