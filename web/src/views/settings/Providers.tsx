import { ChevronRight, Globe, LoaderCircle, Plus, Server } from "lucide-react";
import { useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { requestJson } from "@/lib/api-client";
import type { ProviderSnapshot } from "../../../../src/webapi/console/settings-types";
import { type Editor, ListLink, type Location } from "./fields";
import { formatProviderSource, InvalidCatalogBanner, ProviderCredentials } from "./ProviderCredentials";
import { ProviderGatewayForm } from "./ProviderGatewayForm";

type Props = { editor: Editor; location: Location; onDetailLabelChange?: (label: string | undefined) => void };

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
              <p className="mt-1 text-ui text-muted-foreground">
                使用内置目录中的服务，连接 API Key 或查看订阅登录方式。
              </p>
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
    return (
      <ProviderCredentials entry={entry} editor={editor} revision={catalog.authRevision} invalid={catalog.invalid} />
    );
  if (adding === "custom" || entry?.definition)
    return <ProviderGatewayForm editor={editor} catalog={catalog} entry={entry} />;
  if (entry)
    return entry.custom ? (
      <>
        {catalog.invalid && <InvalidCatalogBanner />}
        <p className="py-6 text-ui text-muted-foreground">此供应商使用高级配置，请在 models.json 中管理。</p>
      </>
    ) : (
      <ProviderCredentials entry={entry} editor={editor} revision={catalog.authRevision} invalid={catalog.invalid} />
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
                : [item.custom ? "自定义" : null, formatProviderSource(item)].filter(Boolean).join(" · ")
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
