import {
  Activity,
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  Box,
  Check,
  CheckCircle2,
  Copy,
  Download,
  Globe,
  LoaderCircle,
  Monitor,
  Moon,
  Plug,
  Send,
  Settings2,
  Sun,
  Waypoints,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { ApiError, api, requestJson } from "@/lib/api-client";
import { usePwaInstall } from "@/lib/pwa";
import type { ThemePreference } from "@/lib/theme";
import type { ModelsCatalog } from "@/lib/types";
import { cn } from "@/lib/utils";
import type { SettingsSnapshot } from "../../../../src/webapi/console/settings-types";
import { ConfirmDialog, type ConfirmOptions } from "./ConfirmDialog";
import { DingPage } from "./DingPage";
import { type Editor, Group, type Location, Row, type SaveOptions, type Section, Segmented } from "./fields";
import { GeneralPage } from "./GeneralPage";
import { InstanceCard } from "./InstanceCard";
import { McpPage } from "./McpPage";
import { ModelPage } from "./ModelPage";
import { Providers } from "./Providers";
import { WebPage } from "./WebPage";

const pages = {
  status: ["状态", Activity, "from-[#14B8A6] to-[#0D9488]"],
  model: ["模型", Box, "from-[#7C6AF0] to-[#5B45DB]"],
  providers: ["模型供应商", Waypoints, "from-[#2B8AF7] to-[#1266D6]"],
  web: ["联网搜索", Globe, "from-[#22B8EE] to-[#0284C7]"],
  mcp: ["MCP 服务器", Plug, "from-[#22C58B] to-[#059669]"],
  ding: ["钉钉", Send, "from-[#1E98FF] to-[#006CE0]"],
  general: ["通用", Settings2, "from-[#7C8B9E] to-[#526071]"],
} as const;

function NavIconBadge({ section, large = false }: { section: Section; large?: boolean }) {
  const [, Icon, gradient] = pages[section];
  return (
    <span
      className={cn(
        "grid shrink-0 place-items-center bg-gradient-to-b text-white shadow-xs ring-1 ring-inset ring-white/20",
        gradient,
        large ? "size-6 rounded-[7px]" : "size-[22px] rounded-[6px]",
      )}
    >
      <Icon className={cn(large ? "size-3.5" : "size-[13px]", "stroke-[2]")} />
    </span>
  );
}

interface Props {
  initial: Location;
  full: boolean;
  version: string;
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
  version,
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
  const [refreshingSnapshot, setRefreshingSnapshot] = useState(false);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState("");
  const [canReloadError, setCanReloadError] = useState(false);
  const [notice, setNotice] = useState("");
  const [copyCommand, setCopyCommand] = useState<string>();
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [offerReload, offer] = useState(false);
  const [retry, setRetry] = useState<"mcp" | "models">();
  const [field, setField] = useState<string | null>();
  const [generation, reset] = useState(0);
  const [confirmState, setConfirmState] = useState<ConfirmOptions | null>(null);
  const confirmResolveRef = useRef<((value: boolean) => void) | null>(null);
  const opener = useRef(document.activeElement);
  const scrollAreaRef = useRef<HTMLDivElement>(null);
  const [canScrollDown, setCanScrollDown] = useState(false);
  const pwa = usePwaInstall();
  const { section, id, adding, credentials } = location;
  const needsSettings = full && section !== "providers";

  useEffect(() => {
    const el = scrollAreaRef.current;
    if (!el) return;
    const updateScrollHint = () => {
      setCanScrollDown(el.scrollHeight - el.scrollTop - el.clientHeight > 8);
    };
    updateScrollHint();
    el.addEventListener("scroll", updateScrollHint, { passive: true });
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(updateScrollHint);
      observer.observe(el);
      if (el.firstElementChild) observer.observe(el.firstElementChild);
    }
    return () => {
      el.removeEventListener("scroll", updateScrollHint);
      observer?.disconnect();
    };
  }, [section, id, adding, credentials, generation, snapshot]);

  useEffect(() => {
    if (!needsSettings) return;
    let cancelled = false;
    if (section === "model" || section === "status")
      void refreshModels().catch(() => {
        if (!cancelled) {
          setError("模型目录读取失败，请重试。");
          setCanReloadError(true);
        }
      });
    requestJson<SettingsSnapshot>("/v1/console/settings")
      .then((s) => {
        if (!cancelled) setSnapshot(s);
      })
      .catch((e) => {
        if (!cancelled) {
          setError(e.message);
          setCanReloadError(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [needsSettings, section, generation, refreshModels]);

  useEffect(
    () => () => {
      if (confirmResolveRef.current) {
        confirmResolveRef.current(false);
        confirmResolveRef.current = null;
      }
    },
    [],
  );

  function askConfirm(options: ConfirmOptions): Promise<boolean> {
    return new Promise((resolve) => {
      if (confirmResolveRef.current) confirmResolveRef.current(false);
      confirmResolveRef.current = resolve;
      setConfirmState(options);
    });
  }

  function resolveConfirm(confirmed: boolean) {
    const resolve = confirmResolveRef.current;
    confirmResolveRef.current = null;
    setConfirmState(null);
    resolve?.(confirmed);
  }

  async function allow(): Promise<boolean> {
    if (saving) return false;
    if (!dirty) return true;
    return askConfirm({
      title: "放弃尚未保存的修改？",
      description: "当前页面有未保存的更改，离开后这些修改将丢失。",
      confirmLabel: "放弃修改",
      cancelLabel: "继续编辑",
      destructive: true,
    });
  }

  async function requestClose() {
    if (await allow()) close();
  }

  function navigate(target: Location, options?: { keepSnapshot?: boolean }) {
    setDirty(false);
    setMenu(false);
    setNotice("");
    setCopyCommand(undefined);
    setCopiedCmd(false);
    setError("");
    setCanReloadError(false);
    offer(false);
    setRetry(undefined);
    setField(undefined);
    if (!options?.keepSnapshot || target.section === "providers") {
      setSnapshot(undefined);
    }
    setLocation(target);
    setDetailLabel(undefined);
    reset((n) => n + 1);
  }

  const editor: Editor = {
    go: (target) => {
      void (async () => {
        if (await allow()) {
          const keepSnapshot =
            full && section !== "providers" && target.section !== "providers" && target.section !== section;
          navigate(target, { keepSnapshot });
        }
      })();
    },
    dirty: setDirty,
    cancel: () => navigate(location),
    saving,
    errorField: field,
    clearError: () => {
      if (error || field) {
        setError("");
        setField(undefined);
        setCanReloadError(false);
      }
    },
    setValidationError: (message, targetField) => {
      setError(message);
      setField(targetField ?? null);
      setCanReloadError(false);
    },
    confirm: askConfirm,
    async save(operation, message, options?: SaveOptions) {
      const target = options?.target ?? location;
      setError("");
      setCanReloadError(false);
      setField(undefined);
      setNotice("");
      setCopyCommand(undefined);
      setCopiedCmd(false);
      setSaving(true);
      try {
        const result = await operation();
        navigate(target);
        setNotice(result.retry ? "已保存，资源刷新失败。请重试。" : message);
        setCopyCommand(result.retry ? undefined : options?.copyCommand);
        setRetry(result.retry);
        offer(!!options?.reload);
        try {
          await refresh(section);
        } catch {
          setNotice("已保存，模型目录刷新失败。");
          setCopyCommand(undefined);
          setRetry("models");
        }
      } catch (e) {
        const isConflict = e instanceof ApiError && e.status === 409;
        setField(e instanceof ApiError ? e.param : undefined);
        setCanReloadError(isConflict);
        setError(e instanceof Error ? e.message : "保存失败，请重试。");
      } finally {
        setSaving(false);
      }
    },
  };

  const [detailLabel, setDetailLabel] = useState<string | undefined>();
  const providerTitle = section === "providers" && id ? detailLabel || id : id;
  const detail = !!(adding || id || credentials);
  const title =
    credentials && id
      ? `${providerTitle} · 凭据`
      : adding === "server"
        ? "添加 MCP 服务器"
        : adding === "custom"
          ? "自定义供应商"
          : adding === "official"
            ? "选择官方供应商"
            : adding
              ? "添加供应商"
              : providerTitle || pages[section][0];

  const displayVersion = snapshot?.active.version ?? version;

  const refreshSnapshot = async () => {
    setRefreshingSnapshot(true);
    try {
      const next = await requestJson<SettingsSnapshot>("/v1/console/settings");
      setSnapshot(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : "读取实例状态失败，请重试。");
      setCanReloadError(true);
    } finally {
      setRefreshingSnapshot(false);
    }
  };

  const themeRow = (
    <Row label="主题" hint="仅保存在此浏览器" layout="stack">
      <Segmented
        label="主题"
        value={theme}
        set={(v) => setTheme(v as ThemePreference)}
        options={[
          { value: "system", label: "跟随系统", icon: <Monitor className="size-3.5" /> },
          { value: "light", label: "浅色", icon: <Sun className="size-3.5" /> },
          { value: "dark", label: "深色", icon: <Moon className="size-3.5" /> },
        ]}
      />
    </Row>
  );

  const desktopAppRow = (
    <Row
      label="独立窗口应用"
      hint={
        pwa.installed
          ? "当前已以独立窗口模式运行。"
          : pwa.canPrompt
            ? "可将工作台安装到桌面或程序坞，像原生应用一样独立窗口运行。"
            : "在 Chrome/Edge 地址栏点击安装图标，或在 Safari 选择「文件 → 添加到程序坞」即可独立窗口运行。"
      }
    >
      {pwa.installed ? (
        <Badge variant="info">已安装运行中</Badge>
      ) : pwa.canPrompt ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={pwa.installing}
          onClick={() => void pwa.promptInstall()}
        >
          <Download className="size-3.5" />
          {pwa.installing ? "正在安装…" : "安装为桌面应用"}
        </Button>
      ) : (
        <Badge variant="outline">支持 PWA</Badge>
      )}
    </Row>
  );

  async function copyNoticeCommand() {
    if (!copyCommand) return;
    try {
      await navigator.clipboard.writeText(copyCommand);
      setCopiedCmd(true);
      window.setTimeout(() => setCopiedCmd(false), 1800);
    } catch {
      // Clipboard may be unavailable; command remains visible in notice text.
    }
  }

  async function reapply() {
    setSaving(true);
    try {
      setError("");
      setCanReloadError(false);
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
    <>
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open && !confirmState) void requestClose();
        }}
      >
        <DialogContent
          hideClose
          aria-describedby={undefined}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            if (opener.current instanceof HTMLElement) opener.current.focus();
          }}
          className={cn(
            "flex h-dvh max-h-dvh w-full max-w-none overflow-hidden rounded-none border-0 p-0 sm:rounded-panel sm:border",
            full
              ? "sm:h-[min(680px,90dvh)] sm:w-[calc(100%-3rem)] sm:max-w-[900px]"
              : "sm:h-[min(340px,80dvh)] sm:w-[calc(100%-3rem)] sm:max-w-[640px]",
          )}
        >
          <div
            className={cn(
              "w-full shrink-0 flex-col border-r bg-sidebar p-3 sm:flex sm:w-[190px]",
              menu ? "flex" : "hidden",
            )}
          >
            <div className="mb-4 flex items-center justify-between px-3 pt-3 sm:pt-4">
              <DialogTitle>设置</DialogTitle>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="sm:hidden"
                aria-label="关闭"
                onClick={() => void requestClose()}
              >
                <X className="size-4" />
              </Button>
            </div>
            <nav className="space-y-1">
              {(Object.keys(pages) as Section[])
                .filter((key) => full || key === "general")
                .map((key) => {
                  const [label] = pages[key];
                  return (
                    <button
                      key={key}
                      type="button"
                      aria-current={key === section ? "page" : undefined}
                      className={cn(
                        "flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm transition-colors hover:bg-accent/80",
                        key === section
                          ? "bg-primary/12 font-medium text-primary-text hover:bg-primary/15 dark:bg-primary/20"
                          : "text-secondary-foreground",
                      )}
                      onClick={() => editor.go({ section: key })}
                    >
                      <NavIconBadge section={key} />
                      <span className="truncate">{label}</span>
                    </button>
                  );
                })}
            </nav>
            <p className="mt-auto px-3 pb-2 text-xs text-muted-foreground">Pipiclaw · {displayVersion}</p>
          </div>
          <section className={cn("min-w-0 flex-1 flex-col sm:flex", menu ? "hidden" : "flex")}>
            <header className="flex h-16 shrink-0 items-center gap-2 border-b px-5 sm:px-7">
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className={cn("-ml-2 shrink-0", !detail && "sm:hidden")}
                aria-label="返回设置"
                onClick={() => {
                  if (credentials && id) editor.go({ section: "providers", id });
                  else if (detail) editor.go({ section });
                  else
                    void (async () => {
                      if (await allow()) {
                        navigate(location);
                        setMenu(true);
                      }
                    })();
                }}
              >
                <ArrowLeft className="size-4" />
              </Button>
              {!detail && <NavIconBadge section={section} large />}
              <h2 className="truncate text-base font-semibold">{title}</h2>
              {full && section !== "general" && section !== "status" && <Badge variant="info">全局</Badge>}
              <div className="ml-auto flex shrink-0 items-center gap-1">
                {saving && <LoaderCircle className="size-4 animate-spin text-muted-foreground" />}
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  aria-label="关闭"
                  onClick={() => void requestClose()}
                  className="text-muted-foreground hover:text-foreground"
                >
                  <X className="size-4" />
                </Button>
              </div>
            </header>
            {error && (
              <div
                role="alert"
                className="mx-5 mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/8 px-3.5 py-2.5 text-ui text-destructive sm:mx-8"
              >
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <AlertCircle className="size-4 shrink-0" />
                  <span className="break-words">{error}</span>
                </div>
                {field === "model" ? (
                  <Button type="button" variant="outline" size="sm" onClick={() => editor.go({ section: "model" })}>
                    前往模型
                  </Button>
                ) : (
                  canReloadError && (
                    <Button type="button" variant="outline" size="sm" onClick={() => navigate(location)}>
                      重新读取
                    </Button>
                  )
                )}
              </div>
            )}
            {notice && (
              <div
                role="status"
                className="flex flex-wrap items-center justify-between gap-2 border-b bg-secondary/70 px-5 py-2.5 text-ui sm:px-7"
              >
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  {retry ? (
                    <AlertTriangle className="size-4 shrink-0 text-warning" />
                  ) : (
                    <CheckCircle2 className="size-4 shrink-0 text-success" />
                  )}
                  <span className="break-words">{notice}</span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {copyCommand && (
                    <Button type="button" variant="outline" size="sm" onClick={() => void copyNoticeCommand()}>
                      {copiedCmd ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
                      {copiedCmd ? "已复制" : `复制 ${copyCommand}`}
                    </Button>
                  )}
                  {offerReload && reload && busy && !retry && (
                    <span className="text-xs text-muted-foreground">会话空闲后可重载</span>
                  )}
                  {(retry || (offerReload && reload && !busy)) && (
                    <Button type="button" variant="outline" size="sm" disabled={saving} onClick={reapply}>
                      {retry === "mcp" ? "重试重载 MCP" : retry ? "刷新模型目录" : "重载当前会话"}
                    </Button>
                  )}
                  {section === "providers" && (
                    <Button type="button" variant="outline" size="sm" onClick={() => editor.go({ section: "model" })}>
                      选择默认模型
                    </Button>
                  )}
                </div>
              </div>
            )}
            <div className="relative min-h-0 flex-1 overflow-hidden">
              <div ref={scrollAreaRef} className="h-full overflow-y-auto px-5 sm:px-8" key={generation}>
                <div
                  aria-busy={saving || undefined}
                  className={cn(
                    "flex min-h-full min-w-0 flex-col pt-4 pb-10 text-sm",
                    saving && "pointer-events-none opacity-70",
                  )}
                >
                  {section === "general" && (
                    <>
                      <Group>外观 · 仅此浏览器</Group>
                      {themeRow}
                      {desktopAppRow}
                    </>
                  )}
                  {section === "providers" ? (
                    <Providers editor={editor} location={location} onDetailLabelChange={setDetailLabel} />
                  ) : !full ? null : !snapshot ? (
                    !error && <LoaderCircle className="mx-auto mt-20 size-5 animate-spin text-muted-foreground" />
                  ) : section === "status" ? (
                    <InstanceCard
                      data={snapshot}
                      models={models}
                      editor={editor}
                      refreshing={refreshingSnapshot}
                      onRefresh={() => void refreshSnapshot()}
                    />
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
                </div>
              </div>
              {canScrollDown && (
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t from-popover via-popover/75 to-transparent"
                />
              )}
            </div>
          </section>
        </DialogContent>
      </Dialog>
      <ConfirmDialog options={confirmState} onResolve={resolveConfirm} />
    </>
  );
}
