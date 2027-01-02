import { useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { Actions, Choice, changed, type Editor, Group, Row, Secret, Segmented, Text, Toggle, write } from "./fields";
import type { SearchChoice, SettingsSnapshot } from "./settings-types";

const SOURCE_LABELS: Record<string, string> = {
  auto: "自动选择",
  duckduckgo: "DuckDuckGo",
  exa: "Exa",
  tavily: "Tavily",
  parallel: "Parallel",
  jina: "Jina",
  searxng: "SearXNG",
};

function formatSourceLabel(value: string | null | undefined) {
  if (!value) return "关闭";
  return SOURCE_LABELS[value.toLowerCase()] ?? value;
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
      {["parallel", "exa", "tavily", "jina"].includes(provider) && (
        <Secret
          exists={value.hasKey}
          value={value.apiKey}
          hint={!value.hasKey && actual === provider ? "当前使用环境变量凭据，填写可覆盖写入配置。" : undefined}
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
      {["parallel", "exa", "tavily"].includes(provider) && (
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

export function WebPage({ editor, data }: { editor: Editor; data: SettingsSnapshot }) {
  const web = data.tools.web;
  const { fallback, ...main } = web.search;
  const fallbackList = Array.isArray(fallback) ? fallback : null;
  const fallbackHead = Array.isArray(fallback) ? (fallback[0] ?? null) : (fallback ?? null);
  const hasMultiFallback = (fallbackList ? fallbackList.length : (web.search.fallbackChainCount ?? 0)) > 1;
  const backup: Source = {
    ...fallbackHead,
    provider: fallbackHead === null ? "none" : fallbackHead?.provider,
    hasKey: fallbackHead?.hasKey ?? false,
    mode: fallbackHead?.mode ?? "fast",
    baseUrl: fallbackHead?.baseUrl ?? "",
  };
  const initial = { enabled: web.enabled, main, backup, jina: web.fetch.enableJinaFallback, proxy: web.proxy };
  const [form, set] = useState<{ enabled: boolean; main: Source; backup: Source; jina: boolean; proxy: string | null }>(
    initial,
  );
  const [backupTouched, setBackupTouched] = useState(false);
  const proxyInputRef = useRef<HTMLInputElement>(null);
  const patch = changed(initial, form);
  function updateForm(next: typeof form) {
    editor.clearError();
    set(next);
  }
  async function save() {
    const shouldWriteBackup = "backup" in patch && (!hasMultiFallback || backupTouched);
    if (
      ((main.hasKey && main.provider !== form.main.provider) ||
        (shouldWriteBackup && backup.hasKey && backup.provider !== form.backup.provider)) &&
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
        mode: ["parallel", "exa", "tavily"].includes(provider) && mode !== old.mode ? mode : undefined,
      };
    }
    const search = {
      ...("main" in patch ? source(main, form.main, false) : {}),
      fallback: shouldWriteBackup ? source(backup, form.backup, true) : undefined,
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
        set={(v) => {
          setBackupTouched(true);
          updateForm({ ...form, backup: v });
        }}
        actual={data.active.fallback ?? ""}
        editor={editor}
        isBackup
      />
      {hasMultiFallback && (
        <p className="py-2 text-ui text-muted-foreground">
          当前 config.jsonc 配置了 {fallbackList ? fallbackList.length : web.search.fallbackChainCount}{" "}
          级有序回退链；不修改备用搜索源时将保留完整回退链，若修改并保存则会简化为单备源。
        </p>
      )}
      <Group>网页读取</Group>
      <Toggle
        label="允许远程提取重试"
        hint="直连抓取受阻或为空时，优先复用已配搜索提取接口（Tavily/Exa/Parallel）或 Jina Reader 重试。"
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
