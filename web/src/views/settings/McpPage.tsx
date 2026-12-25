import { useState, useEffect } from "react";
import { Plug, Plus, Terminal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { api, requestJson } from "@/lib/api-client";
import type { McpServerStatus } from "@/lib/review-types";
import type { SettingsSnapshot, McpDefinition } from "../../../../src/webapi/console/settings-types";
import {
  Actions,
  changed,
  Choice,
  type Editor,
  Lines,
  ListLink,
  type Location,
  type Pair,
  pairs,
  pairPatch,
  Pairs,
  Row,
  Text,
  Toggle,
  write,
} from "./fields";
import { mcpStateDot } from "../skills-mcp/SkillsMcpView";

type Props = { editor: Editor; data: SettingsSnapshot; location: Location };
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
  if (location.id && !current) return <p>该配置已被移除，请重新打开列表。</p>;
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
        <Button size="sm" onClick={() => editor.go({ section: "mcp", adding: "server" })}>
          <Plus className="size-4" />
          添加服务器
        </Button>
      </div>
      {error && <p role="alert">{error}</p>}
      {!config.servers.length && (
        <p className="py-12 text-center text-muted-foreground">暂无 MCP 服务器。添加 HTTP 或 stdio 服务以接入工具。</p>
      )}
      {config.servers.map((item) => {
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
            icon={item.transport === "stdio" ? <Terminal className="size-4" /> : <Plug className="size-4" />}
            title={item.name}
            detail={
              <>
                {item.transport} · {label}
                {status?.toolCount != null && " · " + status.toolCount + " 个工具"}
              </>
            }
            action={() => editor.go({ section: "mcp", id: item.name })}
          />
        );
      })}
      <Actions
        editor={editor}
        dirty={enabled !== config.enabled}
        save={() => {
          if (!enabled && !confirm("关闭所有 MCP 连接？现有服务器配置会保留。")) return;
          editor.save(
            () => write("settings", data.revision, { changes: { tools: { mcp: { enabled } } } }, "PATCH"),
            "已更新 MCP 开关。已有会话可重载工具。",
            true,
          );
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
  const [result, show] = useState("");
  const http = form.transport === "http";
  const path = "mcp/" + encodeURIComponent(form.name);
  const dirty =
    JSON.stringify([initial, pairs(initial.headers), pairs(initial.env)]) !== JSON.stringify([form, headers, env]);
  const switched = server && form.transport !== initial.transport;
  function consent() {
    return confirm(
      "连接时会在宿主机运行以下命令，请确认来源可信。\n" +
        form.command +
        " " +
        form.args.map((a) => JSON.stringify(a)).join(" ") +
        "\n工作目录  " +
        (form.cwd || "继承服务进程目录"),
    );
  }
  function save() {
    if (switched && !confirm("切换传输方式会移除原类型专用的配置和凭据。继续？")) return;
    if (!http && form.enabled && !consent()) return;
    if (
      http &&
      server &&
      initial.headers.length &&
      initial.url !== form.url &&
      !confirm("请求头将用于新地址 " + form.url + "，确认继续？")
    )
      return;
    editor.save(
      () => {
        if (!form.name.trim()) throw new Error("请填写服务器名称。");
        const base = server ? changed(initial, form) : { ...form };
        const { name, url, command, args, cwd, headers: _, env: __, ...common } = base;
        const changes = http
          ? { ...common, url, headers: pairPatch(initial.headers, headers) }
          : { ...common, command, args, cwd, env: pairPatch(initial.env, env) };
        return write(path, revision, { changes, create: !server });
      },
      "已保存服务器，连接会在首次使用时建立。",
      true,
      { section: "mcp", id: form.name },
    );
  }
  async function inspect() {
    if (!http && !consent()) return;
    check(true);
    show("");
    try {
      const info = await requestJson<{ count: number; cached: boolean }>("/v1/console/" + path + "/check", {
        method: "POST",
      });
      show((info.cached ? "缓存结果" : "连接成功") + " · " + info.count + " 个工具");
    } catch (e) {
      show((e as Error).message);
    } finally {
      check(false);
      void refresh();
    }
  }
  return (
    <>
      <Text
        label="服务器名称"
        value={form.name}
        set={(name) => set({ ...form, name })}
        disabled={!!server}
        placeholder="小写字母、数字、连字符或下划线"
      />
      <Row label="传输方式">
        <Choice
          label="传输方式"
          options={{ http: "HTTP", stdio: "stdio" }}
          value={form.transport}
          set={(transport) => set({ ...form, transport })}
        />
      </Row>
      <Text label="用途说明" value={form.description} set={(description) => set({ ...form, description })} />
      {http ? (
        <>
          <Text
            label="服务地址"
            value={form.url}
            placeholder="https://example.com/mcp"
            set={(url) => set({ ...form, url })}
          />
          <Pairs title="请求头" rows={headers} set={editHeaders} />
        </>
      ) : (
        <>
          <Text label="命令" placeholder="npx" value={form.command} set={(command) => set({ ...form, command })} />
          <p className="text-ui text-muted-foreground">参数逐行传入，不经 shell 拆分。请用环境变量传递密钥。</p>
          <Lines title="参数" values={form.args} set={(args) => set({ ...form, args })} />
          <Text
            label="工作目录"
            placeholder="绝对路径，留空继承服务进程目录"
            value={form.cwd}
            set={(cwd) => set({ ...form, cwd })}
          />
          <Pairs title="环境变量" rows={env} set={editEnv} />
        </>
      )}
      <Toggle
        label="启用此服务器"
        hint={
          !enabled
            ? "MCP 总开关已关闭。"
            : status?.missingEnvVars?.length
              ? "缺少变量 " + status.missingEnvVars.join("、")
              : status?.error
        }
        value={form.enabled}
        set={(value) => set({ ...form, enabled: value })}
      />
      {server && (
        <div className="flex flex-wrap items-center justify-between gap-3 py-4">
          <Button
            variant="outline"
            disabled={
              !enabled || !form.enabled || !status?.enabled || !!status.missingEnvVars?.length || checking || dirty
            }
            onClick={inspect}
          >
            {checking ? "正在检查…" : "检查连接"}
          </Button>
          <Button
            variant="ghost"
            className="text-destructive"
            disabled={checking || dirty}
            onClick={() => {
              if (confirm("移除 " + form.name + " 并关闭连接？恢复时需重新输入相关凭据。"))
                editor.save(() => write(path, revision, {}, "DELETE"), "服务器已移除。", true, { section: "mcp" });
            }}
          >
            移除服务器
          </Button>
        </div>
      )}
      {result && !dirty && (
        <p role="status" className="text-ui">
          {result}
        </p>
      )}
      <Actions editor={editor} dirty={dirty} save={save} />
    </>
  );
}
