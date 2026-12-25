import { ArrowLeft, Box, Globe, LoaderCircle, Plug, Send, Settings2, Waypoints } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { api, ApiError, requestJson } from "@/lib/api-client";
import type { ThemePreference } from "@/lib/theme";
import type { ModelsCatalog } from "@/lib/types";
import { cn } from "@/lib/utils";
import type { SettingsSnapshot } from "../../../../src/webapi/console/settings-types";
import { type Editor, type Location, type Section, Choice, Row } from "./fields";
import { ModelPage, GeneralPage, DingPage, WebPage } from "./Preferences";
import { McpPage } from "./McpPage";
import { Providers } from "./Providers";

const pages = {
  model: ["模型", Box],
  providers: ["模型供应商", Waypoints],
  web: ["联网搜索", Globe],
  mcp: ["MCP 服务器", Plug],
  ding: ["钉钉", Send],
  general: ["通用", Settings2],
} as const;

interface Props {
  initial: Location;
  full: boolean;
  close: () => void;
  theme: ThemePreference;
  setTheme: (value: ThemePreference) => void;
  models: ModelsCatalog | null;
  refresh: (section: Section) => Promise<void>;
  refreshModels: () => Promise<void>;
  reload?: () => Promise<void>;
  busy: boolean;
}
export function SettingsDialog({
  initial,
  full,
  close,
  theme,
  setTheme,
  models,
  refresh,
  refreshModels,
  reload,
  busy,
}: Props) {
  const [location, setLocation] = useState<Location>(full ? initial : { section: "general" });
  const [menu, setMenu] = useState(false);
  const [snapshot, setSnapshot] = useState<SettingsSnapshot>();
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [offerReload, offer] = useState(false);
  const [retry, setRetry] = useState<"mcp" | "models">();
  const [field, setField] = useState<string | null>();
  const [generation, reset] = useState(0);
  const opener = useRef(document.activeElement);
  const { section, id, adding } = location;
  const needsSettings = full && section !== "providers";
  useEffect(() => {
    if (!needsSettings) return;
    let cancelled = false;
    if (section === "model")
      void refreshModels().catch(() => {
        if (!cancelled) setError("模型目录读取失败，请重试。");
      });
    requestJson<SettingsSnapshot>("/v1/console/settings")
      .then((s) => {
        if (!cancelled) setSnapshot(s);
      })
      .catch((e) => {
        if (!cancelled) setError(e.message);
      });
    return () => {
      cancelled = true;
    };
  }, [needsSettings, section, generation, refreshModels]);
  function allow() {
    return !saving && (!dirty || confirm("放弃尚未保存的修改？"));
  }
  function navigate(target: Location) {
    setDirty(false);
    setMenu(false);
    setNotice("");
    setError("");
    offer(false);
    setRetry(undefined);
    setField(undefined);
    setSnapshot(undefined);
    setLocation(target);
    reset((n) => n + 1);
  }
  const editor: Editor = {
    go: (target) => {
      if (allow()) navigate(target);
    },
    dirty: setDirty,
    cancel: () => navigate(location),
    async save(operation, message, shouldReload = false, target = location) {
      setError("");
      setNotice("");
      setSaving(true);
      try {
        const result = await operation();
        navigate(target);
        setNotice(result.retry ? "已保存，资源刷新失败。请重试。" : message);
        setRetry(result.retry);
        offer(shouldReload);
        try {
          await refresh(section);
        } catch {
          setNotice("已保存，模型目录刷新失败。");
          setRetry("models");
        }
      } catch (e) {
        setField(e instanceof ApiError ? e.param : undefined);
        setError(e instanceof Error ? e.message : "保存失败，请重试。");
      } finally {
        setSaving(false);
      }
    },
  };
  const detail = !!(adding || id);
  const title =
    adding === "server"
      ? "添加 MCP 服务器"
      : adding === "custom"
        ? "自定义供应商"
        : adding === "official"
          ? "选择官方供应商"
          : adding
            ? "添加供应商"
            : id || pages[section][0];
  const themeRow = (
    <Row label="主题" hint="仅保存在此浏览器">
      <Choice
        label="主题"
        options={{ system: "跟随系统", light: "浅色", dark: "深色" }}
        value={theme}
        set={(v) => setTheme(v as ThemePreference)}
      />
    </Row>
  );
  async function reapply() {
    setSaving(true);
    try {
      setError("");
      if (retry === "models") {
        await refresh("providers");
        navigate(location);
        setNotice("已重新读取模型目录。");
        offer(true);
      } else if (retry === "mcp") {
        await api.reloadMcp();
        navigate(location);
        offer(true);
        setNotice("已重新读取 MCP 配置。");
      } else if (reload) {
        await reload();
        offer(false);
        setNotice("已请求重载，请在会话中查看实际状态。");
      }
    } catch {
      setError("重载未完成，请稍后重试。");
    } finally {
      setSaving(false);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && allow()) close();
      }}
    >
      <DialogContent
        aria-describedby={undefined}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          if (opener.current instanceof HTMLElement) opener.current.focus();
        }}
        className="flex h-dvh max-h-dvh w-full max-w-none overflow-hidden rounded-none border-0 p-0 sm:h-[min(680px,90dvh)] sm:w-[calc(100%-3rem)] sm:max-w-[900px] sm:rounded-panel sm:border"
      >
        <div
          className={cn(
            "w-full shrink-0 flex-col border-r bg-sidebar p-3 sm:flex sm:w-[190px]",
            menu ? "flex" : "hidden",
          )}
        >
          <DialogTitle className="mb-5 px-3 pt-4">设置</DialogTitle>
          <nav className="space-y-1">
            {(Object.keys(pages) as Section[])
              .filter((key) => full || key === "general")
              .map((key) => {
                const [label, Icon] = pages[key];
                return (
                  <button
                    key={key}
                    type="button"
                    aria-current={key === section ? "page" : undefined}
                    className={cn(
                      "flex w-full cursor-pointer items-center gap-3 rounded-md px-3 py-2.5 text-sm transition-colors hover:bg-accent",
                      key === section ? "bg-accent font-medium" : "text-secondary-foreground",
                    )}
                    onClick={() => editor.go({ section: key })}
                  >
                    <Icon className="size-4" />
                    {label}
                  </button>
                );
              })}
          </nav>
          {snapshot && (
            <p className="mt-auto px-3 pb-2 text-xs text-muted-foreground">Pipiclaw · {snapshot.active.version}</p>
          )}
        </div>
        <section className={cn("min-w-0 flex-1 flex-col sm:flex", menu ? "hidden" : "flex")}>
          <header className="flex min-h-16 items-center gap-2 border-b px-5 pr-12 sm:px-7 sm:pr-14">
            <Button
              size="icon"
              variant="ghost"
              className={cn("-ml-2", !detail && "sm:hidden")}
              aria-label="返回设置"
              onClick={() => {
                if (detail) editor.go({ section });
                else if (allow()) {
                  navigate(location);
                  setMenu(true);
                }
              }}
            >
              <ArrowLeft className="size-4" />
            </Button>
            <h2 className="truncate text-base font-semibold">{title}</h2>
            {full && <span className="shrink-0 text-xs text-muted-foreground">全局</span>}
            {saving && <LoaderCircle className="size-4 animate-spin" />}
          </header>
          {error && (
            <div role="alert" className="flex items-center justify-between gap-2 px-5 py-2 text-ui text-destructive">
              {error}
              {field === "model" ? (
                <Button variant="outline" size="sm" onClick={() => editor.go({ section: "model" })}>
                  前往模型
                </Button>
              ) : (
                !field && (
                  <Button variant="outline" size="sm" onClick={() => editor.go(location)}>
                    重新读取
                  </Button>
                )
              )}
            </div>
          )}
          {notice && (
            <div role="status" className="flex flex-wrap items-center justify-between gap-2 bg-muted px-5 py-3 text-ui">
              <span>{notice}</span>
              {offerReload && reload && busy && !retry && "会话空闲后可重载"}
              {(retry || (offerReload && reload && !busy)) && (
                <Button variant="outline" size="sm" disabled={saving} onClick={reapply}>
                  {retry === "mcp" ? "重试重载 MCP" : retry ? "刷新模型目录" : "重载当前会话"}
                </Button>
              )}
              {section === "providers" && (
                <Button variant="outline" size="sm" onClick={() => editor.go({ section: "model" })}>
                  选择默认模型
                </Button>
              )}
            </div>
          )}
          <div className="min-h-0 flex-1 overflow-y-auto px-5 sm:px-8" key={generation}>
            <fieldset disabled={saving} className="min-w-0 pt-4 pb-6 text-sm">
              {section === "general" && themeRow}
              {section === "providers" ? (
                <Providers editor={editor} location={location} />
              ) : !full ? null : !snapshot ? (
                !error && <LoaderCircle className="mx-auto mt-20 size-5 animate-spin text-muted-foreground" />
              ) : section === "model" ? (
                <ModelPage data={snapshot} editor={editor} models={models} />
              ) : section === "web" ? (
                <WebPage data={snapshot} editor={editor} />
              ) : section === "ding" ? (
                <DingPage data={snapshot} editor={editor} />
              ) : section === "mcp" ? (
                <McpPage data={snapshot} editor={editor} location={location} />
              ) : (
                <GeneralPage data={snapshot} editor={editor} />
              )}
            </fieldset>
          </div>
        </section>
      </DialogContent>
    </Dialog>
  );
}
