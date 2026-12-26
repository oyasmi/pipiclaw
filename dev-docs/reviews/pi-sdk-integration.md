# Pi SDK 接入与升级验证

覆盖 0.84.3 到 1.12.0 的几次升级，以及宿主补接认证的验证。部署操作、模型下架与旧网关兼容项见[升级指南](../../docs/migrations/sdk-upgrades.md)。

## 升级时查整条请求链

| 时点 | 可复用的教训 |
| --- | --- |
| 1.2.0 | Agent 内存里有全部工具，真实首轮请求仍可能没有工具。持久会话的 canonical projection 也可能把内存里裁掉的历史重新带回，导致备用请求重复用户输入。升级时检查首次及备用请求体、实际 JSONL、重启恢复和工具副作用。 |
| 1.5.0 | 原有 schema 由 `typebox` 构造，普通 JSON Schema 可以继续使用。新增复杂类型、引用或边界数字时应走实际 SDK 解析与校验。SDK 单次 append 失败回滚改变了旧断言，但多个 context edit 仍可能部分提交，宿主要保留故障隔离与重建。增量参数解析的微基准只衡量宿主解析时间。 |
| 1.5.2 | 发布包实测收紧了非有限数值校验，并修复根 `$id` 与本地 `$ref` 的组合。域内预算和数量上限仍须自行校验。升级前从 npm 产物核对模型目录和传递依赖，同步检查默认、备用、内部委派模型，以及网关空工具字段和长输出预算。 |
| 1.8.0 | `AgentSession.reload()` 在 `isStreaming` 或 `isCompacting` 时会直接拒绝，宿主资源门控须感知压缩/流式忙态并在空闲后补刷；`getProviderAuthStatus()` 对解析失败的 `!command` 存储凭据返回 `{ configured: false, source: "stored" }`，CLI 状态与登录列表须显式标注。经由 `ModelRequests` 的本地协议探针已验证 Anthropic `message-threads-2026-08-12` 的增量续接、历史压缩重置、过期 404 回退与 `cleanupSessionResources()` 隔离（真实公网 `api.anthropic.com` 仍需持有效凭据单独冒烟）。 |
| 1.9.1 | `AgentSession` 在系统提示词中新增 `<model>` 分段，但 `setModel()` 不刷新 `_baseSystemPromptOptions.model`，宿主 `before_agent_start` 返回 `forceSystemPrompt` 时须先用 `ctx.model` 同步 `event.systemPromptOptions.model`，否则 `/model` 切换与自动降级会锁死初始模型身份（已由 `test/e2e/deterministic/fallback.test.ts` A22 覆盖与变异验证）。`ModelRuntime.create()` 默认注入 Pi 自有 Google AI Ultra OAuth 客户端；Pipiclaw 默认屏蔽登录入口，仅在配置 `PIPICLAW_GOOGLE_AI_ULTRA_CLIENT_ID`/`SECRET` 时通过 `registerNativeProvider(googleAiUltraProvider(...))` 覆写启用。`/model` 与初始选择接入 `rank`/`label`，`auth login` 复用 `OAuthAuth.signedInLabel`。 |
| 1.10.0 | `AgentSession` 改为在 `before_agent_start` 与 `getSystemPromptOptions()` 前自动刷新 `_baseSystemPromptOptions.model`，因此移除 `src/agent/prompt/extension.ts` 中的 1.9.1 `ctx.model` 手动同步绕过代码，并保留 `fallback.test.ts` A22 对 `<model>` 身份切换的 E2E 回归锁定。`pi-tui` 新增 regular mode 视口外行复用与 CJK/非 ASCII `graphemesOf` 快路径；`pi-ai` 新增 `gpt-6.3-astra` 与 Qwen Token Plan 思考档位/预算修复；`codemode` 的 `reachesTools` 破坏性变更因 Pipiclaw 未启用 `codemode`/`mcp` 扩展而无影响。 |
| 1.12.0 | 生产代码零 API 破坏性变更，但 `openai.json` 移除了 `gpt-5-mini` 等 85 个旧内置模型（单测 `agent-session-tool-images.test.ts` 改为 `gpt-5.4-mini`）；`pi-coding-agent` 直接钉住 `minimatch@11.0.13` / `semver@7.8.6` 后已移除临时 `overrides`。`models.json` 新增 `type: "classifier" | "image"` 及 `*ModelOverrides`，Web Console `describe()` 主动退回文件编辑防止误覆盖。已接入 `retireModelRuntime()` 封装 `ModelRuntime.dispose()`（须注意其直接 await `credentials.settled()` 而不经过 `settleCredentialWrites()`，故 `SessionHost.disposeSession()` 仅同步触发并注册进 `credential-work.ts`，由关机 `credentials` 阶段统一等待；`retireForNewSession()` 须等 `resumeBoundaryReflect()` 完成后再退休 `modelRuntime`）、`ReadlineLoginUi` 的 `verificationUriComplete` 与 `select.default`、`resolveInitialModel()` 的 `Provider.getDefaultModelId()` 同 rank 推荐、TUI `MarkdownTheme.resolveLink` 本地文件跳转、`read` 图片结果携带文件名，以及主会话/verify 子代理的 `missingToolError` 纠错提示（`AgentSession` 构造时会覆写 `agent.missingToolError`，主会话须在 `new AgentSession()` 之后包装保留 SDK 钩子）。 |

先锁定正式发布的整组版本，分别验证干净安装、实际 provider 负载、旧会话回放、发布包和最低支持 Node。上游 CLI 工厂启用的扩展、工具与默认策略，需要确认自建会话是否真的装配。此前曾尝试 SDK 分段工具调度实验，正式交付采用官方发布包的整批策略，分段调度方案已撤销。

## 完整认证与关闭

模拟网关要求一个已在 SDK 解析出的额外请求头。原来只取 API key 的 compat 路径漏掉请求头而收到 401，完整 `ModelRuntime.streamSimple()` 路径成功。主会话、任务、内部代理、记忆和压缩现共用 `ModelRequests` 的认证解析路径。备用模型应解析自己的 key、请求头、端点与环境，预检只判断可用性。

调用者取消后，SDK 中已经开始的 OAuth 轮换可能仍在写文件。运行时跟踪被取消调用留下的工作，关闭阶段在总预算内等待。无法确认写入已停止时保留 daemon 锁，直至进程退出。测试用真实 SDK、合成网关和可控凭据轮换，核实 caller 先取消、轮换实写以及子进程锁交接顺序。将请求端口退回 key-only、或跳过关闭等待，相关断言均失败。真实 OAuth 端点仍需单独验收。

## 能力候选

- 已为主会话和内部 worker 接入稳定请求身份。`ModelRequests` 侧的 Anthropic `message-threads-2026-08-12` 增量续接、历史改写重置、服务端过期回退与资源清理已在离线协议测试中覆盖（`test/model-requests.test.ts`），公网真实端点待持凭据环境复测。空闲缓存保温需单独装配和费用证据。
- 工具按需发现与 Codemode 分别验证。优先找重声明、低频的工具和多页查询、结构化过滤的真实工作流。测试应覆盖现有直接工具、并行和 shell/skill 路径。Pi 1.9.0 已将 `codemode` 描述缩短约 2/3、`inlineBudget` 默认降至 `0` 并引入统一 `api()` 发现与大小写容错，显著缓解了首轮 schema 增量开销；这两项均为待实测的试验候选。
- MCP 值得从一个现有工具覆盖不足、可独立验收的服务开始，先明确认证、调用边界和连接生命周期。Pi 1.9.0/1.9.1 已补齐 `isMcpInputSchemaDeclarable()` 与 `StdioTransport` 进程树清理/2.5s 关闭超时，清除了长驻 daemon 接入的主要稳定性阻碍。图片生成、虚拟模型路由与分类器也各需真实工作需求及独立的成本和质量证据。

## 评估与实施出处

- 1.2.0 原型与交付见 `380337d:docs/reviews/2026-10-13-pi-1.2.0-upgrade-assessment.md`。
- 1.5.0 兼容矩阵与实施见 `e3d6321:docs/reviews/2026-11-09-pi-1.5.0-upgrade-assessment.md`。
- 在 `b66286f` 查阅 1.5.2 评估、1.x 能力复盘、会话候选和认证验收。对应文件为 `docs/reviews/2026-11-17-pi-1.5.2-upgrade-assessment.md`、`docs/reviews/2026-11-17-pi-1.x-feature-retrospective.md`、`docs/reviews/2026-11-17-pi-session-features-assessment.md`、`docs/reviews/2026-11-17-model-request-auth.md`。
