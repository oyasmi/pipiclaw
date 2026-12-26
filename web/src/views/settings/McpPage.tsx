import { AlertCircle, AlertTriangle, CheckCircle2, Plug, Plus, Terminal } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { api, requestJson } from "@/lib/api-client";
import type { McpServerStatus } from "@/lib/review-types";
import { cn } from "@/lib/utils";
import type { McpDefinition, SettingsSnapshot } from "../../../../src/webapi/console/settings-types";
import { mcpStateDot } from "../skills-mcp/SkillsMcpView";
import { Actions, changed, type Editor, ListLink, type Location, Row, Segmented, Text, Toggle, write } from "./fields";
import { Lines, type Pair, Pairs, pairPatch, pairs } from "./PairFields";

type Props = { editor: Editor; data: SettingsSnapshot; location: Location };
function transportLabel(transport: string) {
  return transport === "http" ? "HTTP" : transport;
}
export function McpPage({ editor, data, location }: Props) {
  const [statuses, setStatuses] = useState<McpServerStatus[]>([]);
  const config = data.tools.mcp;
  const [enabled, set] = useState(config.enabled);
  const [error, report] = useState("");
  function refresh() {
    return api
      .getMcpStatus()
      .then((s) => setStatuses(s.servers))
      .catch(() => report("无法读取连接状态，请重新打开设置。"));
  }
  useEffect(() => {
    void refresh();
  }, []);
  const current = config.servers.find((s) => s.name === location.id);
  if (location.id && !current)
    return <p className="py-8 text-ui text-muted-foreground">该配置已被移除，请重新打开列表。</p>;
  if (current || location.adding)
    return (
      <ServerEditor
        editor={editor}
        revision={data.revision}
        server={current}
        enabled={enabled}
        status={statuses.find((s) => s.name === current?.name)}
        refresh={refresh}
      />
    );
  return (
    <>
      <Toggle label="启用 MCP" hint="关闭后保留各服务器的配置与开关。" value={enabled} set={set} />
      <div className="mt-5 mb-2 flex items-center justify-between">
        <span className="text-ui text-muted-foreground">服务器 · {config.servers.length}</span>
        <Button type="button" size="sm" onClick={() => editor.go({ section: "mcp", adding: "server" })}>
          <Plus className="size-4" />
          添加服务器
        </Button>
      </div>
      {error && (
        <div
          role="alert"
          className="mb-3 flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-ui text-destructive"
        >
          <AlertCircle className="size-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}
      {!config.servers.length && (
        <p className="py-12 text-center text-ui text-muted-foreground">
          暂无 MCP 服务器。添加 HTTP 或 stdio 服务以接入工具。
        </p>
      )}
      <div className="divide-y pb-4">
        {[...config.servers]
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((item) => {
            const status = statuses.find((s) => s.name === item.name);
            const state = status && mcpStateDot(status);
            const label = !config.enabled
              ? "全局停用"
              : !item.enabled
                ? "已停用"
                : status?.missingEnvVars?.length
                  ? "缺少变量 · " + status.missingEnvVars.join("、")
                  : (state?.label ?? "待检查配置");
            return (
              <ListLink
                key={item.name}
                icon={
                  item.transport === "stdio" ? (
                    <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-emerald-500/12 text-emerald-600 dark:text-emerald-400">
                      <Terminal className="size-4" />
                    </span>
                  ) : (
                    <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-sky-500/12 text-sky-600 dark:text-sky-400">
                      <Plug className="size-4" />
                    </span>
                  )
                }
                title={item.name}
                detail={
                  <>
                    {transportLabel(item.transport)} · {label}
                    {status?.toolCount != null && " · " + status.toolCount + " 个工具"}
                  </>
                }
                action={() => editor.go({ section: "mcp", id: item.name })}
              />
            );
          })}
      </div>
      <Actions
        editor={editor}
        dirty={enabled !== config.enabled}
        save={() => {
          void (async () => {
            if (
              !enabled &&
              !(await editor.confirm({
                title: "关闭所有 MCP 连接？",
                description: "将关闭当前已连接的 MCP 服务，各服务器的配置与独立开关会保留。",
                confirmLabel: "确认关闭",
                destructive: true,
              }))
            )
              return;
            editor.save(
              () => write("settings", data.revision, { changes: { tools: { mcp: { enabled } } } }, "PATCH"),
              "已更新 MCP 开关。已有会话可重载工具。",
              { reload: true },
            );
          })();
        }}
      />
    </>
  );
}

const blank: McpDefinition = {
  name: "",
  description: "",
  enabled: true,
  transport: "http",
  url: "",
  command: "",
  cwd: "",
  args: [],
  headers: [],
  env: [],
};
function ServerEditor({
  editor,
  server,
  revision,
  enabled,
  status,
  refresh,
}: {
  editor: Editor;
  server?: McpDefinition;
  revision: string;
  enabled: boolean;
  status?: McpServerStatus;
  refresh: () => Promise<void>;
}) {
  const initial = server ?? blank;
  const [form, set] = useState(initial);
  const [headers, editHeaders] = useState<Pair[]>(pairs(initial.headers));
  const [env, editEnv] = useState<Pair[]>(pairs(initial.env));
  const [checking, check] = useState(false);
  const [result, show] = useState<{ kind: "success" | "error"; text: string } | null>(null);
  const http = form.transport === "http";
  const path = "mcp/" + encodeURIComponent(form.name);
  const dirty =
    JSON.stringify([initial, pairs(initial.headers), pairs(initial.env)]) !== JSON.stringify([form, headers, env]);
  const switched = server && form.transport !== initial.transport;

  function updateForm(next: typeof form) {
    editor.clearError();
    set(next);
  }
  function consent() {
    const cmd = [form.command, ...form.args.map((a) => JSON.stringify(a))].filter(Boolean).join(" ");
    const cwdLine = form.cwd || "继承服务进程目录";
    return editor.confirm({
      title: "确认在宿主机运行命令？",
      description: "连接该 stdio 服务时会在宿主机启动以下程序，请确认命令来源可信。",
      codeBlock: `${cmd}\n工作目录：${cwdLine}`,
      confirmLabel: "确认继续",
    });
  }
  async function save() {
    if (!form.name.trim()) {
      editor.setValidationError("名称：请填写服务器名称。", "name");
      return;
    }
    if (http) {
      if (!form.url.trim()) {
        editor.setValidationError("服务地址：请填写有效的服务地址。", "url");
        return;
      }
    } else {
      if (!form.command.trim()) {
        editor.setValidationError("启动命令：请填写启动命令。", "command");
        return;
      }
      if (form.cwd.trim() && !form.cwd.trim().startsWith("/")) {
        editor.setValidationError("工作目录：请使用绝对路径。", "cwd");
        return;
      }
    }
    let kvPatch: Record<string, string | null> | undefined;
    try {
      kvPatch = http ? pairPatch(initial.headers, headers) : pairPatch(initial.env, env);
    } catch (e) {
      editor.setValidationError(e instanceof Error ? e.message : "请填写不重复的名称。");
      return;
    }
    if (
      switched &&
      !(await editor.confirm({
        title: "切换传输方式？",
        description: "切换传输方式会移除原类型专用的配置和凭据。",
        confirmLabel: "确认继续",
        destructive: true,
      }))
    )
      return;
    if (!http && form.enabled && !(await consent())) return;
    if (
      http &&
      server &&
      initial.headers.length &&
      initial.url !== form.url &&
      !(await editor.confirm({
        title: "变更服务地址？",
        description: `现有请求头将用于新地址 ${form.url}，请确认目标可信。`,
        confirmLabel: "确认继续",
      }))
    )
      return;
    editor.save(
      () => {
        const base = server ? changed(initial, form) : { ...form };
        const { name: _name, url, command, args, cwd, headers: _headers, env: _env, ...common } = base;
        const changes = http ? { ...common, url, headers: kvPatch } : { ...common, command, args, cwd, env: kvPatch };
        return write(path, revision, { changes, create: !server });
      },
      "已保存服务器，连接会在首次使用时建立。",
      { reload: true, target: { section: "mcp", id: form.name } },
    );
  }
  async function inspect() {
    if (!http && !(await consent())) return;
    check(true);
    show(null);
    try {
      const info = await requestJson<{ count: number; cached: boolean }>("/v1/console/" + path + "/check", {
        method: "POST",
      });
      show({
        kind: "success",
        text: (info.cached ? "缓存结果" : "连接成功") + " · " + info.count + " 个工具",
      });
    } catch (e) {
      show({ kind: "error", text: (e as Error).message });
    } finally {
      check(false);
      void refresh();
    }
  }
  const missingEnv = status?.missingEnvVars ?? [];
  const checkDisabled = !enabled || !form.enabled || !status?.enabled || missingEnv.length > 0 || checking || dirty;
  const checkHint = checking
    ? undefined
    : dirty
      ? "保存修改后可检查连接"
      : missingEnv.length > 0
        ? "缺少宿主机环境变量，补全后可检查连接"
        : !enabled || !form.enabled || !status?.enabled
          ? "启用 MCP 与此服务器后可检查连接"
          : undefined;
  const missingBanner =
    missingEnv.length > 0 ? (
      <div
        role="alert"
        className="mt-2 flex items-start gap-2 rounded-lg border border-warning/35 bg-attention px-3 py-2 text-ui text-warning"
      >
        <AlertTriangle className="mt-0.5 size-4 shrink-0" />
        <span>缺少宿主机环境变量：{missingEnv.join("、")}。请先在运行环境中配置，或在上方替换为字面量。</span>
      </div>
    ) : undefined;
  const displayStatus = !dirty
    ? (result ?? (status?.error ? { kind: "error" as const, text: status.error } : null))
    : null;

  return (
    <>
      <Text
        label="服务器名称"
        value={form.name}
        error={editor.errorField === "name"}
        set={(name) => updateForm({ ...form, name })}
        disabled={!!server}
        placeholder="小写字母、数字、连字符或下划线"
      />
      <Row label="传输方式">
        <Segmented
          label="传输方式"
          options={[
            { value: "http", label: "HTTP" },
            { value: "stdio", label: "stdio" },
          ]}
          value={form.transport}
          set={(transport) => updateForm({ ...form, transport })}
        />
      </Row>
      <Text label="用途说明" value={form.description} set={(description) => updateForm({ ...form, description })} />
      {http ? (
        <>
          <Text
            label="服务地址"
            value={form.url}
            error={editor.errorField === "url"}
            placeholder="https://example.com/mcp"
            set={(url) => updateForm({ ...form, url })}
          />
          <Pairs
            title="请求头"
            rows={headers}
            hint={missingBanner}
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
        </>
      ) : (
        <>
          <Text
            label="命令"
            placeholder="npx"
            value={form.command}
            error={editor.errorField === "command"}
            set={(command) => updateForm({ ...form, command })}
          />
          <p className="text-ui text-muted-foreground">参数逐行传入，不经 shell 拆分。请用环境变量传递密钥。</p>
          <Lines title="参数" values={form.args} set={(args) => updateForm({ ...form, args })} />
          <Text
            label="工作目录"
            placeholder="绝对路径，留空继承服务进程目录"
            value={form.cwd}
            error={editor.errorField === "cwd"}
            set={(cwd) => updateForm({ ...form, cwd })}
          />
          <Pairs
            title="环境变量"
            rows={env}
            hint={missingBanner}
            onConfirmRemove={(name) =>
              editor.confirm({
                title: `移除环境变量 ${name}？`,
                description: "保存后会移除此项，恢复时需要重新输入。",
                confirmLabel: "确认移除",
                destructive: true,
              })
            }
            set={(next) => {
              editor.clearError();
              editEnv(next);
            }}
          />
        </>
      )}
      <Toggle
        label="启用此服务器"
        hint={!enabled ? "MCP 总开关已关闭，开启后本服务才可连接。" : "关闭后保留配置，调用工具时不连接。"}
        value={form.enabled}
        set={(value) => updateForm({ ...form, enabled: value })}
      />
      {server && (
        <div className="space-y-3 py-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Button type="button" variant="outline" disabled={checkDisabled} onClick={() => void inspect()}>
              {checking ? "正在检查…" : "检查连接"}
            </Button>
            <Button
              type="button"
              variant="outline"
              className="border-destructive/35 text-destructive hover:bg-destructive/10 hover:text-destructive"
              disabled={checking || dirty}
              onClick={async () => {
                const confirmed = await editor.confirm({
                  title: `移除 ${form.name}？`,
                  description: "将删除此服务器配置并关闭连接。恢复时需重新输入相关凭据。",
                  confirmLabel: "确认移除",
                  destructive: true,
                });
                if (confirmed)
                  editor.save(() => write(path, revision, {}, "DELETE"), "服务器已移除。", {
                    reload: true,
                    target: { section: "mcp" },
                  });
              }}
            >
              移除服务器
            </Button>
          </div>
          {checkHint && <p className="text-xs text-muted-foreground">{checkHint}</p>}
          {displayStatus && (
            <div
              role="status"
              className={cn(
                "flex items-start gap-2 rounded-lg border px-3 py-2 text-ui",
                displayStatus.kind === "success"
                  ? "border-success/30 bg-success/10 text-success"
                  : "border-destructive/30 bg-destructive/8 text-destructive",
              )}
            >
              {displayStatus.kind === "success" ? (
                <CheckCircle2 className="mt-0.5 size-4 shrink-0" />
              ) : (
                <AlertCircle className="mt-0.5 size-4 shrink-0" />
              )}
              <span className="break-words">{displayStatus.text}</span>
            </div>
          )}
        </div>
      )}
      <Actions editor={editor} dirty={dirty} save={() => void save()} />
    </>
  );
}
