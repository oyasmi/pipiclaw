# 测试质量与成本复盘

适用于删除重叠覆盖、引入新场景或优化执行时间。现行准入规则见 [AGENTS.md](../../AGENTS.md#test-layering)，评测控制与封存流程见[评测指南](../evals.md)。

## 按需运行与复现

```sh
npm test -- test/memory-reflect.test.ts -t 'expires a lapsed probationary entry'
npm run test:e2e -- test/e2e/deterministic/webapi.test.ts -t 'W4: cancelling a queued response'
npm run test:e2e
```

确定性 e2e 按需启动。命令先构建 daemon，再执行选定的确定性用例，分别报告两段耗时。`--` 后可用文件、`文件:行号` 和 `-t` 缩小执行范围。修改跨模块接线后，按 [AGENTS.md](../../AGENTS.md#development-commands) 的要求再跑全套。

单测和 e2e 的 JSON 报告位于 `.cache/test-results/`，文件名包含进程 ID。失败摘要直接打印复跑命令。确定性夹具在失败日志中提供最近的 mock 路由和投递记录。排查成功用例的运行细节时可传 `--silent=false`。

## 按故障决定覆盖层

| 要防的回归 | 曾经容易误判的证据 | 保留的验证方式 |
| --- | --- | --- |
| 频道并发与历史串线 | 一个普通问答证明基本投递，但不触发频道重叠 | 让第一个频道的供应商请求挂起，第二个频道先进行，分别检查发送的上下文、投递和落盘 |
| 忙碌时新建会话 | 只检查命令返回确认，旧队列仍可能执行 | 在活跃步骤与旧队列存在时发送 `/new`，检查旧队列丢弃、新输入及重启后的活跃会话 |
| 崩溃时工作恢复 | 在同一进程重新初始化，旧回调、内存和文件句柄可能仍存在 | 在持久化中间点用 IPC 通知父进程后 SIGKILL，新 daemon 检查账务、消息顺序和真实供应商请求 |
| 工具权限或配置越界 | 守卫 mock 拒绝或不存在的文件自然读取失败 | 单测用真实的受限文件和哨兵验证拒绝；跨层风险检查实际供应商工具声明或真实磁盘副作用 |
| API 协议回归 | 在每项协议边界启动完整 agent，重复支付模型夹具成本 | 保留真实处理器和连接，在单测覆盖流并发上限、错误码、取消；正常 SDK、传输、运行时和投递组合由 e2e 验证 |
| 回答质量与实际副作用 | 固定人类文案，或看到结果文件便认定本轮成功 | 文案由共享结构测试覆盖。确定性 e2e 观察产物什么时候、由谁写入；评测验证内容及先后关系，并对评分器跑正、负与等价控制 |

有些看似很小的断言保护重要契约，例如 shell 转义、工具串行标记、实际落盘的会话 ID、日志的完整 JSONL 后缀。删除前应说明这一故障是否仍有覆盖。重复 fixture 可以共用，独立故障仍应各自有清楚的触发条件。

## 让测试确实经过失败路径

- 时间窗口由受控屏障驱动。并发场景等待前项实际进入，再释放后项。进程终止等待真实退出及进程组消失。持久化场景等待落盘或结算完成。
- 变异需要穿过整条保障链。测试内部代理工具越界时，两次仅放宽名单仍被后面的限制挡住。将故障注入 SDK 最终工具集后，真实供应商请求出现额外工具，断言才失败。编译错误、夹具超时和原本就会失败的前置条件单独记录。
- 长输入可以用同规模的高效夹具。把 150 条记忆批量写入，只重建一次索引，同时保留真实压缩逻辑、其边界输入和相关磁盘断言。
- 从真实入口验证接线。压缩恢复测试曾用 SDK 直调模拟 `/new`，移除运行时快照保存仍通过。改为经过公开传输入口并用独立进程退出、重启与落盘观察后，变异能检出这处缺失。
- 离线隔离持续到 shutdown。一次用例创建的目录、进程和观察句柄由该用例清理，关闭时的后台请求同样纳入未匹配请求检查。

## 历史数据及限制

10 月 13 日单元审计将 984 例降到 952 例。确定性 e2e 删除两个重复入口后，用频道并行隔离和忙碌新建会话补足缺口，仍为 55 例。10 月 30 日独立审计再净减 13 个 unit、1 个确定性 e2e、1 个离线评测工具链用例和 1 个手动 live 用例。

10 月 30 日同机、同依赖各跑三轮，单测墙钟中位数从 113.74 秒降到 105.26 秒，前后范围重叠，e2e 和 evals 中位数略升。WebSocket 单文件执行中位数从 14.21 秒降到 0.73 秒，记忆反思从 7.69 秒降到 1.51 秒。局部数据可定位 fixture 成本，全套运行时间还受构建、进程启动和机器负载影响。同套用例交错比较 `forks` 与 `threads` 也未发现稳定收益。

原始单测审计见 `83b593d:docs/reviews/2026-10-13-unit-test-pruning.md`，55 个 e2e 的逐项复核见 `b61465f:docs/reviews/2026-10-13-e2e-test-review.md`。后续测试审计和原始计时 JSON 见 `69acd35:docs/reviews/2026-10-30-test-quality-review.md`、`69acd35:docs/reviews/2026-10-30-test-quality-metrics.json`。

11 月 22 日基于 `b7322bf` 调整，单测从 1,041 减至 1,038 例，确定性 e2e 从 74 减至 71 例。单测移除两组正常阶段的重复检查，将 Bash 默认行为放到对应的期限和拦截场景。独立进程恢复、并发隔离、真实落盘和守卫覆盖仍可直接复跑。

搜索参数安全由真实 shell 单测验证，`/reload` 链路验证注册后的搜索结果和停用工具零写入。反思中的用户来源保护、试用期续期及过期由领域单测验证，e2e 检查真实请求里的记忆注入和反思审计落盘。变异验证覆盖重复注入、停用任务被创建、会话缓存键缺失、重复卡片投递、搜索地址错根、同大小工作区修改丢失、用户记忆被删、过期清理缺失及审计记录漏写。

同一工作树、Node 22.21.0 和 Vitest 5.1.0 下交错各跑三轮。提示词和手册的 14 例中位数从 3.69 秒降至 3.09 秒。全量单测从 68.47 秒降至 66.74 秒，前后范围重叠，整体提速尚无稳定证据。确定性 e2e 两次全量通过，含构建约 103–110 秒，成功报告约 140 行。

## 2026-12-02 主链路

准入仍看故障，不看覆盖率。作业进程身份、记忆反思、任务状态推导、持久投递和钉钉卡片保持现有密度，不再加行。四个外部 CLI 的进度标签各留一条（主题、截断、不泄漏正文、垃圾输入），Cursor 的旗标组合收成一张表；协议解析和会话身份仍按故障分开。

当时相对既有用例补上的三处：

| 故障 | 用例 |
| --- | --- |
| `/tasks adopt` 不改写已扣住的汇报，原频道重绑后又收到 | `desks.test.ts` ADOPT-1 |
| `task_trial` 在评测命令执行期间一直持有任务锁，暂停要等评测结束 | `optimize-trial.test.ts` |
| 外部 `exec` 启动前套上命令守卫，守卫会拒绝的角色命令不再 spawn | `subagent-external-run.test.ts` |

## 2026-12-26 测试瘦身与提速

分三批落地执行：

1. **框架与分层提速**：[vitest.config.ts](../../vitest.config.ts) 按是否使用模块 mock 或修改 `PIPICLAW_HOME` 拆分为 `unit-fast`（`isolate: false`）与 `unit-isolated`（`isolate: true`），默认注入 `PI_OFFLINE=1`；`tsconfig.json` / `tsconfig.build.json` 开启增量构建缓存；Playwright 浏览器测试合并并拆出为 `npm run test:e2e:browser`；`scripts/test-e2e.mjs` 动态并发与 `--isolate=false`；补充 `shutdownTimeouts` / `stopForceEndGraceMs` 测试收尾参数。
2. **精简与合并**：删除低价值/重复/上游 SDK/白盒测试并合并小文件（新增 `test/memory-pure.test.ts`、`test/task-contract.test.ts`、`test/subagent-git-workspace.test.ts`、`test/channel-addressing.test.ts`、`test/runtime-lifecycle.test.ts`、`test/session-control.test.ts`、`test/shared-utils.test.ts`、`test/turn-core.test.ts` 等），同时清理了仅服务于已删白盒测试的 `src/security/command-guard.ts` 与 `src/security/shell-parse.ts` 死代码，并修复 `knip.json` 对 `web/**` 的误扫。
3. **慢用例与缺陷修复**：修复 `src/webapi/store.ts` `readResponses` 的 O(N²) 行扫描、`test/read.test.ts` 6 MiB 假 PNG 无法触发 20 MiB 预读上限的问题、`test/subagent-restart-adoption.test.ts` 缺少 `adoptedCheckIntervalMs`、`test/doctor.test.ts` 宿主 `$PATH` 泄漏、`test/subagent-phase1.test.ts` 模型优先级同值断言及 `/tmp` 目录泄漏；为 `test/file-lock.test.ts` 引入常驻 `--server` 锁进程，并用可控屏障、POSIX shell 与轻量阈值替身替换慢睡眠与大夹具（`job-manager`、`optimize-trial`、`bash`、`edit`、`webapi-security`、`memory-reflect`、`desk-registry`、`task-lane`、`host-process` 等）。

| 套件 | 调整前（文件 / 用例 / 耗时） | 调整后（文件 / 用例 / 耗时） |
| --- | --- | --- |
| `npm test`（单测） | 177 / 1,200 / 77.3s | 132 / 1,146 / 20.88s（约 3.70×） |
| `npm run test:e2e`（确定性） | 43 / 101 / 138.6s（不含构建） | 36 / 87 / 45.41s（不含构建，约 3.05×；构建 10.2s） |
| `npm run test:e2e:browser`（浏览器） | 混在确定性 e2e 内 | 1 / 2 / 11.70s（构建 5.5s） |
| `npm run typecheck` | 14.2s | 增量热缓存 ~6.6s（无改动 ~4.0s） |
| `npm run test:web` | 3 / 18 / 2.02s | 2 / 15 / 3.60s |
| `npm run test:evals` | 6 / 115 / 26.0s（含构建） | 5 / 114 / 27.77s（测试阶段；含构建 41.7s） |

其余检查：`npm run lint`（710 文件）、`npm run arch`（`0/0/0`）、`npm run deadcode`（0 问题）全部通过。
