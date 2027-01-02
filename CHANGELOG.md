# Changelog

Note: keep this file in sync with `CHANGELOG.zh-CN.md`.

## [Unreleased]

## [0.9.9-beta.3] - 2027-01-02

Consolidates the `0.9.9` beta series since `0.9.8` together with `1.0` GA readiness improvements across Day-1 onboarding, multi-channel UX bug fixes, runtime/workbench performance, observability, and public contract cleanup.

### Breaking / Upgrade Notes

- **Minimum Node.js requirement raised to `>= 24.16.0`.** The runtime and toolchain now require Node.js `>= 24.16.0`. Upgrade your host Node.js installation before updating.
- **Purified `src/index.ts` public embedding surface and removed experimental `repair` bypass.** Dropped legacy single-channel `DingTalkEvent`, `DingTalkHandler`, `DingTalkBot`, and `DingTalkConfig` exports from `src/index.ts` in favor of transport-neutral `Transport`, `ChannelEvent`, and `Ingress` contracts, and removed the experimental Linux-`bwrap`/single-file `repair` task bypass from the core task lane and event parser.

### Added

- **Out-of-the-box local Web Workbench, default auto-title, and `pipiclaw start` TTY onboarding.** Fresh `~/.pipiclaw/config.jsonc` templates now enable the local loopback Web Workbench by default (`channels.webapi.tcp: "127.0.0.1:8787"`, `channels.web.enabled: true`) with `channels.web.autoTitle` defaulting to `true` (hot-reloaded without restart); running `pipiclaw start` in an interactive terminal on first setup now prints bootstrap summaries, guides model credential onboarding, and displays the Web Workbench URL.
- **Web Workbench coding ergonomics, PWA, FTS5 history search, and lightweight asset actions.** Added inline chat `edit` diffs, read-only workspace file tree and live Git changes tabs, `@file` mention chips, conversation fork and in-place user rewind, `⌘/Ctrl+K` command palette, click-to-render Mermaid diagrams, zero-chat private secret entry (`request_private_input`), deep URL routing, and installable PWA support. Added SQLite FTS5 full-text conversation/archived-task search, conversation list pagination, memory create/edit/promote and failed-reflection retry actions, one-click manual event test triggers, `compete` candidate separation with quick-pick actions, an `evolve` living-assets tab, and a Sub-Agent roles & external CLI health directory.
- **Observability dashboard, Web Doctor health check, and Exa/PDF web tools.** Added a context-window fill bar, per-kind/per-model usage breakdowns, and honest unknown-cost notices for unpriced external CLIs in the Context & Usage inspector, per-tool duration and per-turn usage badges in chat, live fallback-model and auto-compaction indicators, an in-app `Doctor` health report, instance-wide active session reload, hot-reloadable `logging.level` with `info`-level turn latency breakdowns, plus Exa web search, multi-provider extraction fallback, and PDF text extraction.

### Changed

- **Non-blocking `@file` indexing, fast single-file Git diffs, and lower runtime overhead.** Made Web Workbench `@file` indexing and directory tree listing time-sliced and skipped redundant `realpath` calls on regular files; added a fast single-file `git diff` path and capped untracked file probes before reading; cached bundled read-only playbooks in memory and `SOUL.md`/`AGENTS.md` by file stamp, removed duplicate synchronous skill file reads, deduplicated unchanged per-turn `<task_agenda>` blocks, throttled idle FTS5 directory scans with pre-redaction length caps, and isolated relative-time ticks in `MessageTimeline` to preserve `React.memo` stability.
- **Hardened multi-tier auto-compaction, language-matched reflection, and leaner artifact retention.** Strengthened multi-tier urgent context recovery (with wider Tier-1 tool-result pruning headroom and last-resort zero-keep fallback), instructed background memory reflection to match the conversation's primary human language, lowered 24-hour settled `events.jsonl` pruning from 50 MiB to 5 MiB, and slimmed `runtime-cleanup.md`.
- **Documentation alignment, retired specs cleanup, and cross-platform CI gates.** Retired expired specs `080`–`085` after absorbing durable contracts into `dev-docs/architecture.md` and `AGENTS.md`, added a macOS `launchd` service template and `systemd` `PATH` guidance, added cross-platform Playwright Chromium discovery, and expanded CI with `playbooks:measure`, deterministic `test:e2e`, `test:e2e:browser`, and a `macos-latest` smoke job.

### Fixed

- **Web Workbench streaming auto-scroll, busy slash commands, synthetic wake control, and deep-link routing.** Fixed `ResizeObserver` observing only the outer fixed-height viewport instead of the inner content container during streaming replies; routed available-while-busy slash commands (`/status`, `/tasks`, `/new`, etc.) directly to immediate control execution instead of sending `response.steer` into the active LLM turn; made synthetic background wake turns cancelable/steerable in Web Console with draft rollback on steer errors and live streaming on `private_input` wakes; and fixed SPA refresh `404`s on dotted task IDs (e.g. `/tasks/release-1.0`) as well as Service Worker asset resolution on deep-link offline fallbacks.
- **Client capability isolation, macOS daemon lock drift, retained worktree GC, and DingTalk resilience.** Isolated Web Console vs. TUI client sessions so daemon-backed `pipiclaw tui` is never deadlocked by Web-only `request_private_input` or mislabeled in channel descriptions (and accurately labeled shared embedded TUI runtimes); verified process command lines before reclaiming locks on `lstart` wall-clock drift >5s after macOS sleep/wake; enforced `assertSettingsAccess` when mutating desk `cwd`; preserved `RunRecord` entries during 30-day GC whenever unmerged/dirty managed worktrees are retained; unblocked the 90s DingTalk half-dead stream watchdog during long turns and auto-split oversized (>14 KB) Markdown replies cleanly across code fences; and fixed `pipiclaw webapi --help` exit codes and extra-argument validation.

## [0.9.8] - 2026-12-26

Stable release of the 0.9.8 beta series. The summary below describes the final behavior relative to 0.9.7 (including unified `config.jsonc`, reactive background orchestration, inbound triggers, daemon-wide MCP, the Web Workbench & Settings Center, Pi SDK 1.12.0, and GA hardening); the beta entries retain the detailed history.

### Breaking / Upgrade Notes

- **Unified `config.jsonc` and separate `state/webapi/keys.json`.** Consolidated `channel.json`, `settings.json`, `tools.json`, and `security.json` into a single `~/.pipiclaw/config.jsonc` with 7 flat sections (`model`, `channels` (`dingtalk`, `webapi`, `web`), `tools`, `security`, `delegation`, `memoryMaintenance`, `logging`; native JSONC comments and trailing commas) and moved Web API bearer key hashes to `state/webapi/keys.json` (`0600`, hot-reloaded without touching `config.jsonc`). Unmigrated legacy homes lacking `config.jsonc` are cleanly refused at startup; follow the **[Agent-Oriented Config Migration Guide](docs/migrations/config-jsonc-agent-guide.md)** to back up, map fields, and verify with `pipiclaw doctor`.
- **Slimmed config schemas, strict fail-closed DingTalk allow-lists, and updated runtime defaults.** Removed retired/low-value tuning keys (`compaction`/`retry` are always-on constants; `tui.responseMode` moved to `pipiclaw tui --final` / `Ctrl-O`; removed `dingtalk.responseMode`, `dingtalk.groupResponseMode`, `dingtalk.stateDir`, `dingtalk.cardAutoLayout`, `tools.bashInterceptor`, `subagentInline`, `rtk`, web timeout/size/result knobs, and security `resolveSymlinks`/`blockObfuscation`/`maxRedirects`/`audit.logFile`) and normalized `channels.dingtalk.busyMessageDefault` to `"steer" | "followup"`. Both `channels.dingtalk.allowFrom` and `allowFromGroup` are now strictly fail-closed (`[]` denies all; explicit `["*"]` is required for wildcard access; startup rejects configs where both are empty/omitted or contain `your-*` placeholders, whitespace-only entries, or `dingtalk:` prefixes). Web tools are enabled by default (`tools.web.enabled: true`) and inherit `PIPICLAW_PROXY` (use `tools.web.proxy: "direct"` to bypass); default tools for internal sub-agents without an explicit `tools:` field narrowed to shell-free `["read", "grep", "glob"]`; the security audit log moved permanently to `state/logs/security.jsonl` (10 MiB × 5 rotation, `0600`); and `command-guard` shifted to a fail-open default-allow blacklist covering catastrophic erasure, power/PID 1 kills, system account/setuid changes, reverse shells, obfuscated decode-to-shell pipes, and privileged container escapes while allowing normal scripting and personal ops tools.
- **Review `--all-desks` keys and loopback auto-auth on upgrade.** Existing and new `--all-desks` (`*`) keys can now manage global configuration and credentials via the Web Workbench, including `stdio` MCP commands that execute as the host account — use [desk-scoped keys](docs/webapi.md) for scripts and shared access. Direct local loopback TCP requests (`127.0.0.1`, `localhost`, `[::1]` with matching loopback `Host`, zero proxy forwarding headers, and same-origin checks) now authenticate automatically as the local principal without requiring a key (explicit `Authorization` headers and session cookies still take precedence and fail closed).
- **Pi SDK `1.8.0` → `1.12.0` upgrade and retired model cleanup.** Upgraded all direct `@earendil-works/pi-*` dependencies together to `1.12.0` (adding `@earendil-works/pi-mcp@1.12.0`). Audit `config.jsonc`, `models.json`, and `workspace/sub-agents/*.md` for removed built-in models (e.g., `radius/balanced`, `openai`/`azure` `gpt-5*`/`o3`/`o3-pro`, unprefixed legacy `amazon-bedrock` IDs, `cloudflare-ai-gateway` `claude-sonnet-4-5`/`gpt-5*`, and retired `zai`/`together`/`openrouter` entries) and ensure env interpolation in `models.json` / `auth.json` uses `$ENV_VAR` or `${ENV_VAR}`. See the [SDK upgrade notes](docs/migrations/sdk-upgrades.md).

### Added

- **Built-in Web Workbench (`channels.web`) — Dual-Primary-Channel Control Tower & Settings Center.** Added `channels.web` (reusing `channels.webapi` TCP/TLS listeners) serving a React 19 + Vite + Tailwind CSS + shadcn/ui SPA (`dist/web-ui/`) with macOS-inspired light/dark themes, responsive mobile layout, authority-scoped `HttpOnly` signed session cookies with instant revocation, `--all-desks` keys, `WebApiTransport.sendMedia`, and `pathGuard`-protected `/raw/` Markdown/file serving. Shipped a 6-view zero-LLM control tower with 250ms-debounced global SSE updates: multi-thread chat (upward pagination, merged reasoning/tool groups, image attachments, composer model/thinking controls); **Tasks** 30-second decision area (`task_ask` replies, budget resume, adopt), read-only managed worktree Git Diff viewer (Unified & Side-by-Side, `--no-optional-locks`, `pathGuard` on untracked files, cleaned-worktree fallback), pure SVG `optimize` score curves, and `compete` comparisons; **Runs & Jobs** live log viewer (rendered/raw toggle) with steer/cancel and zero `modelCursor` mutation; **Desk Assets Hub** (Memory tombstone/browse, Journals, Events & redacted Triggers, Skills & zero-network MCP); multi-tab **Right Inspector** dock; and **[Web Settings](docs/configuration.md)** (Instance Status overview, Model preferences, Built-in & Custom Providers, Web Search, HTTP & stdio MCP servers, DingTalk, and General options — revision-checked, comment-preserving, and secret-redacted).
- **Reactive background orchestration, mid-turn wake injection, and live-steerable / forkable sub-agents.** Added `HostExecutor.spawnManaged` (detached direct spill-file fd without `SIGPIPE`) and `LiveProcessRegistry` for millisecond exit settlement, foreground-to-async promotion (`bash` 120s default with `promoteOnTimeout`, 3,600s async, `MAX_RUNNING_JOBS = 10` shared across async and promotable jobs), incremental `modelCursor` reads (`job op=output` with non-blocking delta, optional `wait`/`timeout`, user-steer early wait exit, and pending wake withdrawal), single-owner pickup acknowledgement, and cross-restart job adoption. Added `WakeInjector` (80ms per-channel coalescing, atomic claim/requeue, SDK `message_start` consumption tracking, strict separation of human steers vs. internal wakes, and `turn_end` queue awareness), Web API `ConversationStreamHub` with `GET /v1/conversations/:id/events` SSE (`after` replay) and WebSocket `conversation.subscribe`/`unsubscribe`, and awaited streaming wakes across DingTalk DMs and Web API. Persisted internal sub-agent transcripts (`<artifactDir>/session.jsonl`), unified `subagent_run op=follow_up` under per-run locks (running → live in-place steer; terminal → cold resume under a new `runId`), added role-isolated `fork: true` with completed-turn boundary trimming, reduced sync grace to 2s (0ms for parallel batches ≥ 2), added internal `report_parent` (quiet by default, piggybacked onto completion), and surfaced a read-only channel-isolated background activity view in `/status`.
- **Inbound event triggers (`type: "trigger"`) and daemon-wide lightweight MCP client (`src/mcp/`).** Added `type: "trigger"` events with `TriggerService`, persistent per-desk dedupe/cooldown (`state/events/trigger-dedupe/`), `<trigger_payload untrusted="true">` inbox drops, zero-LLM `preAction` filtering, zero-delay `resolveTrigger()` fingerprinting, awaited wake presentation, and `POST /v1/triggers/:desk/:name` (256 KiB raw Buffer parser, local Unix socket bypass, TCP Bearer/`allowedDesks`, and raw-body `timingSafeEqual` HMAC-SHA256 verification), plus active trigger summaries in `/status` and reachable endpoints in `event_manage` ([events guide](docs/events-and-tasks.md)). Added L5 `src/mcp/` wrapping `@earendil-works/pi-mcp` with a lazy singleton connection pool, `tools.mcp` config SSOT (`$ENV_VAR` expansion), incremental `/reload`, bounded shutdown `closeAll(3000)`, fixed dual proxy tools (`mcp_discover` + `mcp_call`, local schema pre-validation, spill/image artifacts in `inbox/mcp/`, catalog-only prompt section preserving KV cache), and read-only `/mcp` ([tools guide](docs/tools.md)).
- **TypeBox config schema SSOT, comment-preserving JSONC patching, and `pipiclaw doctor`.** Added `src/config/schema.ts` as the single source of truth generating `schemas/config.schema.json` (bundled in the npm package, synced to `state/config.schema.json` on startup, and drift-checked by `npm run arch`); `pipiclaw auth login`, `/model --default`, `/thinking --default`, and Web Settings patch `config.jsonc` in place via `jsonc-parser` without losing comments. Added read-only offline `pipiclaw doctor [--json]` checking Node.js, config/permissions, credentials, proxy/web search, channels/Web Console, MCP servers, security boundaries, external CLIs, and daemon lock/logs, and surfaced config diagnostics in `pipiclaw start` and `/reload`.
- **Built-in scout roles (`scout` / `web-scout`), `pi-cli` external harness, and sub-agent onboarding CLI.** Shipped built-in shell-free `scout` and `web-scout` roles (overrideable or disableable via `workspace/sub-agents/<name>.md`; `web-scout` auto-hides when `tools.web.enabled: false`; removed redundant `pi-scout` example template), added `pipiclaw subagents list|init [names...] [--all-detected] [--force]`, and added 2nd-provider `model.fallback` setup prompts in `pipiclaw auth login`. Added the `pi-cli` external harness targeting `@earendil-works/pi-coding-agent --mode json` (`pi-main`/`pi-review` templates, `--append-system-prompt`, `--session` verification, `agent_settled` + `stopReason` completion evidence, mid-stream salvage, and 5-bucket usage/cost accounting), and backfilled runtime-resolved model IDs across `claude-code`, `cursor-cli`, `antigravity-cli`, and `pi-cli` ([sub-agents guide](docs/sub-agents.md)).
- **DingTalk trusted group allow-list (`allowFromGroup`), emoji reaction acknowledgement, and unattended single-file regression repair.** Added `channels.dingtalk.allowFromGroup` for native group `conversationId`s (`cid...`) with DM vs. two-layer group authorization and enriched `dingtalk.message.unauthorized` logs (`messageType`, `conversationId`, `conversationTitle`); added `ReactionController` (`src/dingtalk/reactions.ts`) attaching `🤔思考中` via `/v1.0/robot/emotion/reply` on authorized inbound messages and recalling it cleanly on turn completion, `[SILENT]`, cancellation, drop, steer settlement, or shutdown (per-`msgId` serialization and per-conversation-kind `403` circuit breaking); and added unattended single-file regression repair (`examples/repair/report.mjs`, `tasks/repair*.ts`, `runtime/task-repair.ts`) executing isolated read-only checks against fixed Git commits with holdout verification, archive digest checks, and crash-safe budget stops.
- **Automated architecture, doc-link, playbook, and comment-hygiene gates.** Extended `scripts/check-architecture.mjs` with living-doc `.ts`/`.mjs` and relative Markdown link validation (R5), 20 KiB `AGENTS.md` budget enforcement (R6), `src/` comment hygiene rejecting orphan spec/review tags (R7), and `schemas/config.schema.json` freshness checks (R8); extended `test/playbooks.test.ts` to reconcile `task-modes` and reject unknown slash commands in `src/playbooks/*.md`.

### Changed

- **DingTalk progress UX overhaul and self-hosted Stream client.** Removed eager DM waiting cards and legacy append/fold card streaming; group chats never open progress cards, while DMs open rolling cards lazily after 1.2s of tool/work activity or 4.5s of sustained thinking (`reasoning.delta`), streaming bounded snapshots (header + 5 activities + latest thinking line, ≤ 1 KiB) strictly via `isFull: true` frames and delivering all final replies and errors as plain Markdown messages (with auto-`@mentions` in groups). Removed the third-party `dingtalk-stream` dependency and self-hosted the Stream protocol over the shared `axios` client and `ws` (CALLBACK-only ROBOT subscription, `AbortSignal`-bounded gateway handshake, single-pass frame dispatch, stale-socket isolation, and unified HTTP error formatting).
- **Pi SDK `1.12.0` adoption, lifecycle disposal, TUI clickable file links, and actionable tool hints.** Adopted Pi `1.9.x`–`1.12.0` features across runtime, CLI, and TUI: added `claude-opus-5-6`, `claude-sonnet-5-6`, `gemini-helium`, `gpt-6.3-astra`, Claude 5.6 strict-tool downgrade/retry, Gemini unversioned compat fixes, Qwen Token Plan thinking fixes, Google AI Ultra OAuth env credentials (`PIPICLAW_GOOGLE_AI_ULTRA_CLIENT_ID`/`SECRET`), and `pi-tui` adaptive throttling / CJK fast paths. Wired `retireModelRuntime()` (`ModelRuntime.dispose()`) across sessions, one-shot runtimes, and detached maintenance while preserving shutdown credential phases and `/new` boundary reflection; aligned model selection and login defaults with `Provider.getDefaultModelId()` and lowest-`rank` disambiguation; updated `ReadlineLoginUi` for `verificationUriComplete` and `Prompt.default`; enabled clickable local file links in `pipiclaw tui` (`MarkdownTheme.resolveLink`, tracking `/desk` switches); added actionable `missingToolError` hints for direct MCP server/tool calls and write/edit attempts inside verify-mode internal sub-agents; and included file paths in `read` image result captions.
- **Concurrent batched tool calls and slimmed tool schemas.** Dropped `executionMode: "sequential"` from `bash`, `edit`, and `write` and added a per-tool-set FIFO access gate (`tools/access-gate.ts`) so independent read/search/`bash` calls run concurrently while keeping `edit`/`write` exclusive and ordered against surrounding file operations. Trimmed verbose tool descriptions (−469u on the full chat tool set) to preserve headroom under `TOOL_SCHEMA_TARGET_UNITS = 3,000`, omitted repeated unchanged `<runtime_turn_context>`, and cached empty `tasks/` mtimes.
- **Out-of-the-box defaults, proxy coexistence, and leaner dependencies.** Rewrote initial workspace templates (`SOUL.md`, `AGENTS.md`, `MEMORY.md`, `ENVIRONMENT.md`) in concise Chinese with untouched-template skipping; auto-upgraded web search by env priority (`PARALLEL_API_KEY` > `TAVILY_API_KEY` > `JINA_API_KEY` > `duckduckgo`) with automatic `duckduckgo` fallback; added proxy/fake-IP coexistence to `networkGuard`; enabled `"$ENV_VAR"` / `"${ENV_VAR}"` interpolation for DingTalk and web search credentials; dropped legacy `ANTHROPIC_API_KEY` special-casing; and added user-language matching to identity guidance. Replaced `jsdom` with `linkedom` (with fragment wrapping, `baseURI`/`documentURI` injection, and fallback title preservation), deduplicated `openai` (`7.59.0`) and `http(s)-proxy-agent` (`9.1.0`) with `@earendil-works/pi-ai`, dropped `proxy-from-env` and unused web deps, and maintained 0 `npm audit` advisories.
- **Documentation reframing, spec retention policy, and eval alignment.** Reframed `README.md`, `README.en.md`, and `docs/` around the Web Workbench + DingTalk dual-primary-channel experience, reorganized configuration guides by task priority with a reload/restart matrix, trimmed `AGENTS.md` within its 20 KiB budget, adopted a 7-day post-landing retention window for `dev-docs/specs/`, cleaned stale/archaeological `src/` comments, and expanded behavioral evals (`T-monitor-01`, `D-correct-01`, `I-revise-01`, `E-trigger-01`, `M-mcp-01`) with offline oracle controls.

### Fixed

- **Web Workbench & Console security, SSE isolation, and live QA defects.** Blocked internal desk/conversation paths and `.env*` secrets in raw file previews and untracked worktree diffs; restricted wildcard CORS to OpenAI API routes; enforced CSRF on logout, loopback `Host` port checks, `onBadUrl` error envelopes, and security headers on JSON/SSE; normalized `:desk` validation; unified TCP trigger `401` responses against existence/auth-mode enumeration; isolated `conversation.updated` SSE broadcasts by owner; guarded Web Console provider forms against non-chat `models.json` entries and `*ModelOverrides`; and formatted MCP errors safely from structured metadata without leaking response bodies or credentials. Moved Vite output to `dist/web-ui/` (preventing deletion of compiled `dist/web/config.js`), fixed React hook-order boot crashes (adding a Chinese `ErrorBoundary`), fixed new-session `ensureSessionReady()` crashes and post-delete `/runtime` 404s, persisted Web API `input_image` attachments with reloadable URLs, fixed multi-repo cleaned worktree diff resolution (`core.quotepath=false`), isolated split-diff panes, cleared stale inspector context on empty desk switches, replaced native browser form controls/confirms with Radix primitives, raised dark-mode WCAG AA contrast, fixed CJK bold Markdown / GFM checklists, and polished mobile layouts and Chinese UI copy.
- **Runtime startup/shutdown durability, reload races, and orchestration consistency.** Gated durable dispatch on transport readiness, drained `TaskLane` scans on shutdown, recovered stale orchestration dispatches immediately after acquiring `daemon.lock` before restoring producers/transports, persisted Web API proactive pushes atomically before returning success (with streaming JSONL recovery and release of non-replayable event buffers), preserved initial `LiveResponse` events across `ConversationStreamHub` fan-out, and broadcast `push()` snapshots only on first durable commit. Activated newly added tools on a single `/reload` after `session.reload()` rebuilds the SDK tool registry; released runner turn ownership and flushed accounting before notifying transport finish to eliminate post-response busy races; unified live/replay terminal events; fixed `DeskJobManager` pending-completion spin; validated external delegation options before acquiring workspace leases; and closed the teardown-to-settle `follow_up` race.
- **Configuration, security guards, image validation, and log redaction.** Fixed `web_fetch` image ceilings being clipped by text `maxResponseBytes`, enforced `networkGuard` on `web_fetch` per-desk cache hits (`url` and `finalUrl`), respected top-level `security.enabled: false` in `networkGuard`, skipped untouched `workspace/MEMORY.md` templates, validated image magic bytes at Web API ingress and in `read`, returned clean `400`/`404` responses for non-key interactive providers and unconfigured credential deletions, warned on `pathGuard` glob wildcards, dropped exact denied counts from `glob` output, defaulted bare `/memory` to status, and answered idle stateless built-in commands without spawning a runner. Required `PIPICLAW_DEBUG=1` for `last_prompt.json` (`0600` atomic writes), stripped raw tool args/results, thinking, answers, and warn previews from runtime logs, extended redaction to prefixed env keys and URL query parameters, and fixed run-queue error attribution (`agent.turn.attempt_failed` vs. terminal `agent.turn.failed`).
- **External harness parsing, usage accounting, and task scan isolation.** Switched external harness log parsing (`events.jsonl`/`stderr.log`) to O(1) streaming chunk reads, persisted `resumable=false` to reject invalid `follow_up` attempts, unified `verifyResumedSession()` across all five structured resumable harnesses, preferred Linux monotonic `/proc/<pid>/stat` start ticks, classified network errors (`EHOSTUNREACH`, `ENETUNREACH`, `ETIMEDOUT`, `EAI_AGAIN`) as `transient_upstream`, checked `X_OK` during external role discovery, locked `SENSITIVE_ENV_VAR_NAMES` against `@earendil-works/pi-ai`, and pruned oversized settled `events.jsonl` (> 50 MiB, ≥ 24h) during GC. Added cross-month deduplicated `UsageLedger.recordStrict`, isolated per-desk read failures in `TaskLane` with backoff, eliminated redundant task-log reads in `reconcileTaskState` / `TaskLane.maintain`, and removed dead code.

## [0.9.8-beta.2] - 2026-12-24

### Breaking / Upgrade Notes

- **Unified `config.jsonc` and separate `state/webapi/keys.json`.** Consolidated `channel.json`, `settings.json`, `tools.json`, and `security.json` into a single `~/.pipiclaw/config.jsonc` with 7 flat sections (`model`, `channels`, `tools`, `security`, `delegation`, `memoryMaintenance`, `logging`, with native JSONC comments and trailing commas) and moved Web API bearer key hashes to `state/webapi/keys.json` (`0600`, hot-reloaded without rewriting `config.jsonc`). Startup cleanly refuses unmigrated legacy homes that lack `config.jsonc`; follow the **[Agent-Oriented Config Migration Guide](docs/migrations/config-jsonc-agent-guide.md)** (ready to hand directly to your AI coding agent) to back up, map fields, and verify with `pipiclaw doctor`.
- **Slimmed config schemas and updated defaults.** Removed low-value and legacy tuning keys (`compaction`/`retry` are always-on constants; `tui.responseMode` moved to `pipiclaw tui --final` / `Ctrl-O`; dropped `tools.bashInterceptor`, `subagentInline`, `rtk`, web timeout/size knobs, security `resolveSymlinks`/`blockObfuscation`/`maxRedirects`/`audit.logFile`, and DingTalk `stateDir`/`cardAutoLayout`), normalized `dingtalk.busyMessageDefault` to `"steer" | "followup"`, enabled web tools by default (`tools.web.enabled: true`), routed web tools through `PIPICLAW_PROXY` (use `tools.web.proxy: "direct"` to explicitly bypass), narrowed default tools for internal sub-agents without an explicit `tools:` field to shell-free `["read", "grep", "glob"]`, and moved the security audit log to `state/logs/security.jsonl` (10 MiB × 5 rotation, `0600`).

### Added

- **TypeBox schema SSOT, offline IDE autocomplete, comment-preserving JSONC patching, and `pipiclaw doctor`.** Added `src/config/schema.ts` as the single source of truth generating `schemas/config.schema.json` (synced to `state/config.schema.json` on startup and drift-checked by `npm run arch`); `pipiclaw auth login`, `/model --default`, and `/thinking --default` patch `config.jsonc` in place via `jsonc-parser` without losing comments; added read-only offline `pipiclaw doctor [--json]` covering Node, config/permissions, credentials, proxy/web search, channels/security, external CLIs, and daemon lock/logs.
- **Built-in read-only scout roles (`scout` / `web-scout`) and external CLI onboarding.** Shipped built-in shell-free `scout` and `web-scout` roles (overrideable or disableable via `workspace/sub-agents/<name>.md`; `web-scout` hides automatically when `tools.web.enabled: false`); added `pipiclaw subagents list|init [names...] [--all-detected] [--force]`, 2nd-provider `model.fallback` onboarding in `pipiclaw auth login`, and surfaced config diagnostics in `pipiclaw start` and `/reload`.
- **`pi-cli` external sub-agent harness and unattended task regression repair.** Added the `pi-cli` external harness targeting `@earendil-works/pi-coding-agent` JSON mode with `pi-main` / `pi-review` role templates, backfilled runtime-resolved external model IDs for accurate usage attribution, and added unattended single-file regression repair for long-horizon tasks.

### Changed

- **Out-of-the-box defaults and ergonomics.** Rewrote initial workspace templates (`SOUL.md`, `AGENTS.md`, `MEMORY.md`, `ENVIRONMENT.md`) in concise Chinese with untouched-template skipping; auto-upgraded web search by env priority (`PARALLEL_API_KEY` > `TAVILY_API_KEY` > `JINA_API_KEY` > `duckduckgo`) with automatic `duckduckgo` fallback; added proxy/fake-IP coexistence to `networkGuard` (skipping local DNS over explicit proxies while still blocking protocols, `localhost`, metadata hosts, and literal private IPs); enabled `"$ENV_VAR"` / `"${ENV_VAR}"` interpolation for DingTalk credentials and web search API keys; dropped legacy `ANTHROPIC_API_KEY` special-casing and added user-language matching to identity guidance.
- **Pi SDK `1.10.0` upgrade, concurrent batched tool calls, and reorganized docs.** Upgraded all four `@earendil-works/pi-*` dependencies to `1.10.0` and removed the 1.9.1 prompt workaround; added a FIFO access gate (`tools/access-gate.ts`) so independent read/search/bash tool calls run concurrently while keeping `edit`/`write` exclusive and ordered; reorganized configuration guides by task priority and added the agent-oriented migration guide.

### Fixed

- **Resolved configuration defects and contradictions.** Fixed `web_fetch` image download ceilings being capped by text `maxResponseBytes`, top-level `security.enabled: false` leaving `networkGuard` active, untouched `workspace/MEMORY.md` templates not being skipped, and `tools.web.enable` / unknown-key diagnostics.
- **Hardened runtime durability, log redaction, external harness parsing, and usage accounting.** Gated durable dispatch on transport readiness, drained `TaskLane` scans on shutdown, persisted Web API proactive pushes atomically with streaming JSONL recovery, tightened debug/log redaction (`PIPICLAW_DEBUG=1`), deduplicated cross-month usage via `UsageLedger.recordStrict`, and switched external harness log parsing to O(1) streaming with Linux monotonic `/proc/<pid>/stat` start ticks and unified `follow_up` session verification.

## [0.9.8-beta.1] - 2026-12-13

### Added

- **Trusted DingTalk group allow-list (`allowFromGroup`) and enriched rejection logs.** Added optional `dingtalk.allowFromGroup` in `channel.json` (initialized to `[]`) for native group `conversationId`s (`cid...`). DMs authorize solely via `allowFrom`, while group chats authorize when either the sender matches `allowFrom` or the group matches `allowFromGroup`; `dingtalk.message.unauthorized` logs now record `messageType` (`dm`/`group`) plus group `conversationId` and `conversationTitle` for easy onboarding.
- **DingTalk emoji reaction acknowledgement (`ReactionController`).** Attached a `🤔思考中` reaction via `/v1.0/robot/emotion/reply` upon receiving authorized inbound messages and recalled it automatically on turn completion, `[SILENT]`, cancellation, queue drop, steer settlement, or graceful shutdown, with per-`msgId` serialization and per-conversation-kind `403` circuit breaking.
- **Doc-link, `AGENTS.md` size, playbook-command, and comment-hygiene checks.** Extended `scripts/check-architecture.mjs` to validate `.ts`/`.mjs` references and relative Markdown links across living docs, enforce the 20 KiB `AGENTS.md` budget, and reject orphan spec/review tags in `src/` comments; extended `test/playbooks.test.ts` to reconcile `task-modes` and reject unknown slash commands inside `src/playbooks/*.md`.

### Changed

- **Strict fail-closed DingTalk allow-list semantics.** Both `allowFrom` and `allowFromGroup` now use `[]` = deny all and `["*"]` = allow all (empty `senderId`/`conversationId` frames never match `"*"`). Startup rejects configs where both lists are empty/omitted, contain `your-*` placeholders, contain whitespace-only entries, or include `dingtalk:dm:` / `dingtalk:group:` channel prefixes.
- **DingTalk progress UX overhaul: emoji reactions + lazy rolling pure-full cards.** Removed eager DM waiting cards, `dingtalk.responseMode`, and `dingtalk.groupResponseMode` (`src/dingtalk/response-mode.ts`). Group chats never open AI progress cards; DMs open rolling progress cards lazily after 1.2s of tool/work activity or 4.5s of sustained thinking (`reasoning.delta`), streaming bounded snapshots (header + 5 activities + latest thinking line, ≤ 1 KiB) strictly via `isFull: true` frames and delivering all final replies and errors as plain Markdown messages.
- **Pi SDK 1.9.1 upgrade and default model ranking.** Upgraded all four direct `@earendil-works/pi-*` dependencies to `1.9.1`, adapted prompt `<model>` footer handling and Google AI Ultra OAuth credentials (`PIPICLAW_GOOGLE_AI_ULTRA_CLIENT_ID` / `PIPICLAW_GOOGLE_AI_ULTRA_CLIENT_SECRET`), and aligned default model / `/model` disambiguation with lowest-`rank` selection. See the [upgrade notes](docs/migrations/sdk-upgrades.md).
- **Documentation reconciliation and comment cleanup.** Trimmed `AGENTS.md` within budget, reconciled factual drift across `docs/`, `src/playbooks/`, and `dev-docs/architecture.md`, adopted a 7-day post-landing retention window for `dev-docs/specs/`, and fixed stale or archaeological source comments.

## [0.9.7] - 2026-12-11

Stable release of the 0.9.7 beta series. The summary below describes the final behavior relative to 0.9.6 (including post-beta.2 terminal console polish and GA hardening); the beta entries retain the detailed history.

### Added

- **Built-in daemon lifecycle commands (`start`, `stop`, `restart`, `status`).** `pipiclaw start` launches a detached background daemon logging to `state/logs/daemon.log` (`0600`, rotated on `start`/`restart` at 10 MiB to `daemon.log.1`) and waits for an IPC readiness handshake (surfacing config/port errors and missing model-credential warnings immediately); `pipiclaw stop` (`--force`), `restart`, and `status` manage the daemon safely over `state/daemon.lock` (recording runtime mode, CLI version, OS `lstart`, and Linux monotonic `/proc/<pid>/stat` `starttime` ticks) without signaling interactive TUI sessions, container PID 1, remote hosts, or recycled PIDs. Foreground `pipiclaw [run]` remains unchanged for systemd/pm2/supervisor, and `--help` / `--version` / daemon subcommands return without loading heavy runtime modules.
- **Proactive DingTalk group messaging with real `@mentions`, cross-group `send_media`, and `dingtalk.groupResponseMode` (Spec 077).** Added a transport-neutral `GroupMessenger` port and `send_group_message` tool (never exposing `@all`) across DMs, groups, daemon-backed TUI sessions, scheduled events, and `TaskLane` steps whenever DingTalk is enabled, scoped to the caller's `allowedDesks` for desk-restricted Web API keys. Inbound `sessionWebhook` metadata persists to `conversations.json` (`0600`) with bounded expiry and out-of-order protection, and `@mentions` route through `sessionWebhook` → standalone one-shot AI Card (`imGroupOpenDeliverModel.atUserIds`) → plain group message fallback with honest `mentionsDelivered` reporting and target-group `log.jsonl` archiving. `send_media` supports delivering workspace files/images to known DingTalk groups via optional `channelId`, and `dingtalk.groupResponseMode` allows configuring group display mode independently from DMs.
- **Worker-isolated image resizing, TUI console polish, and Pi SDK 1.8 diagnostics.** Adopted Pi SDK 1.8 capabilities across media, TUI, and provider requests: unified single-pass worker-isolated image resizing (`prepareImageForModel`, disabling the SDK's duplicate `autoResize` pass) with magic-byte MIME sniffing and resized dimension notes across `read`, `web_fetch`, and inbound attachments; `Ctrl+Z` / `SIGTSTP` suspend-and-resume, OSC 7501/7577 protocols, isolated `control` stream for concurrent built-in/session slash commands, persisted input history, recent-history replay on resume, dynamic status bar with elapsed spinner, lightweight code highlighting, `/clear` (`Ctrl-L`), daemon reconnect recovery, and streaming `pipiclaw tui --print` with `SIGINT` (`130`) cancellation; plus `Usage.cost.totalFromProvider` accounting, provider HTTP 4xx/5xx diagnostics (`onResponse`), and withheld-reasoning logging.

### Changed

- **Group chat deferred cards, semantic `[SILENT]` priors, and automatic asker `@mentions` (Spec 078).** Kept eager waiting cards for DMs only; DingTalk group chats defer card creation until real tool progress (1.2s grace window, skipping pure `reasoning`, `send_group_message`, and `send_media` triggers) so `[SILENT]` turns leave zero residual cards or messages. Inbound group parsing injects quadrant-specific priors for `reply-to-bot` and other `@mentioned` teammates into `<runtime_turn_context>`, raises quoted message truncation to 1,000 chars with original sender info, auto-`@mentions` the asking `staffId` on group replies, and quiets routine delegation notices and implicit busy steer receipts in groups.
- **Reorganized built-in runtime playbooks, clarified channel positioning, and expanded `/status`.** Consolidated `runtime-operations.md` into `runtime-orientation.md`, merged `event-task-template.md` + `event-sensors.md` into `event-scheduling.md`, added `runtime-cleanup.md` and `outbound-group.md`, deepened existing playbooks while keeping real prompt profiles well within the 700u budget and full chat tool schemas within 2,900u, clarified DingTalk and the OpenAI Responses Web API as the two primary channels (with `pipiclaw tui` as a lightweight companion console), surfaced cross-desk active background tasks in `/status`, and aligned `README.md`, `README.en.md`, and `docs/` (including DingTalk widescreen AI card notes).

### Fixed

- **Security, permission, and guard boundaries.** Fixed `command-guard` `hasRecursiveFlag()` missing uppercase combined `-Rf` / `-fR` flags; scoped `GroupMessenger` (`listGroups`, `send`, `sendMedia`) to `allowedDesks` for desk-restricted Web API keys; blocked `@ALL` / `all` and encrypted DingTalk ID (`$:...`) bypasses in `send_group_message` and `sendGroupCard`; attributed cross-group `send_media` path-guard audit entries to the requesting channel; hardened `web_fetch` and `read` image handling against unsupported/masqueraded MIME types (such as SVG or HTML-as-PNG) and oversized base64 fallbacks; and excluded `evals/results` from `tsconfig.evals.json`.
- **Daemon lock, shutdown, and process-identity reliability.** Added Linux monotonic `/proc/<pid>/stat` `starttime` ticks and ±5s `lstart` drift tolerance so NTP / WSL2 clock shifts never falsely mark a live daemon (or adopted external run) as `pid_reused`; aligned `pipiclaw stop` graceful wait (95s) above `SHUTDOWN_TOTAL_MS` (90s); prevented container PID 1 from being misclassified as stale; hardened `state/logs/` (`0700`) and `daemon.log` (`0600`) modes, stranded `.reclaim` guard reporting, IPC disconnect error safety, and UTF-8 log excerpt slicing.
- **DingTalk group formatting, deferred card edge cases, TUI streaming, and Pi 1.8 reloads.** Rewrote `@mention` formatters to be single-pass, longest-first, and code/email/Markdown-safe (avoiding email/package corruption, prefix collisions, nested `<a>` tags, and broken single-line headings); prevented encrypted `$:LWCP_v1:$...` sender IDs and `"Unknown"` nicknames from leaking into group mentions; guarded `finalizeCard` group retries with `cardCreationAttempted`; fixed empty-answer timer leaks, `[SILENT]` false positives/negatives, `TaskLane` `[SILENT]` hints, `send_group_message` `title` preservation, and dead `sessionWebhook` invalidation; fixed TUI `--print` `SIGINT` exit code `130`, duplicate WebSocket protocol error notices, `/skill:*` control-stream misrouting, `--quiet` embedded shutdown noise, and `SessionHost` deferred reloads on `agent_settled` / `SessionResourceGate` draining.
- **Session reloads, auth reporting, and architecture hygiene.** Deferred `SessionResourceGate` reloads while streaming/compacting, clearly reported unresolved stored `!command` credentials in `pipiclaw auth status` / login selectors, derived readable DingTalk Markdown preview titles instead of `"Bot"`, silenced group unsupported-media warnings, and extracted `src/subagents/run-restore.ts` + `src/runtime/daemon-lock.ts` to clear the architecture baseline to `0/0/0`.

## [0.9.7-beta.2] - 2026-12-10

### Added

- **Proactive DingTalk group messaging with real `@mentions` (Spec 077).** Added a transport-neutral `GroupMessenger` port and a single `send_group_message` tool (omitting `@all`) available across DMs, group chats, daemon-backed TUI sessions, scheduled events, and `TaskLane` steps whenever DingTalk is enabled. On DingTalk, inbound `sessionWebhook` metadata is persisted to `conversations.json` (`0600`), and `@mentions` route through `sessionWebhook` → standalone one-shot AI Card (`imGroupOpenDeliverModel.atUserIds`, isolated from active turn cards) → plain group message fallback with honest `mentionsDelivered` reporting; added on-demand `outbound-group.md` playbook and target-group `log.jsonl` archiving.
- **Cross-group attachment delivery (`send_media`) and independent `dingtalk.groupResponseMode`.** `send_media` now accepts an optional known-group `channelId` so DMs, TUI sessions, and background tasks can deliver workspace files and images directly to known DingTalk groups under the existing path guard. Added optional `dingtalk.groupResponseMode` in `channel.json` (defaulting to `responseMode`) so work groups can use `final_card_only` while DMs keep live progress cards.

### Changed

- **Group chat deferred cards, semantic `[SILENT]` priors, and automatic asker `@mentions` (Spec 078).** Kept eager waiting cards for DMs only; DingTalk group chats now defer card creation (with a 1.2s grace window and no card trigger on `send_group_message`), suppress `reasoning` emission on tool-free silent turns, and deliver direct replies via `sendPlain` so `[SILENT]` turns leave zero residual cards or messages. Inbound group parsing extracts `reply-to-bot` (including empty-content card quotes) and other `@mentioned` teammates into `<runtime_turn_context>` with quadrant-specific priors, includes speaker `userId` in group message prefixes, raises quoted message truncation from 300 to 1,000 chars with original sender `senderNick`/`senderStaffId`, auto-`@mentions` the asking user on group replies, and quiets routine delegation progress/completion notices and implicit plain steer confirmations in groups.

### Fixed

- **Readable DingTalk Markdown preview titles and quieter group unsupported-media handling.** Derived default Markdown `title` values from the first semantic content line instead of `"Bot"` across `sendPlain` and `sendViaSessionWebhook`, and stopped posting public unsupported-media warning replies in group chats (preserving them in DMs).

## [0.9.7-beta.1] - 2026-12-06

### Added

- **Built-in daemon lifecycle commands (`start`, `stop`, `restart`, `status`).** `pipiclaw start` spawns a detached background daemon with stdout/stderr redirected to `state/logs/daemon.log` (auto-rotated at 10 MiB to `daemon.log.1`) and waits for an IPC readiness handshake so config or port-bind failures surface immediately; `pipiclaw stop` (with `--force`), `restart`, and `status` manage the running daemon without manual `nohup` / `kill` while keeping foreground `pipiclaw [run]` unchanged for systemd/pm2/supervisor. `state/daemon.lock` records runtime mode (`daemon` vs `embedded`), CLI version, and OS process `lstart` so `stop`/`restart` never signal an interactive TUI, a remote host lock, or a recycled PID; CLI commands lazily load heavy runtime modules so `status` and `stop` return quickly.
- **Worker-isolated image resizing, TUI suspend/resume protocols, and provider diagnostics.** Adopted Pi SDK 1.8 capabilities across media, TUI, and model requests: shared worker-isolated image resizing (`resizeImage`) with magic-byte MIME sniffing and resized dimension notes in `read`, `web_fetch`, and inbound image attachments; `Ctrl+Z` / `SIGTSTP` suspend-and-resume, OSC 7501 program status, and OSC 7577 program resume (with early `OSC7577_TOKEN` consumption) in interactive TUI; and `Usage.cost.totalFromProvider` accounting, HTTP 4xx/5xx provider response logging (`retry-after` / `request-id` via `onResponse`), and OpenAI/Anthropic withheld-reasoning diagnostics.

### Changed

- **Reorganized and deepened built-in runtime playbooks and docs.** Consolidated `runtime-operations.md` into `runtime-orientation.md` and merged `event-task-template.md` + `event-sensors.md` into `event-scheduling.md`; added `runtime-cleanup.md` with hard red lines (protecting active `logs/pipiclaw-job-<id>.log*` control files) and a three-tier cleanup workflow; deepened `runtime-files.md`, `memory-operations.md`, `learning-and-skills.md`, `task-manage.md` (four-mode decision matrix and contract anti-patterns), `agent-delegation.md` (12,000-character task brief cap and worktree merge steps), `delegation-inline.md`, `task-verify.md`, `task-recovery.md`, `background-jobs.md`, and `outbound-media.md` while keeping always-on catalog triggers concise. Added DingTalk widescreen AI card template configuration notes to `README.md`, `docs/quickstart.md`, and `docs/configuration-reference.md`, and expanded Pi 1.6.0–1.8.0 notes in `docs/migrations/sdk-upgrades.md`.

### Fixed

- **Safe session reloads during streaming/compaction and unresolved `!command` auth reporting.** Deferred `SessionResourceGate` reloads while `AgentSession` is streaming or compacting (flushing once idle or before the next prompt) to comply with Pi 1.5.1+ reload restrictions, and surfaced unresolved stored `!command` credentials (`configured: false, source: "stored"`) clearly in `pipiclaw auth status` and interactive login selectors.

## [0.9.6] - 2026-12-04

Stable release of the 0.9.6 beta series. The summary below describes the final behavior relative to 0.9.5 (including post-beta.5 GA hardening); the beta entries retain the detailed history.

### Breaking / Upgrade Notes

- **Pi SDK 1.8.0 and model catalog / default updates.** All four direct `@earendil-works/pi-*` dependencies are upgraded together from 1.4.0 to 1.8.0, and the built-in default Anthropic model switches from the retired `claude-sonnet-4-5` to `claude-sonnet-4-6`. Several older, free, and batch model entries were removed upstream, OpenRouter's `~anthropic/claude-*-latest` aliases use Anthropic Messages, and OpenAI Chat Completions omits empty `tools` unless `compat.requiresToolsWithToolHistory: true` is set for older gateways. Check configured models and custom gateway routes; see the [upgrade notes](docs/migrations/sdk-upgrades.md).
- **Background work continues after the report channel leaves a desk.** Active non-paused tasks and task-spawning scheduled events keep running on an unbound desk instead of freezing until rebind. Reports, questions, and close receipts stay in `tasks/.delivery/` and flush in order when the channel binds back or when `/tasks adopt <id>` is run. Execution still stops when the task's transport is off, the report channel is missing, or the desk is archived.
- **Explicit replacement for `settings.json` `tui.responseMode`.** `tui.responseMode` accepts only `"progress" | "final"`. If an existing `settings.json` sets `"final_card_only"`, replace it explicitly with `"final"` (otherwise startup warns and falls back to `"progress"`, reversing the behavior); replace `"full_progress_then_plain_final"` or `"rolling_progress_then_plain_final"` with `"progress"` or remove the key. Interactive TUI now also surfaces `settings.json` diagnostics in its startup notices.
- **Retired config knobs and stricter DingTalk `allowFrom`.** `tools.web.fetch.preferJina`, `tools.rtk`, and `sessionSearch.summarizeWithModel` are retired (emitting a startup warning and ignored). `web_fetch` always fetches directly first and optionally falls back once to Jina Reader when `tools.web.fetch.enableJinaFallback` is `true`, sharing the single `tools.web.fetch.timeoutMs` budget (up to 2/3 for direct fetch, remainder for fallback) and preserving the direct-fetch error if fallback also fails. DingTalk `allowFrom` now rejects non-array, non-string, or whitespace-only lists instead of silently opening access to everyone (use explicit `[]` only when intentionally allowing all visible members).

### Added

- **Task execution modes (`standard`, `optimize`, `compete`, `evolve`).** Tasks support flat modes with on-demand runtime playbooks (`task-optimize.md`, `task-compete.md`, `task-evolve.md`), mode-aware step briefs, and `/tasks show` progress summaries. `optimize` tasks execute inside an isolated Git worktree (`pipiclaw/opt/<id>`), verify SHA-256 `immutablePaths` and optional `mutablePaths`, snapshot candidate trees via an isolated temporary index and commit via `git commit-tree` so untracked eval artifacts never leak into winning commits, record `tasks/<id>.experiments.jsonl` as the single commit point per trial with crash reconciliation and `/tasks doctor` drift reporting, trigger one automatic plateau pivot (`PIVOT_REQUIRED`), and hard-pause on a second plateau or repeated eval errors. Scheduled event task templates accept `standard`, `compete`, and `evolve` (rejecting `optimize`).
- **Full-text history and memory search (SQLite FTS5).** Each desk maintains an incremental SQLite FTS5 index (`state/search-index/<desk>.sqlite`, automatically rebuilt on deletion or schema bump) covering conversation logs, rotated logs, archived tasks, durable memory, journals, and workspace background. `session_search` and `memory_search` support English terms and Han/kana bigrams with BM25 ranking, source citations, expiry filtering, and mirrored-file deduplication that preserves per-conversation and per-speaker provenance. `task_list` also supports `includeArchived` and `query`.
- **Managed Git worktrees, checkout leases, and `antigravity-cli` delegation.** Delegations can set `worktree: true` to run in managed checkouts (`pipiclaw/<runId>`) carried across `follow_up` with automatic cleanup of unchanged or merged worktrees; `purpose: "verify"` holds shared read leases and write runs hold exclusive write leases enforced by main-session `write`/`edit`. External roles can declare `harness: antigravity-cli` (`agy`), and external runs surface structured execution digests, activity trails, head-and-tail excerpts, partial output/change summaries, and failure classification (`auth_required`, `quota_exceeded`, `invalid_model`, `resume_rejected`, `transient_upstream`, `schema_drift`, `timeout`, `runtime_error`).
- **Desk ergonomics and local-first Web API & TUI.** Added `pipiclaw tui --here`, `--cwd <dir>`, `/desk new <name> [cwd]`, `/desk cwd [path|--reset]`, and `/desk archive` / `/desk unarchive`. A new app home enables local Unix-socket Web API out of the box (leaving TCP opt-in via `pipiclaw webapi key` and DingTalk disabled) and walks through TTY model login when no credentials exist. Web API and TUI support incremental text/reasoning streaming and WebSocket `response.cancel`.
- **Parallel web search, atomic multi-edit, and richer DingTalk media.** `web_search` adds Parallel's native Search API and one bounded provider fallback within the original deadline. `edit` supports atomic multi-replacement batches with line-numbered ambiguity diagnostics and non-blocking unread/external-change hints. DingTalk handles voice ASR transcription (`[语音转写]` with audio fallback), 20 MB files to `inbox/` and `send_media`, quoted replies, and unsupported rich-media hints.

### Changed

- **Tightened defaults and cleaner initial templates.** Initial `channel.json`, `settings.json`, and `tools.json` templates are slimmed so defaults stay owned by code: `delegation.notices` defaults to `"settled"`, `tools.bashInterceptor.enabled` defaults to `false` (narrowing its `find` rule to pure `find <dir> -name <pattern>`), `security.json` `networkGuard.enabled` unifies on `false`, and `EventsWatcher` gates task-template events when `tools.tasks.enabled` is `false`. Dropped the unread `state/webapi/responses.jsonl` index.
- **Tighter prompts, session caching, and tool boundaries.** Split fixed runtime prose budget from progressive playbook catalog budget with mode-filtered playbook loading; added `pi-scout`; improved session-scoped cache reuse (`/context` reports cache usage) and colleague-style external delegation handoffs; used ripgrep for `grep`, added `glob` pagination, capped inline `bash` output to 30 KiB / 1,000 lines, and shipped sub-agent examples directly under `examples/sub-agents/`.
- **Memory durability, verification, and documentation.** Memory reflection separates transient state into journals, verifies reflected identifiers against source anchors (`memory/anchors.ts`), digests newly archived tasks, and backfills recent journals on first turn. Reorganized user and operator guides around [Quick Start](docs/quickstart.md), `docs/migrations/`, the [leverage series](docs/leverage/README.md) (001–008), and contributor docs under [dev-docs/](dev-docs/README.md).
- **Security and dependency updates.** Resolved `npm audit` vulnerabilities across `ws` (8.23.1), `@fastify/websocket` (11.3.8), `fastify`, `follow-redirects`, `vitest`, and transitive Pi SDK dependencies (0 audit vulnerabilities).

### Fixed

- **Authentication, control-plane, and guard boundaries.** Unified request-time API keys, headers, endpoint overrides, and provider env across chat, tasks, internal agents, memory, and compaction; shutdown waits within its deadline for pending OAuth writes before releasing `daemon.lock`. Blocked model read/write access to app-home control-plane configs, `state/`, and external CLI credential files; prevented Jina Reader from bypassing the network guard; lexically parsed shell execution positions and returned static parser rejections as recoverable tool errors.
- **Task lane, `optimize` crash recovery, and desk consistency.** Released `withTaskMutation` before long `evalCommand` runs, finalized optimize worktrees on chat-side task close, isolated opt-worktree leases, reconciled Git/ledger/frontmatter drift on boot and before trials, persisted guard-pause notices in `tasks/.delivery/`, and ensured `bash`, background jobs, and event `preAction` run in the desk's `cwd`.
- **External delegation, events, history search, and CLI hygiene.** Verified resumed external session IDs (`expectedSessionId`), hardened detached process-group (`pgid`/`lstart`) and zombie cleanup, preserved worktrees on failed Git inspection, fixed `cursor-cli`/`exec` verify thinking flags and Markdown-decorated `VERDICT` parsing, serialized event reloads to prevent timer leaks, deferred FTS5 EOF stat commits until full parse, preserved per-conversation and per-speaker provenance in `session_search` (index schema v3), and rejected empty `pipiclaw tui --print` input before startup while keeping `--print` stdout free of bootstrap chatter.

## [0.9.6-beta.5] - 2026-12-02

### Added

- **High-leverage task modes and metric-optimization runtime (`standard`, `optimize`, `compete`, `evolve`).** Tasks now support flat execution modes with on-demand runtime playbooks (`task-optimize.md`, `task-compete.md`, `task-evolve.md`), mode-aware step briefs, and `/tasks show` progress summaries. `optimize` tasks execute inside an isolated Git worktree (`pipiclaw/opt/<id>`), enforce SHA-256 `immutablePaths` and optional `mutablePaths` before each `task_trial`, parse dual-channel standard JSON evaluation results (`PIPICLAW_EVAL_OUTPUT` or last stdout line), atomically Keep (commit) or Revert (`reset --hard` + `clean -fd`), archive `tasks/<id>.experiments.jsonl` atomically, trigger one automatic plateau pivot (`PIVOT_REQUIRED`), and hard-pause on a second plateau or repeated eval errors.
- **Compounding workflow guide and `agy-high` example role.** Added [006-from-linear-to-compounding.md](docs/leverage/006-from-linear-to-compounding.md) and the `agy-high` sub-agent role template.

### Changed

- **Scheduled event task templates support `mode`.** `event_manage` accepts `task.mode` (`standard`, `compete`, `evolve`) and rejects `optimize` in scheduled templates so metric-optimization tasks always pass chat-side pre-flight baseline verification via `task_create`.
- **Refined sub-agent example templates.** Updated `agy-high`, `agy-main`, `codex-review`, and example documentation to current model presets.

## [0.9.6-beta.4] - 2026-12-01

### Added

- **External sub-agent execution digests and richer diagnostics.** Completion wakes, task settlements, `subagent_run op=show`, and `/subagents show` now include runtime-observed execution summaries, recent harness activity trails, head-and-tail output excerpts, and partial output/workspace change summaries even when a write run fails or times out.
- **Structured external failure classification.** External runs classify failures (`auth_required`, `quota_exceeded`, `invalid_model`, `resume_rejected`, `transient_upstream`, `schema_drift`, `timeout`, `runtime_error`), flag pre-execution failures with no side effects, and block invalid `follow_up` retries automatically.

### Changed

- **Colleague-style external delegation and cleaner prompts.** Non-Claude external harnesses place the task ahead of role instructions, adapt runtime envelope notes to the task's language, omit redundant templates on `follow_up`, preserve `purpose=verify` reasoning levels on resume, and display structured role capability tags in the sub-agent directory.
- **Aligned and streamlined runtime playbooks.** Fixed media size/DingTalk format guidance and stale cross-guide references, documented external failure classification and worktree merge workflows, added relative-link path hints in the guide catalog, and trimmed `agent-delegation.md` and `task-lead.md`.

### Fixed

- **Hardened sub-agent, job, memory, tool, and eval boundaries.** Hardened detached process-group tracking (`pgid`/`lstart`), zombie cleanup, `VERDICT` parsing with Markdown decorations, transcript FTS5 indexing and task archive digests, web search fallback and `grep`/`edit` safety checks, and domain-scoped eval controls.

## [0.9.6-beta.3] - 2026-11-26

### Added

- **Full-text history and memory search.** Each desk has an incremental SQLite FTS5 index covering all conversation files, rotated logs, and archived tasks. `session_search` catches up to the last complete line before answering, strips injected context and reasoning, and deduplicates repeated text while keeping its sources. BM25 ranks English terms and Han and kana bigrams. `memory_search` uses the same database for durable memory, all journal dates, and workspace background, with source citations and expiry filtering. The derived index rebuilds automatically after deletion. See the [memory guide](docs/memory.md#历史对话检索).
- **Parallel web search and bounded fallback.** `web_search` supports Parallel's native Search API, search objectives, keyword variants, and source filters. Results report the provider and available publication dates. A temporary provider failure can trigger one fallback within the original deadline, using that provider's own credentials and carrying source filters through the switch. An empty result returns directly. See the [web tools guide](docs/tools.md#网页工具web_search--web_fetch).
- **Atomic multi-edit and file-change hints.** `edit` can apply several replacements against one file snapshot, with line numbers for ambiguous matches and LF anchors for CRLF files. A missed or overlapping replacement cancels the batch. Writes that overwrite unread content or externally changed files include a hint after succeeding.

### Changed

- Upgrade the four direct Pi SDK dependencies together from 1.5.0 to 1.5.2, including tool-argument validation, provider compatibility, session-boundary and terminal-input fixes. Check removed model references and the empty-tool-list compatibility setting for older gateways in the [upgrade notes](docs/migrations/sdk-upgrades.md#pi-sdk-152-升级注意事项).
- **Memory maintenance checks durability and identifier provenance.** Reflection sends transient state to the journal and requires paths, URLs, hashes, versions, and ports in durable writes to appear in the source material. Updates preserve existing bodies when details are omitted, and confirmed entries refresh correctly. New task archives feed the journal or a reflection pass. First-turn context can draw on the most recent earlier journal when today's is short.
- **Smaller prompts and session-scoped caching.** Chat and internal agents reuse model session caches, `/context` reports cache usage, and external continuations avoid resending role instructions. Task guides load verification on demand, and `pi-scout` provides a lightweight read-only role. Compaction restores the memory context and task contract before work resumes.
- **More focused tools.** `grep` uses ripgrep when installed and retains read-policy filtering. `glob` supports pagination, and Bash inlines at most the last 30 KiB or 1,000 lines with a file reference for longer output. Standalone Web API requests offer foreground Bash. Inline delegation reports progress and contributes to turn usage.
- Ship sub-agent profiles directly under `examples/sub-agents/`. Use this path in scripts that copy example profiles into a workspace.
- Keep user guides in [docs/](docs/README.md) and contributor material in [dev-docs/](dev-docs/README.md). Behavior evaluations use replayable evidence, qualify graders against positive and negative controls, and enforce the frozen run budget. Test failures now provide targeted rerun commands and JSON reports.

### Fixed

- **Preserve complete model request authentication.** Chat, task sessions, internal agents, memory helpers and compaction now use the SDK model runtime for request-time API keys, headers, endpoint overrides and provider environment. Backup models resolve their own credentials. Shutdown waits within its existing deadline for OAuth refresh writes, including work left behind by a cancelled request, before releasing the daemon lock. Authentication CLI commands and the optional evaluation judge also drain pending credential work before returning.
- **Keep delegated worktrees safe during inspection and cleanup.** A failed Git inspection or a refused removal preserves the checkout. Active runs and follow-ups retain their checkout protection, and read and write leases are restored after restart.

## [0.9.6-beta.2] - 2026-11-17

### Breaking

- **Background work continues after the report channel leaves the desk.** A non-paused task, and a scheduled event that spawns tasks, keeps running on a desk that still has that work even when no chat channel is bound to it. Reports, questions and close receipts stay in `tasks/.delivery/` and flush in order when that channel binds back, or when you run `/tasks adopt <id>` from the channel that should receive them. They are never delivered to another desk. Execution still stops when the task's transport is off, the report channel is missing, or the desk is archived. Previously this work froze until the original channel was bound again, so switching desks can now keep using the model.

### Added

- **Desk ergonomics for several checkouts.** `pipiclaw tui --here` opens the desk whose working directory is the current directory, or creates one without replacing `default` or colliding with another checkout of the same directory name. `--cwd <dir>`, `/desk new <name> [cwd]` and `/desk cwd [path|--reset]` set that directory; `/desk cwd` is refused while a turn, a task step, or a checkout write lease is in progress. A hand-edited `desk.json` is reloaded from its file stamp, and the terminal banner shows the active directory. `/desk archive <name>` and `/desk unarchive <name>` retire an idle desk, drop leftover `webapi:conv_*` terminal bindings, and pause its scheduled events.
- **Managed Git worktrees and checkout leases.** A delegation may set `worktree: true`. The runtime creates `<git-common-dir>/pipiclaw-worktrees/<runId>` on branch `pipiclaw/<runId>`, carries that checkout across `follow_up`, and returns `branch`, `headSha` and `changedFiles` on the tool result, the run record, the completion wake, the task settlement brief and `/subagents show`. An unchanged worktree is removed at settlement; a clean merged one is removed when the parent task closes or after 24 hours. A dirty or unmerged worktree is kept and named in the receipt. `purpose: "verify"` holds a shared read lease and a write delegation an exclusive write lease. The main session's `write` and `edit` refuse a path covered by either lease. The owning internal worker, desk control-plane paths, and paths inside that worktree are exempt. `bash` and processes outside Pipiclaw are not covered by the lease.
- **DingTalk voice, files and quotes.** A voice message uses DingTalk's ASR text, marked `[语音转写]`, and falls back to saving the audio file. A file up to 20 MB is stored in the desk `inbox/`. Replying to an earlier message prefixes a clipped quote. Unsupported rich-message types get an explicit Chinese hint instead of silence. `send_media` accepts 20 MB and returns a recoverable error when sending fails. Answers delivered by card are archived, and an event title is forwarded with the delivery. A delegation notice that belongs to a task names that task.
- **Incremental Web API and terminal streaming.** Turns emit text and reasoning deltas. A WebSocket client can send `response.cancel`. The terminal renders those deltas, quietly rotates an idle connection, names the `daemon.lock` holder when a runtime is up but the local socket is missing, and shuts an embedded runtime down on `SIGHUP` and `SIGTERM`.
- **A local Web API on first run.** A new app home enables `webapi` (local socket and `tcp: 127.0.0.1:8787`) and leaves DingTalk disabled. It generates a `default` bearer key, prints it once, and stores only the SHA-256. An existing `channel.json` is not rewritten. `pipiclaw webapi key` creates the home if it is missing and defaults `--desk` to `default`. Key changes in `channel.json` reload without a restart. The first `pipiclaw` or `pipiclaw tui` on a TTY with no model credentials walks through login; `/status` and `/model` report that state, and a turn without credentials says how to fix it. A port conflict or an unsupported Node.js version fails at startup with a direct error.
- **Recall of finished tasks.** `task_list` accepts `includeArchived` and `query`. `session_search` indexes archived task files and their report, question, message and close summaries, and no longer drops chunks before scoring when a query is present.

### Changed

- Commands the static shell parser cannot accept are returned to the model as a recoverable rejection, not a user-facing security alert. `stat`, `file`, `du`, `diff`, `jq`, `sha256sum` and `md5sum` may use globs in the same safe argument positions as `ls` and `cat`.
- The task lane waits 15 seconds for a step to stop. A quarantined step releases its runner so `/tasks resume` can start a clean session. Archiving a task removes `tasks/.sessions/<id>.jsonl`. Compaction guidance for a task session no longer suggests `/compact` or `/new`.
- Event history rotates at 2 MiB with two archives and is read across those files. Durable wakes drain in `createdAt` order, and expired dead letters are removed. Several chat delegation completions in one window become one notice.
- User and operator docs are reorganized around a [Quick Start](docs/quickstart.md), including local use without DingTalk, `--here` / `--cwd`, desk archive, `/tasks adopt` and worktree leases. Migration and Pi SDK notes live under `docs/migrations/`.

### Fixed

- **Shell commands, background jobs and event sensors use the desk working directory.** `bash`, including `async: true`, and an event `preAction` run in the desk `cwd`, the same directory as the file tools. Changing `/desk cwd` refreshes cached runners. `DeskJobManager.list()` probes jobs in one batch.
- **The model cannot read or rewrite the control plane.** `auth.json`, `channel.json`, `security.json`, `models.json`, `tools.json`, `settings.json` and `state/` under the app home — including a custom `PIPICLAW_HOME` — are blocked for both read and write. `workspace/` stays available. `~/.claude/.credentials.json` and `~/.codex/auth.json` are treated as secrets. Change those files on the host.
- **Jina fetch cannot bypass the network guard.** A target the guard rejects is not retried through `r.jina.ai`, whether Jina was requested directly or as a fallback.
- **`cursor-cli` and `exec` verify runs no longer inject `thinkingLevel: medium`.** Cursor receives `model: auto` without an effort suffix, so a verify delegation no longer fails at startup.
- **Event reloads no longer leak timers.** Loads of one event file are serialized, and a replaced cron or timer is stopped. `event_manage` show and update keep a custom `preAction` timeout whether the field is `timeout` or `timeoutMs`. `/events list` reports a command-guard failure and a `.error.txt` beside the event.
- A one-shot Web API runner is taken out of the pool before it is disposed, so a later turn is not disposed twice. A corrupt task delivery record blocks only that task. A step that was quarantined settles without a pause that `/tasks resume` cannot clear.

## [0.9.6-beta.1] - 2026-11-15

### Breaking

- **Pi SDK 1.5.0 model catalog and routing.** Some old, free and batch model entries are removed. OpenRouter's `~anthropic/claude-*-latest` aliases now use Anthropic Messages; check custom gateway routes and configured primary, fallback and internal sub-agent models. See the [upgrade notes](docs/migrations/sdk-upgrades.md#pi-sdk-150-升级注意事项).

### Added

- **`antigravity-cli` external harness (spec 068).** External roles can set `harness: antigravity-cli` to delegate to Google Antigravity CLI (`agy`) over `--output-format stream-json`, supporting `--model`, `--effort`, and `--conversation <id>` resume, structured step/subagent progress labels, and token usage accounting, with `agy-main.md` as the example template.

### Changed

- Upgrade all four direct Pi SDK dependencies from 1.4.0 to 1.5.0 for incremental parsing of large tool calls, session-write rollback, provider compatibility and terminal rendering fixes. Keep existing TypeBox tool definitions and partial-write isolation. OpenRouter cost totals can now use provider-reported billing while component costs remain estimates.
- Simplify sub-agent examples to capability entries (removing the job-role templates and `scout.md`), and refine runtime playbooks around delegation selection, cross-turn task creation criteria, incremental step records, verification reuse, and memory scope checks.
- Upgrade Fastify, follow-redirects, and Vitest dependencies to resolve `npm audit` vulnerabilities.

### Fixed

- **External delegation resume verifies the returned session ID.** Resumed external runs persist `expectedSessionId` across restarts and fail settlement if the CLI silently opens a new conversation instead of resuming the requested session.
- **Harden shell command guards, memory reflection, durable recovery, and shutdown.** The command guard lexically parses execution positions across comments, quotes, pipes, background operators, subshells, substitutions, assignments, and redirects while failing closed on unknown or dynamic syntax. Memory reflection protects actual surviving replacement identities before deleting superseded entries. Task delivery and durable wake recovery isolate corrupt records without letting later task reports jump ahead, stop watchdogs track turn generations so late cleanup cannot clear a newer turn, and shutdown bounds abort waits while retaining the daemon lock if writes have not quiesced.

## [0.9.5] - 2026-11-08

Stable release of the 0.9.5 beta series. The summary below describes the final behavior relative to 0.9.4; the beta entries retain the detailed history.

### Breaking

- **Desks and channel configuration replace the per-channel layout.** One assistant shares workspace identity and rules across named desks under `workspace/desk-<name>/`; channels bind through `desk-bindings.json`. New authorized DingTalk chats use `default`, and the terminal opens it unless `--desk` is given. `channel.json` now has `dingtalk` / `webapi` sections with individual `enabled` switches, channel ids carry a transport prefix, and one runtime owns each app home. `/project` and `security.json`'s `projectAccess` are removed; `desk.json` can set a custom absolute `cwd`.
- **Tasks execute independently of chat.** Each active task has its own runner and session in the background task lane. The runtime derives task state from observed work, questions and time; the old waiting tickets, `task_step_end`, `task_update`, `/tasks steer` and `/tasks reply` are removed. Use `/tasks msg`, `/tasks pause`, `/tasks resume` and `/tasks cancel`; `/stop` stops only chat. Delegations and jobs started in a task return their results to that task.
- **Existing data needs an offline upgrade.** Stop all runtimes and back up the complete app home, then follow the [desk](docs/migrations/desk-migration.md), [channel](docs/migrations/channel-migration.md) and [task](docs/migrations/task-migration.md) migration notes as applicable. The runtime reads only the current formats and does not migrate old data automatically. Public export names remain stable, but channel types and constructor contracts change as detailed in beta.3.
- **Provider changes.** Brave search is removed; DuckDuckGo is the default. All four direct Pi SDK dependencies are now 1.4.0; `kimi-coding` uses OpenAI Chat Completions and custom base URLs must include `/v1`. Check the [search migration](docs/migrations/channel-migration.md#调整网页搜索配置) and [Pi upgrade notes](docs/migrations/sdk-upgrades.md#pi-sdk-140-升级注意事项).

### Added

- **Web API and a shared terminal runtime.** An OpenAI Responses-shaped HTTP / WebSocket API supports streaming, background responses, cancellation, conversations and steering, with local sockets, authenticated TCP, CORS and per-key rate limits. `pipiclaw tui` connects to the daemon or starts an embedded runtime; `--new` starts a fresh conversation. See the [Web API guide](docs/webapi.md).
- **Cursor CLI delegation and shared skills.** External roles can use `harness: cursor-cli`, with `cursor-high` and `cursor-main` examples. Skills load from `workspace/skills/` and `~/.agents/skills/`, with valid workspace skills taking precedence; reload active sessions after external changes.

### Changed

- Delegations and job completions reach their owner promptly without holding chat or task execution; chat delegations share a 10-second quick-return window. Finished jobs and output are retained for 7 days, settled delegations and runtime-managed artifacts for 30 days.
- User guides and runtime playbooks now align with desks, task-lane execution, delegation boundaries and verification. Recurring-task guidance explains that a paused instance or one waiting for the user keeps later occurrences blocked until it finishes or is cancelled, and includes a read-only review example.

### Fixed

- DingTalk waiting cards appear immediately; progress appends at a controlled pace, folds without replaying old updates, and leaves the final answer in a normal message after a turn with progress.
- Task reports, pending questions and interrupted archives recover after a crash. Memory reflection preserves committed progress and applies explicit replacement and forgetting consistently after partial failures.
- Web API cancellation affects only the caller's response, graceful shutdown lets admitted turns finish delivery, and response chains no longer copy the whole session at every turn. Authorization, steering, attachment limits and terminal conversation handling are hardened.

## [0.9.5-beta.4] - 2026-11-06

### Breaking

- **Pi SDK 1.4.0.** The built-in `kimi-coding` provider now uses OpenAI Chat Completions; custom base URLs must include `/v1`. Check configured model references against the updated catalog before upgrading; see the [Pi upgrade notes](docs/migrations/sdk-upgrades.md#pi-sdk-140-升级注意事项).
- **Tasks run in a background task lane (spec 064).** A task step no longer borrows a channel's turn or queue: chat answers while a task works, and the task never waits for chat. Each executing task has its own runner and session; at most 3 tasks per desk and 5 overall execute at once, a step is capped at 20 minutes, and a stalled external delegation wakes the leader instead of waiting out its wall time.
- **Task state is written by the runtime from facts.** The waiting ticket, `task_step_end`, `task_update`, `/tasks steer` and `/tasks reply` are gone. Task files use `state: queued | running | waiting | paused` with `waiting` / `paused` describing why; the step ends when the turn ends. New chat tools `task_message`, `task_pause`, `task_resume` and task-session tools `task_report`, `task_ask`, `task_wait`; new commands `/tasks msg` and `/tasks cancel`. Waiting for the user has no timeout. The `taskId` parameter of `subagent`, `subagent_inline` and `bash` is removed: work started in a task step binds to that task, work started in chat binds to none.
- **Bound results go straight to the task.** Delegations and jobs bound to a task write their result into the task's log and notify the lane; they no longer wake a channel.
- **Upgrades are offline operator work.** Task files, logs, `tasks/.steer/` and the related dispatch records change format and the runtime reads only the new one; follow the [task migration guide](docs/migrations/task-migration.md) before starting a home that has active tasks.

### Added

- **`cursor-cli` external harness.** A role can set `harness: cursor-cli` and stay on the existing one-prompt process. The runtime assembles argv, parses `stream-json`, and labels progress; settlement and resume do not grow a second state machine. Example roles: `cursor-high` and `cursor-main`.

### Changed

- Upgrade all four direct Pi SDK dependencies from 1.2.0 to 1.4.0, including provider retry, model-switching and terminal rendering fixes. Explicitly preserve Pipiclaw's summary output ceiling of 4096 tokens (lower for smaller models), and keep malformed tool arguments out of user-facing error messages as recoverable rejections.
- `/stop` stops only the chat turn; pause a task with `/tasks pause`. `/status` shows a one-line summary of the desk's background tasks.
- **Delegations and jobs finish without holding the turn (spec 067).** An internal delegation started in a task returns as soon as it is registered; its result is injected into the running step at the next complete tool-batch boundary. Chat delegations share one 10-second window and then continue in the background. An adopted external run is watched until it finishes, a job notifies as soon as it completes, and a delivery refused because the channel queue is full is retried as soon as capacity returns.
- **Finished work is kept longer.** A finished background job and its output are kept for 7 days (was 24 hours); a settled delegation and its runtime-managed artifacts are kept for 30 days (was 7). The clock still starts at `finishedAt` / `settledAt`; reading the output or restarting does not reset it.

### Fixed

- **DingTalk progress appears immediately and no longer repeats itself.** The waiting card starts without delaying model execution; a quick answer replaces it directly. Progress updates append complete items at a controlled pace instead of repeatedly resending the whole frame. Near the card limit the view folds to recent activity without replaying old updates; after a turn with progress, the card folds to one line and the answer is sent as a normal message.
- **A crash no longer drops a task report or a half-finished archive.** A report is saved under `tasks/.delivery/` before it is sent, and an unanswered question is retried. Archiving commits a snapshot first and finishes it on the next start without running another model step.
- **Reflection no longer loses progress it already committed.** An identical background add after a partial failure is skipped. An explicit replacement is written before automatic deletes, and deletes wait if any replacement fails. Explicit forgetting stays consistent with what the user asked. No new persisted fields or settings.

## [0.9.5-beta.3] - 2026-10-28

### Breaking

- **Brave search removed.** The default search provider is now DuckDuckGo; update `tools.json` during upgrades as described in the [migration guide](docs/migrations/channel-migration.md#调整网页搜索配置).
- **Channel plane and Web API (spec 061).** `channel.json` is now two sections, `dingtalk` and `webapi`, each with an `enabled` switch (at least one must be on); the old root-level DingTalk fields are no longer read. Channel ids are `<transport>:<native>` (`dingtalk:dm:<staffId>`, `dingtalk:group:<conversationId>`, `webapi:conv_<id>`). The names exported from `src/index.ts` are unchanged, but `ChannelContext` is now a structured turn output (`emit(TurnEvent)` / `finish(TurnOutcome)`), `DingTalkEvent` / `DingTalkHandler` alias `ChannelEvent` / `Ingress`, `DingTalkBot` takes different constructor arguments, and `BootstrapOptions` no longer has `dingtalkConfig` / `createBot`.
- **The terminal is a Web API client.** `pipiclaw tui` connects to the daemon's local socket; with no daemon it starts a runtime inside the process with only that socket on (tasks and events run while the terminal is open, and stop when it exits). The terminal no longer writes a desk itself: the `tui` channel and `conversations/tui-N/` are gone, and so is the one-terminal-per-desk limit; the same `--desk` resumes its last conversation and `--new` starts another. The terminal no longer refuses `task_create` and `event_manage create`.
- **One runtime process per app home** (`state/daemon.lock`).
- **Upgrades are offline operator work.** The runtime does not read the old `channel.json` shape, old channel ids or `tui` conversations, and an old version cannot read converted data; rehearse on a backup copy following the [channel migration guide](docs/migrations/channel-migration.md) before upgrading.
- **Desks replace dots (specs 059, 060).** There is one assistant and one workspace; what used to be a dot is now a *desk*, a named work scope that owns memory, journal, tasks, events, delegation records and working files. Desks live in `workspace/desk-<name>/` (with `desk.json`) and the channel bindings in `workspace/desk-bindings.json`. The command is `/desk`, the TUI option is `--desk`; there are no `/dot` or `--dot` aliases.
- **One persona.** Identity and rules come only from the workspace `SOUL.md` / `AGENTS.md`; a `SOUL.md` / `AGENTS.md` inside a desk directory no longer replaces them.
- **A default desk exists from the start.** Startup initializes `default`, a new DingTalk private chat or group is bound to it on its first authorized message (no `/desk bind` needed), and `pipiclaw tui` without `--desk` always opens `default`. Existing bindings are never overwritten; reads and background wakes never create one. By default every channel therefore shares one memory, task and event set — use a separate desk when something must stay apart.
- **The public `ChannelEvent` type's `dot` field is now `desk`.**
- **Upgrades are offline operator work.** The migration script and the startup layout guards are gone; stop every Pipiclaw process and follow [the migration notes](docs/migrations/desk-migration.md) before starting a home that still has `workspace/dots/`.

### Added

- Skills load from `workspace/skills/` and `~/.agents/skills/`, with valid workspace skills taking precedence; use `/reload` in each active session after external changes. Skill content is no longer rejected based on keywords.
- Web API requests are rate-limited per key after authentication, and browser clients can use CORS.
- **Web API** ([docs/webapi.md](docs/webapi.md)): an OpenAI Responses-shaped HTTP and WebSocket server that the official `openai` SDK connects to — synchronous, streaming, `background` (with resume and cancel), conversations and items, WebSocket steering and named streams; tool calls appear as `mcp_call` items. It listens on the local socket only by default; TCP needs a key (`pipiclaw webapi key add|list|remove`) and non-loopback addresses can use TLS or plaintext (with a startup warning); Origin and Host checks, authentication before the body is read, request and connection limits, and an audit log.
- `desk.json` may set an absolute `cwd`: the agent's working directory (shell, relative paths, default delegation directory) for that desk, while memory, tasks and events stay in the desk directory.
- `task_list` reports each task's delivery channel, and the per-turn task agenda marks tasks that report to another channel.
- `DELETE /v1/conversations/{id}` ends a Web API conversation: its desk binding goes (no more memory passes, recovery scans or task delivery for it) along with its response records; `409 conversation_busy` while a response runs or waits.

### Changed

- Cancelling a Web API response (the cancel endpoint, or a caller disconnecting) stops only that response's turn. It used to act like `/stop` on the whole conversation, dropping what other callers had queued — including another terminal's messages.
- Shutdown closes admission first and keeps the transports delivering while running turns finish, so a Web API response completing inside the grace window is delivered instead of failed; new requests get 503 meanwhile.
- A conversation response no longer stores a copy of the whole session; it records where its turn left the session file, and a `previous_response_id` chain rebuilds the context from there. A response chain stores each request's own input and output once instead of the full history in every link. DingTalk turns no longer snapshot their session at all.
- A Web API request's attachments total at most 20 MiB decoded (each image or file is still capped at 10 MiB), and the body limit is derived from that; previously ten 10 MiB images were advertised but could not fit in a request.
- Request-scoped generations get an explicit allowlist of tools; `task_update`, `task_close` and `task_log` are no longer offered there.
- A plaintext non-loopback Web API listener logs a warning on every start; a sender whose default desk does not exist is logged instead of silently left unbound.
- Any channel of a desk can update or delete any of the desk's events through `event_manage`; an update keeps the event's original delivery channel. Previously events delivering to another channel were read-only there.
- Runtime playbooks and the system prompt now describe a desk as shared by its channels: attribute remembered facts to a person, and a job or delegation started in another channel wakes that channel, not this one. `/desk` replies and the TUI help call the default desk what it is rather than a "default assistant".

### Fixed

- A queued message refused when it ran (its sender may not use the desk the channel had been rebound to) left the channel looking busy until the next turn.
- A turn that threw ended its output as completed: a Web API response showed an empty success. It now ends as failed with a user-facing reason.
- `previous_response_id` from a conversation command reply in a conversation that had an image or file failed with a 400 about a field the caller never sent.
- The terminal: a slash command typed mid-turn no longer turns the next message from a steer into a follow-up; startup reads only the newest item instead of the whole conversation; a terminal using another terminal's embedded runtime says so when that runtime exits.
- A WebSocket `response.steer` with a non-user role is refused (`invalid_input`) instead of being folded into user text.

### Removed

- Dead code left behind by the dot work: v3 task frontmatter detection and the `note` loop-log record, unused run/job `runningTaskIds`, and several unused helpers. Tests no longer write usage records into the developer's real app home.

## [0.9.5-beta.1] - 2026-10-18

### Breaking

- **Dots (spec 058).** An assistant is now a *dot*: a named, explicitly created unit that owns its memory, journal, tasks, scheduled events, delegation records and working files under `workspace/dots/<dot>/`, and is the agent's working directory. A DingTalk chat or group is only an address bound to a dot (`workspace/dots/bindings.json`); several channels can share one dot — shared memory and tasks, separate conversations — and an unbound channel gets only `/dot` and `/help`, with no model call and nothing written to disk. Nothing creates a dot implicitly.
- **Existing app homes must be migrated before starting.** The daemon and the TUI refuse to start on the per-channel layout. Stop every Pipiclaw process and run `node scripts/migrate-to-dots.mjs --dry-run` from a checkout, then `--map <old-dir>=<dot>` / `--drop <old-dir>` for every old channel directory and `--verify`; it refuses while a background job or delegation from the old layout is still running (see [Deployment and operations](docs/migrations/desk-migration.md)). The script backs up `workspace/` and `state/` first, recovers real channel ids, moves state, stamps tasks with their delivery channel and rewrites absolute paths. A v3 home must first be upgraded to v5 tasks by a 0.9.x release; the in-runtime v3→v5 task conversion and `scripts/rehearse-task-migration.mjs` are removed.
- **Project scope is removed.** `/project` and `security.json` `projectAccess` are gone (the key is ignored with a warning). The working directory — relative paths, the shell's cwd and a delegation's default `workingDirectory` — is the dot directory; pass an explicit `workingDirectory` to delegate into a repository.
- **The TUI opens a dot:** `pipiclaw tui --dot <name>` (required), `--create` to create it; `--channel` is gone. It can open a dot the daemon is serving: memory, task and `dot.json` writes take short cross-process locks, the TUI keeps its own conversation, and a second TUI on the same dot refuses to start.

### Added

- `/dot [list|new <name>|bind <name>]`: list dots and their channels, create an empty dot, bind the current channel (refused while a turn is running; the reply says whether the old dot went dormant and how many of its tasks and events are now suspended). A binding whose dot directory is gone is listed as missing.
- Tasks record their delivery `channel`; tasks and events whose delivery channel is not bound to their dot are suspended and resume when it is bound back. A dot with no binding goes dormant: no events, no task steps, and finished delegations and jobs no longer wake anyone.

### Changed

- Memory writes are serialized per dot (and across processes); `session_search`, `/tasks`, `/events`, `/usage` and `/subagents` report on the dot. Run and job records live under `state/subagent-runs/<dot>/` and `state/jobs/<dot>/`; DingTalk routing metadata moves to `state/dingtalk/conversations.json`.
- Job and delegation tools see the whole dot; a list entry names the channel that started it, and its completion wakes that channel.
- The task driver advances tasks of different channels of one dot in the same pass (one step per channel), so one channel's tasks no longer wait behind another's.

### Fixed

- Group job records are no longer nested under the raw channel id's `/` (D10).
- A chat-level delegation wake counts only the same channel's still-running runs as siblings, so one channel of a dot is never told to wait for another channel's wake.

## [0.9.4] - 2026-10-17

Includes everything in [0.9.4-beta.2](#094-beta2---2026-10-13) below (user-facing copy overhaul, faster and more robust delegation, enforced source layering), plus the following.

### Added

- **Autonomous evaluation cycles (specs 056–057).** `npm run eval -- cycle` checks planned budgets, validates objective graders, runs the configured local model, diagnoses failures, replays sealed evidence without model calls, and compares compatible references. Complete, qualified core runs that meet the frozen gates can create immutable local references automatically; daily dev runs use six representative cases and cannot establish a baseline.
- `npm run eval -- selftest` validates executable positive, negative and equivalence controls offline. Failed controls stop paid runs before model calls; uncovered cases remain inconclusive. Execution fingerprints, evidence hashes and paired comparison checks reject mixed runtime inputs or incompatible references. Model judges are opt-in advisory opinions; objective acceptance needs no human labels or approval.

### Changed

- Pin all four pi dependencies to 1.2.0 (spec 055). AgentSession owns persisted prompt/tool context; backup retries omit only the current failed attempt by entry ID, preserve raw evidence/usage, respect stop and session ownership, and quarantine a context-write failure until reconstruction.
- OpenAI ChatGPT OAuth receives a stable installation identity under the explicit Pipiclaw app home. Existing API keys and other OAuth do not require migration. Real OAuth/provider/DingTalk/TUI acceptance remains a release gate.
- Old built-in Azure provider references require field-specific migration to `azure`; the API id and `AZURE_OPENAI_*` variables keep their names. Back up complete application/project state before upgrading; rollback after external effects requires reconciliation.
- Evaluation reports separate short summaries from detailed evidence, resource accounting and actionable diagnostics. Original failures remain intact across replay and regrading, and unknown costs stay explicit. See [the evaluation guide](dev-docs/evals.md) for commands and interpretation limits.

### Fixed

- Evaluation workers now implement the production delivery port and execute shell commands in their isolated trial project. Missing model results no longer count as completed runs; task/delegation graders check successful persisted work, and coding graders use independent verification that candidate code cannot weaken.

## [0.9.4-beta.2] - 2026-10-13

### Fixed

- **User-facing copy overhaul, part 1 — leaks and defects (spec 053).**
  - Group-chat logging no longer drops the channel field: base64-encoded channel ids are decoded before the log entry is written.
  - A background wake whose delivery keeps failing no longer forwards the prompt and `TASK_DRIVER` text to the user; the notice now names the task / delegation / event that woke the channel, gives the next step, and points at the record file's absolute path.
  - Task status labels and busy notices come from a single source instead of per-callsite copies; the progress stream is localized; documentation references point to GitHub links.
- **Delegation: `/stop` during an internal delegation's sync wait no longer loses its result.** The call used to ignore the turn's abort, so `/stop` waited for its 15s force-end, and a result that arrived inside the wait was handed to a turn that no longer existed. The wait now ends as soon as the turn is aborted; the run continues and wakes the channel when it finishes.

### Changed

- **User-facing copy overhaul, parts 2–4 (spec 053).** What the model sees and what the user sees are now split, and the DingTalk runtime and the TUI share one copy source.
  - Task logs and work items get user-facing renderers; the model's step brief is unchanged. Guard blocks render as one localized line on the card while the model still receives the full English message. Turn failures are classified into credential / rate-limit / context-full / network / other, each leading with the next step before the raw error. Delegation notices carry the runId and drop tool names from user copy; `/usage` no longer shows raw "subagent"/"sidecar" terms.
  - The glossary is applied throughout; `/help` groups commands by always-available vs idle-only, and `/context` is localized. All reports go through `capReply`; `/compact` replies with just the token counts and the summary's first line.
  - First run prints next-step guidance and exits 0; a placeholder `channel.json` still exits 1. `--quiet` now implies `--plain` (the full-screen UI used to ignore it). `/events list` runs the watcher's admission rules, so e.g. an over-frequent cron shows as invalid.
  - Logging: 199 warn sites migrated to `log.logWarn(event, …)` with `<domain>.<object>.<verb>` event names — the generic `system.warning` / `system.info` events are gone and `logWarning` is removed; per-step `taskdriver.step.enqueued` is demoted to debug; legacy log calls drop from 247 to 25.

- **Delegation is faster and more robust.**
  - The 120s sync wait is shared by all internal delegations in one turn. A batch that mixed `bash` with several delegations used to run them one after another, holding the channel for up to one full wait per delegation.
  - Completion wakes that arrive while the channel is busy are handled together in the next wake turn (up to 6 per turn), instead of one full main-agent turn per finished run or job. The first result still wakes the channel immediately. Task-bound wakes keep their own claim path.
  - Internal sub-agents retry transient provider errors (429, overloaded, 5xx, dropped connections) up to 3 times with backoff, then switch once to `fallbackModel` like the main turn does. A failure that the delegating model can handle itself no longer shows up in chat as an error bubble.
  - Write delegations report only the files they changed: a snapshot taken at dispatch leaves out paths that were already dirty and untouched. Internal write runs now get this summary too.
  - Progress notices also cover internal runs that went async. claude-code progress shows the command or file a tool call acts on. An external run that has written nothing for 10 minutes gets one "may be stuck" notice (also sent at `delegation.notices: "settled"`), and `/subagents show` reports how long ago it last produced output.
  - `follow_up` sends only the new instruction and its artifact directory, not a second copy of the first dispatch's context. External dispatch no longer waits for the `ps` / `--version` probes, and the CLI version is cached for 10 minutes.

- **Internal refactor: source reorganized into enforced layers (spec 054).** No behavior change — no user-visible copy, `settings.json` keys, persisted formats or log event names changed. `src/` now follows a module table (see `AGENTS.md`) that `npm run arch` checks on every `npm run check`: DingTalk transport moved to `src/dingtalk/`, the process shell to `src/app/`, slash-command handlers into the domains that own their state, and the largest files (`ChannelRunner`, the DingTalk bot, delegation dispatch, `bootstrap`) were split into focused modules. **Deep import paths changed**; only `src/index.ts` is a compatibility promise, and its exported names are unchanged.

## [0.9.3] - 2026-10-07

### Changed

- Tasks are now one-off projects led through Goal / DoD / Work Items, per-task sessions, a team board, and durable dispatch/settle logs (spec 052). Recurring and scheduled work uses event task templates, creating one instance per occurrence; verification verdicts inform the leader rather than gate completion.
- Wait tickets are `time` / `work` / `ask`; budgets cover the whole project (`steps` / `usd`), including attributable delegation costs. Task steps receive the context and returned results needed to continue; results reach chat through explicit reports and runtime receipts.
- Recommended external agent examples use capability/cost tiers; task guidance, delivery reliability, and review fixes accumulated through beta.6 are included. See earlier beta entries for memory, tool, and eval changes.

### Upgrade

- Automatic migration supports v3 (`status:` without `state:`), with originals in `tasks/.v3/`. v4 beta files with `state:` are skipped and **require isolation and manual rebuilding**; this is not v4 compatibility. Unsupported waits, previous usage/budgets, and external effects must be reconciled before resuming.
- Failed recurring templates pause with a note; a failed conversion is rolled back per task (existing archives and backups are never overwritten; unreadable task/event directories count as failures), no marker is written, `state/task-migration-v5.failed.json` records the stage, and startup aborts (no watcher/driver/DingTalk) until the cause is fixed and the daemon is restarted; `node scripts/rehearse-task-migration.mjs` rehearses conversion on a read-only temp copy after `npm run build`. Back up the whole app home, preserve unresolved tasks/events and records, and follow [the upgrade procedure](docs/migrations/task-migration.md). Disabled v3 recurring tasks stay paused and get no event template; templates generated for the remaining recurring tasks are picked up by the watcher right after migration, so handle the original tasks while the daemon is stopped.
- Local checks and CI status were verified during the 0.9.3 release review.

## [0.9.3-beta.5] - 2026-09-20

### Changed

- **Sub-agent templates reorganized from job roles to capability entries.** `examples/sub-agents/` now holds two alternative sets: `agents/` (recommended — `claude-high` / `claude-main` / `codex-high` / `codex-main` / `codex-flash` / `glm-high` / `glm-flash`, each binding one agent, model and reasoning tier, with no persona in the body) and `roles/` (the earlier eight job roles, kept for reference and for the cases that still need a real read-only execution boundary). A role file's persona was a task frame written before the task was known: it made routing "guess someone else's job title" and narrowed what a general coding agent could be asked to do. Routing is now "what capability does this round need, at what cost", which the main agent can actually judge. Discovery is unchanged and still flat — the subdirectories are an organization of the examples, not a load path.
- `agent-delegation.md` rewritten around tier selection (flash / main / high), the "do not default upward" rule, and the two things the removed personas used to provide: independence for review and verification must now be written into `task`, and every capability entry runs with approvals off and `mutates: write`, so one working directory holds one external delegation at a time and `purpose=verify` attestations are always `advisory`.
- **AI Card delivery scoped to per-turn generations.** A turn can no longer clobber another turn's card or strand a visible one: cards are created with nonempty "正在处理…" content and tracked by a per-channel generation symbol, and close, `/stop` and `/new` invalidate the old generation so late writes from a finished turn are dropped instead of racing the next turn's card; card writes are serialized per instance so a stop stays the final update. User turns prime a waiting card after ~1.5s instead of 350ms, silent and stopped endings preserve the visible progress (an end marker rather than clearing the card), and progress updates give up after two consecutive remote failures while the final answer still delivers independently. Awaited job/subagent wakes no longer open a progress card — they deliver only their result, like other background wakes. `replaceMessage` now resolves only after actual delivery and throws on failure, so callers stop treating an enqueue as success.
- Guides and playbooks aligned with current runtime behavior: corrected install verification, external agent example paths, and E2E notes in the READMEs; task docs aligned with the v4 wait-ticket/budget/resume mechanisms and the TUI/daemon boundary; fixed memory migration rollback order, maintenance switch semantics, and shared-file injection rules; refreshed systemd/Supervisor examples (run account, HOME, executable paths). Playbooks trimmed of fixed role-directory and legacy governance assumptions (total playbook units 8206 → 8107).

### Added

- An external role may now declare an empty body. `system-prompt.txt` is then not written, claude-code does not receive `--append-system-prompt-file`, and codex's stdin is the task itself with no `---` fence above it. Internal roles still require a body — they have no other prompt source.

## [0.9.3-beta.4] - 2026-09-14

### Fixed

- Issues the eval renovation surfaced in the runtime itself: task completion wake binding, task notice delivery, `taskId` dispatch guidance, credential-scan false positives, and D-verify fixture/oracle gaps.

### Changed

- **Eval harness renovated for measurement fidelity and comparability** (design: the archived `docs/eval-renovation-*.md`). `TrialRecord` v4 separates execution / acceptance / invariants / grading / evidenceComplete dimensions and carries the SDK's `stopReason` (replacing fault inference from delivery text); resource exhaustion now counts into the failure denominator. Score aggregation and gate evaluation are shared by run and promote behind a `scoring-plan.json` frozen before the run; exit codes distinguish hard violations from insufficient plan/samples/evidence. Comparability: grader parameters are recorded and folded into the case hash, the git fingerprint covers HEAD..worktree plus untracked content, providers and judges resolve to exact model matches once per run, and each trial gets a private home template.
- **Unified eval CLI and a new baseline.** One CLI now covers list / doctor / plan / run / resume / regrade / review / compare / baseline-promote (documented in `dev-docs/evals.md`); the catalog is 63 cases across 30 scenario families with a pinned core profile of 12. A reviewable baseline was promoted (2026-09-12, 36/36 passed, evidence complete, no invalid/budget/invariant violations); baseline trial raw evidence stays out of git, matching the existing summary-only convention. New `npm run eval:prune` bounds the local growth of `evals/results/` (dry-run by default, never deletes what `latest.json` points to).
- **Tool whitelist, session creation, and startup migration unified** (quality pass removing duplicated paths and dead surface): one source of truth for the tool allowlist; the session-creation paths merge behind a dedicated SDK adapter (`src/agent/session-adapter.ts`); background managers are held by the app instance with explicit dependencies and exit cleanup; legacy maintenance-state compatibility moves to a startup migration that keeps old data when the canonical write fails.
- **Structure slimming (codebase review P3/P5/P6).** The events subsystem moves to `src/events/` — it was always a separate subsystem (spec 051, D8) but lived under `runtime/`, creating a tools↔runtime cycle; `prepareAppServices()` is extracted from `bootstrap.ts` into `src/app-services.ts` to break the models↔runtime cycle. Six one-function shared micro-files merge into `src/shared/format.ts` and `src/shared/os.ts`; the dated 2026-09-10 review/proposal docs are archived under `docs/archive/`. Config doc coverage is now structural: `SETTINGS_TOP_LEVEL_KEYS` / `TOOLS_CONFIG_SECTION_KEYS` / `SECURITY_CONFIG_TOP_LEVEL_KEYS` are exported next to their interfaces with a compile-time exact-keys check, and a test asserts every key appears in its reference doc.
- The TUI zero-LLM built-in-command regression moved from the live e2e layer (gated behind local model credentials) to the deterministic layer, so it runs in CI; the delegation "settled" out-of-band notice (spec 048 A16) is now explicitly asserted. `smol-toml` bumped to 1.8.0 (npm audit fix).

## [0.9.3-beta.3] - 2026-09-10

### Fixed

- **Tool-contract integrity pass (docs/toolset-review-2026-09-10).**
  - `edit` now clears the *write* guard, not only the read guard — `writeDeny` (and everything wired through it: sub-agent memory protection, role-dir protection) and the symlink-write rule were being bypassed by editing where a plain `write` was refused.
  - `edit`'s streaming `replaceAll` no longer double-counts a self-overlapping needle that straddles a stream chunk boundary; the overlapping offsets corrupted the file (verified against a non-overlapping reference over 165 boundary combinations).
  - `edit` / `write` / `bash` declare `executionMode: "sequential"` so a batch that mixes them with another mutating call is serialized in-process — two concurrent whole-file writes each passed the pre-write fingerprint check and then clobbered each other.
  - `grep` and `glob` no longer return the contents (or, for `glob`, the path) of a file the read guard would refuse when reached through a recursive walk; `skill list` applies the same guard `skill read` already did.
  - `job op=poll` with `ids` omitted no longer swallows a job that finishes mid-poll — the result was neither returned inline nor left able to wake the channel.
  - `task_step_end` no longer queues the "task done" notice before its acceptance/verification checks run, so a rejected `outcome=done` can be corrected without a stray delivery.
  - `memory_save` reports what actually landed on disk (it used to render "Saved as `undefined`" for a skipped write); a tombstone no longer blocks the user's own explicit re-save (only the background reflect pass), and a successful re-save revokes it.
  - `bash` runs a real `bash` (falling back to POSIX `/bin/sh` only when none exists, and saying so), and the truncated-output tail is the command's true tail read from the uncapped spill file rather than the middle of the 10 MB capture window; the spill lives under `<channelDir>/logs/` so the "full output" pointer is readable under both path-guard boundaries.
  - `glob` returns paths a subsequent `read` resolves to the same file, and distinguishes a missing root / a file root / an empty result instead of reporting all three as "no matches".
  - `session_search` matches against whole messages (a mid-message keyword was previously clipped out of the corpus at ingest and no query could recover it), centres the preview on the hit, and requires real match evidence — a recent-but-unrelated message is no longer returned just for being recent. `memory_search` returns the line that contains the query. `task_log` falls back to the archived log for a completed task.
  - `web_fetch` caches the fetch's final URL / status / source-truncation flag with the snapshot, adds `refresh`, distinguishes "more of this page to page through" from "the origin returned a partial page", refuses `offset>0` against an expired snapshot instead of stitching a fresh one, and rejects binary downloads (PDF, archives) with a download-then-`read` next step.
  - Output bounds added to four unbounded producers: directory `read` (per-dir elision now also prunes descendants; whole-tree byte cap; source entry cap), `edit`'s echoed diff (byte cap, not just line cap), `job op=poll` (total budget across finished jobs), and `subagent` replies (`maxChars` alongside the unit budget).

### Changed

- `grep` gains `literal` (fixed-string search) and `mode: "files" | "count"` (locate without paying for content), and its `glob` field accepts `[abc]` / `{a,b}`; the bash interceptor stops steering `rg --files`/`-l`/`-c` and multi-file `sed -i` — forms the dedicated tools cannot express.
- `event_manage` takes a typed `definition` object instead of an escaped JSON string, binds the channel itself, and gains `action: "show"` for a safe read-before-update; a missing/illegal field is now a recoverable error the model can fix.
- `task_step_end` ends the step without an extra model round-trip on success; `budget.until` is validated at write time (was silently dropped on a parse failure); `budget.steps`/`budget.rounds`/`task_log.limit` are integers with real bounds.
- `send_media` routes by the real file extension, not the display name. `read`'s description now matches what it does (directories, PDFs).
- Sub-agent tool availability has one source of truth (`glob` was build-available but role validation rejected it); the sub-agent `bash` schema no longer offers `async`/`notify`/`taskId` it cannot honor, and inside a task session `taskId` is bound by the runtime.

## [0.9.3-beta.2] - 2026-09-07

### Fixed

- **A task could be closed as done on a PASS that no longer held.** Both close entry points (`task_step_end outcome=done` and `task_close outcome=complete`) gated on "did any round in this cycle pass", which is not the same question as "does the verification still bind to what is about to ship". The task Markdown is writable by the agent's own `edit` tool and the workspace by anything it delegates, so widening the Goal or changing the code after acceptance still closed cleanly; separately, an earlier PASS unlocked `done` even after a later FAIL had superseded it. Both entry points now share one rule: take the cycle's *last* round, require it to be a PASS, and re-run the existing attestation check (ownership, contract hash, artifact subject) against the contract and checkout as they stand at close. The verify run's checkout comes from the persisted run record, so a run whose record is gone fails closed rather than falling back to the daemon's cwd. `hasPassingRound` is retired.
- **The reflect pass saw its own injected memory as fresh user input.** Spec 050 renamed the memory wrapper to `<memory_bootstrap>` but the transcript scrubber's list still named the retired `durable_memory_snapshot`, so every session's first turn carried its whole recalled index back into consolidation — where it could be re-summarized into `MEMORY.md`, or read as this conversation confirming what it had merely been shown. The leftover block also sat in front of `<user_message>` and defeated the anchored unwrap, so the runtime's remaining tags rode along with it. Both sides now key off one tag constant exported by the renderer that writes it.
- **Returning from a task step re-injected the chat session's memory bootstrap.** `bindTaskSession` / `bindChatSession` each set a single runner-wide "first turn pending" flag to `true`, so a chat session that already carried the block paid for the whole workspace memory, channel index and journal tail again — once per interleaved task step — and a restart did the same to a resumed transcript. The flag is now re-derived from the bound session's persisted branch; `/new` and post-compaction re-injection are unchanged, and `fork`, `navigateTree` and `/session switch` get the same treatment, which they previously did not.

### Changed

- Rewrote the delegation, task-loop and memory playbooks around per-round context selection, feedback adjudication and stopping at the agreed bar. The delegation playbook had also drifted from the tool surface: it instructed the model to pass `context: session` / `relevant`, neither of which exists (the role-based `subagent` has no `context` field at all; `subagent_inline` takes `none`/`index`). `docs/sub-agents.md` carried the same stale row. See `docs/leverage/004-token-to-productivity.md` for the reasoning and what has not been done.

## [0.9.3-beta.1] - 2026-09-06

### Changed

- **Long-horizon task loop v3 (spec 051): the task subsystem is redesigned around three things that were previously tangled into one 30 KB file** — a bounded contract, an append-only loop log, and a waiting ticket the runtime can verify and back-stop. The failure this fixes was real: on the author's machine two tasks sat silently dead for 9 and 13 days, `waiting` on a decorative `waitingFor` with nothing that could resume them, while the runtime logged 1,243 unread warnings. Now a park must name what will wake it and is validated at write time (`src/tasks/ticket.ts` — the run exists, is unsettled, names this task, and carries a runtime-derived `by` backstop); a parked task either gets redeemed or the user hears about it. `tasks/<id>.md` is capped at 4 KB and injected whole; `tasks/<id>.jsonl` holds every step, rework round and expiry (`## Current Cycle` / `## History` are gone, and the contract budget shrinks only the runtime-authored `## 上次结果`, never user-written sections). A cycle's steps run in their own `tasks/.sessions/` session, silent unless they ask to speak (retiring `[SILENT]` on the task side). A four-dimension budget (steps / wall / cost / rework rounds) replaces the fingerprint, effect ledger, futile counters and three-tier backoff; `continue` queues the next step immediately instead of waiting out 5 minutes. Verification rounds are recorded by the runtime at settlement and `done` requires a real PASS in the current cycle — the `task_verify` tool is retired. `task_manage`'s `verify` splits out; the tool set is `task_list`/`task_create`/`task_update`/`task_close`/`task_log` plus `task_step_end` (registered only inside a task session). `events/` is unchanged (D8); its only touchpoint is a `signal` ticket. Migration to v4 is deterministic: a `waiting` task with no reconstructible source is reopened with an explanation rather than left dead, originals are copied to `tasks/.v3/`, and `workspace/events/` is never touched.
- **Memory v2 (spec 050): the memory subsystem is rebuilt from scratch.** The old 5-layer, 6900-line design (`SESSION.md`/`MEMORY.md`/`HISTORY.md`, lexical recall scoring with optional LLM reranking on every turn, and three separately-scheduled maintenance jobs) is replaced by three things: one-fact-per-file channel memory (`memory/<name>.md`, frontmatter metadata, a generated `MEMORY.md` index that is never hand-edited), a daily journal (`journal/YYYY-MM-DD.md`, written only by the background reflect pass), and the human-only shared workspace `MEMORY.md`/`ENVIRONMENT.md` (unchanged — still nothing can write them from a tool). Per-turn recall is gone entirely (D1): the channel index and today's journal tail are injected once, on the session's first turn (and again after `/new` or a compaction), and the agent uses `memory_search` mid-session when it suspects something was learned but isn't in the index. `memory_save` gains a `type` (`user`/`feedback`/`project`/`reference`) and does similarity-based conflict detection (`replaces: <name>` or `"none"`) instead of the old free-text `supersedes`; `memory_forget` now deletes by exact `name`. The three old background jobs collapse into one **reflect** pass that produces both journal lines and memory ops (add/update/delete/touch) in a single call, with the same 30-day-probation write tier as before but promotion now keyed on being *touched* by a reflect pass rather than *recalled* mid-turn (recall no longer happens per-turn). Sub-agent `memory: session|relevant` becomes `memory: none|index` (old values still load with a deprecation warning, mapped to `index`). **Migration is automatic, deterministic, and reversible**: the first time a channel is used after upgrading, its old files are moved intact into `.memory-v1/` (never deleted) and converted to the new layout; roll back by moving them back and deleting `memory/`, `journal/`, the generated `MEMORY.md`, and the `.migrated-v2` marker. Retired `settings.json` keys: the whole `memoryRecall.*` section and the whole `sessionMemory.*` section (both already listed in `RETIRED_SETTINGS_KEYS`, warned about on load, and safe to leave in place or delete).

## [0.9.2] - 2026-08-30

0.9.2 is a milestone release — a deliberate subtraction-and-hardening pass rather than a feature push. Five design specs land together: native file I/O that no longer depends on subprocess text capture for correctness (044), tool schemas partitioned so illegal field combinations are unrepresentable (046, 047), a deterministic end-to-end suite that runs the whole stack offline at zero API cost (048), and inbound image support that closes a silent data-loss incident (049). Around them sit task control v3, a converged task-verification path that removes a P0 wake deadlock, a broad delegation-security tightening, raised sub-agent budgets grounded in 115 real runs, and a structure-preserving quality pass. The through-line: shrink the runtime's contracts until they are obviously correct, and make whatever failures remain loud instead of silent.

### Added

- Added a `glob` tool (available to sub-agents) built on the new `FileStore.walkFiles`: no symlink following, basename/`**`/`{a,b}` semantics, mtime-sorted results with a stat-cost cap, and a scan-entry cap with honest "may be incomplete" messaging. The bash interceptor now steers bare `find`/`ls -R` invocations to it.
- Implemented spec 044 native file I/O: shell-script-based file operations are replaced with native Node filesystem code, so file tools no longer depend on subprocess text capture for correctness. A new `FileStore` port (`src/file-store.ts`) is the filesystem analogue of `Executor`; file tools resolve a path once via `guardPath` and open exactly that resolved value. `edit` becomes a byte-level splice (a small-file in-memory path plus a two-pass streaming path for large files, with a fingerprint-based concurrency check) and never decodes the file for correctness; `write` uses `writeAtomic` (fsync, preserved mode) instead of a `cat > tmp && mv` script; `read` uses stat/readBytes/listDirectory with a new `line-index.ts` for O(n) sequential paging and an honest `of >=N` at EOF; `grep` pushes exclude/include into grep itself with a grep-specific capture bound instead of a `head` pipe that masks grep's exit code; `send_media` and job-manager read image bytes and spill-file tails directly via FileStore. The executor gained byte-accurate Buffer capture (decode once at close, fixing UTF-8 corruption at chunk boundaries), `stdoutTruncated`/`stderrTruncated` flags, and spill for complete on-disk output; the path guard now always populates `resolvedPath` (even when the guard is disabled) and no longer collapses multi-level-missing directory paths to `<ancestor>/basename`.
- New runtime command `/skills` (list, and `/skills show <name>`) for browsing the workspace skill catalog directly from DingTalk or the TUI, no LLM turn required. Unlike `/help`'s skill listing (now removed), it scans disk directly, so it also surfaces skills that failed the content/frontmatter scan and were silently excluded from `<available_skills>`, along with why.
- Delegation runs and background jobs now emit a best-effort, out-of-band notice independent of the completion wake: a one-line "✅/⚠️ done" receipt lands within seconds of a run settling instead of waiting on the wake turn's own LLM latency, and a long external run also gets a sparse trickle of in-progress notices (its current step, polled from the harness's own streamed output). Controlled by the new `settings.json` key `delegation.notices` (`"off"` | `"settled"` | `"live"`, default `"live"`).
- Inbound image support for DingTalk messages (spec 049), closing both failure shapes of the 2026-08-30 incident: a `richText` image+text message used to drop the image with no log line at all (so the model truthfully answered "I received no image"), and a pure `picture` message was discarded with an `empty message` warn. Images now travel the full path: the transport exchanges each `downloadCode` through the two-step `messageFiles/download` API, sniffs the MIME type from magic bytes, and persists the file under `<channelDir>/inbox/`; the runner base64-encodes it into the turn as a native SDK image part (the same `prompt`/`steer` pathway `read` already used for local files), gated on the resolved model's declared input capability — re-checked after a model-fallback switch, so a vision turn that falls back to a text-only model gets a visible "image excluded" notice carrying the on-disk path instead of the provider's silent `"(see attached image)"` substitution. Downloads run on a per-channel ingest queue outside turns, so a slow download cannot be overtaken in delivery order by a later text-only message, and a busy channel queues the image rather than rejecting it as empty. Text keeps `[图片N]` markers where each image sat. No failure is silent: download failure, unrecognized format, or the 5MB cap (deliberately the same ceiling `read` applies to on-disk images) all leave a graceful marker plus the persisted file for later inspection. `inbox/` intentionally has no cleanup job — retention over cleanup; a slash command combined with an image in one richText payload remains out of scope.

### Changed

- **Tool schema partitioning (spec 046).** A tool's parameter set is now exactly the fields its one call shape needs, so illegal field combinations are unrepresentable instead of runtime-rejected. `task_manage` splits into five independent tools — `task_list`/`task_create`/`task_update`/`task_close`/`task_verify` (`progress` and `set` merge into `task_update`, branching on whether `note` is present; each id-bearing tool keeps the same per-task serialization the dispatcher used to apply centrally). Delegation splits into `subagent` (a configured role, no override fields) and `subagent_inline` (a one-off executor carrying every field a role file would otherwise supply), gated by `tools.subagentInline.enabled` (default on); `paths`/`name`/`returns` and the `ARTIFACT:` marker protocol are dropped. Flow knowledge moved out of schema descriptions into the playbooks that already cover it. Every downstream consumer of the old names is synced: registry/presentation/details, the effect ledger, prompt-section gating, task-commands diagnostics, task-driver wake text, playbooks, the eval harness, and the user-facing docs.
- `skill_manage` becomes the read-only `skill` tool (`list`/`read`); authoring moves to `write`/`edit`. Skill reads now go through `checkPathGuard` (fixing the symlink-escape gap) and the path-guard `skills/` exception covers writes; `scanSkillContent` moved from write-time to catalog-load time, so a failing skill never reaches `<available_skills>` or the skill list. Tool-call labels are dropped from all 16 tool schemas and derived deterministically at runtime (new `presentation.ts` `describeToolCall`) for session events and sub-agent progress; persisted labels (bash async jobs, sub-agent runs) are derived from command/task text instead of being model-supplied.
- Mechanical hardening sweep: `settings.json`, `.channel-meta.json`, the memory scaffold files, and the event invalid-marker now go through `writeFileAtomically`, so a crash mid-write can no longer truncate them in place. Recurring duplicate helpers collapsed to one authoritative implementation each (`formatDuration`, `clipText`, `isRecord` split from array-accepting behavior into `isPlainObject`, `hasMeaningfulExchange` — the two prior versions could reach opposite conclusions on the same short transcript, `recencyBoostByAge`, `formatBlockMessage`, `normalizeSafeId`/`resolveSafeIdPath`). The local-time vocabulary now covers channel-runner's `eligibleAfter`, the usage ledger's monthly bucketing (UTC → local calendar month, matching its own `formatLocalTime`-stamped entries), and several bare `Date.parse` call sites.
- Upgraded the pi dependency group (`pi-ai`, `pi-agent-core`, `pi-coding-agent`, and `pi-tui`) to `0.84.3`. The TUI now uses `TuiMainScreen` and explicitly disables LaTeX rendering to preserve the previous display behavior. Model switches retain pi 0.83 thinking semantics across fallback and session rebuilds.
- A wake a human is actually waiting on (a delegation or job completion) now renders the resulting turn's progress like a normal message, instead of the silent `"none"` style reserved for autonomous check-ins (task-driver polling, scheduled events).
- A completion wake whose task could not be activated (not `waiting`) now still reaches a normal turn unless the task is already `active` and therefore driven by something else (e.g. a sibling wake in the same fan-out) — previously it was dropped unconditionally, which could lose the result for good once the task had finished, been archived, or been disabled.
- A delegation's completion wake carries up to 6,000 chars of the reply (up from 2,000), says so when it still had to truncate, and — for a `mutates: "write"` run — includes a `git status --porcelain` summary of what changed, so the reader does not have to spend its own first tool call finding out.
- `/subagents roles` now shows each role's `model` and `thinkingLevel` in both list and detail views. List rows use four fixed unlabeled positions — `runtime`, `mutates`, `model`, and `thinking` — with raw values or self-explanatory placeholders (`default`, `CLI decides`, `default medium`, `not set`) as applicable. The external role model line in the detail view is now always rendered instead of only when declared: a declared value is shown as-is, while `CLI decides` identifies the CLI as the source when it is omitted. Internal roles show the effective `medium` default when `thinkingLevel` is omitted, while external `work` dispatches remain unset and only `verify` falls back to `medium`.
- Raised sub-agent execution budgets, which were truncating real runs. Across 115 observed run records the wall-clock timeouts landed almost entirely on the worker role (4 of 25 runs hit the 1800s cap; three more finished at 1699/1360/1080s), and internal budgets were equally tight (a successful git-committer run needed 12 turns / 24 tool calls; a routine explorer search used 18 calls). Hitting the cap is asymmetric — an internal run keeps only a 60s convergence turn with no resumable transcript, an external one is SIGKILLed outright — and the time and tokens are already spent, so the defaults now err generous: internal 24 turns / 48 calls / 300s → 32 / 96 / 600s, external wall clock 1800s → 3600s, the `deep` preset raised to 64 / 160 / 1800s / 300 calls, and the bundled role templates reset at 3× observed p90 (worker/builder 5400s; planner/reviewer/documenter 3600s). Runaway runs are caught by progress notices and `cancel`, not by a cap that also killed normal work. `maxToolCalls` stops here: the internal path has no context compaction, so raising it further would trade the soft "budget hit but still converges" failure for a hard context overflow.
- Structure-preserving quality pass (net +839/−825, tests untouched in behavior). Seven families of duplicated implementations collapsed into single shared ones (enum parsers in subagent discovery, markdown section scans, config loaders, small utilities moved to `src/shared`, usage accumulators). The two longest functions were split: `dispatchSubAgentRun` (628 lines) into external/internal halves with a shared prelude, and the 533-line inline `DingTalkHandler` literal inside `createRuntimeContext` into `createDingTalkHandler(deps)`, with late-declared mutable closures passed as getters so no stale snapshot is captured. Fake config layers removed: `getTaskDigestSettings`/`getTaskDriverSettings` replaced by direct constants, dead `atomic-file` params dropped, empty wrappers removed, the `agent/index.ts` barrel deleted. Legacy task migration (#17) is marked for retirement at v0.9.3 — header note and pointers only, no code deleted yet.

### Fixed

- Task-owned event ids are parsed by the last dot, not the first. `TASK_ID_PATTERN` allows dots in a task id, but the orphan-detection watcher and `cleanupTaskEvents` both split by hand: for a task id like `v1.2-release` the watcher misread the id as `v1`, found no such task file, and silently deleted the still-owned periodic event on its first trigger; `cleanupTaskEvents` had the mirror bug, where closing task `v1` deleted any sibling task's events whose id happened to start with `v1.`.
- Durable-dispatch retries for structured wakes are now capped and backed off. `markRetryable` (used when a job/subagent completion wake's claim or finish step throws — e.g. disk full, permissions) reverted a record straight to "pending" with no backoff, so the 30s drain loop retried the same deterministic failure forever while `archiveIncomingMessage` kept growing the channel log on every redelivery. Records now use exponential backoff (30s, capped at 10m) keyed off the delivery count, and a `MAX_DELIVERIES` poison-pill limit (shared with the lease-expiry path) marks a record "exhausted", keeps it on disk for inspection, and notifies the channel once instead of retrying past it.
- The grep tool's `glob` parameter is now shell-escaped before being passed to `grep --include`, matching the pattern and path. The executor runs commands through `sh -c`, so a model-supplied glob containing shell metacharacters (e.g. `*.ts; rm -rf x`) would previously have executed as an extra command instead of simply matching nothing.
- **Channels whose id contains `/` (every base64 DingTalk group id) were silently losing state that was keyed by path.** Sub-agent run records were written under the raw channel id, nesting them one directory deeper than the startup scan ever looked — a restart silently abandoned every delegation run of every such channel: unsupervised, unsettled, unbilled, with no wake ever reaching the channel. Memory maintenance state had the mirror bug (reads and writes agreed, so the cadence was kept, but the channel was invisible to state-derived discovery), and task-driver/event routing plus channel discovery had the same path assumption (a channel reachable both by its real id and its escaped directory name was maintained — and its tasks dispatched — twice per cycle). All state paths now go through the escaped channel directory, startup reconciliation reads the lossless channel id from the records themselves, and legacy files are migrated on first write/startup. Upgrade note: the first start after upgrading re-adopts previously stranded run records — internal runs settle as lost and wake their channels, so affected groups may receive a batch of belated "delegation lost" notices. That is the settlement they were owed at the original restart.
- Six robustness and security gaps from a code review pass. Log redaction now replaces the value whole (letting it swallow the auth-scheme word) instead of guessing the separator from the match, so a secret containing `:` (`token=abc:def`) no longer leaves its first half in the log next to the previous `Bearer` pass-through. Bare timer promises (job-manager sweep, durable-dispatch drain, events watcher) now catch their rejections, and a daemon-wide `unhandledRejection` backstop logs, flushes, and exits instead of dying silently. Unrecognized `settings.json` enum values are dropped on load with a warning — a typo in `logging.level` previously made every threshold comparison `NaN` and silenced the log entirely. Preventive compaction now uses the script-aware token estimator instead of a flat chars/3 ratio that undersized Chinese input ~3× and let oversized turns skip compaction. The glob matcher's regex compiler (32s of catastrophic backtracking on a 19-char pattern like `*a*a*a*a*a*a*a*azzz`) is replaced by a structured segment matcher, equivalence-checked by differential testing before removal.
- Built-in commands are guarded against an unready session. `/help` and `/context` read prompt templates from the session runtime, which is built asynchronously after the runner is constructed and cached — so the first slash command for a fresh channel, or the first after a daemon restart or LRU rebuild, could crash with `Cannot read properties of undefined (reading 'promptTemplates')`. `handleBuiltinCommand` now awaits session readiness, and the synchronous `isKnownSlashCommand` on the dispatch main path degrades to the static catalog + skills instead of throwing.

### Tests and release

- Rebuilt the end-to-end suite around a deterministic layer (spec 048): an in-process scripted mock provider (content-routed, order-independent, with hold/release/fail controls) lets ~29 full-stack mechanism cases run offline at zero API cost — slash commands, steering, session resume across restart, memory redaction, task lifecycle through real driver wakes, delegation verify/settle chains, job and model-fallback chains, command/network/path guards and audit logging, and wake authenticity (a forged `[SUBAGENT:]` text does not activate a task). `npm run test:e2e` is now this deterministic layer; real-model smoke cases moved behind `npm run test:e2e:live`. The rebuild immediately surfaced (and the fix above closes) the `/help` cold-start crash, which had been masked by the previously red suite.
- Added `docs/leverage/` — practitioner notes on getting more output from Pipiclaw (trigger/acceptance/context ownership, and making mistakes cheap instead of rare). They carry opinions, not behavior contracts.

## [0.9.1] - 2026-08-25

### Added

- Added `subagent_manage op=show`, the model-facing counterpart to `/subagents show`, so a failed external run can be self-diagnosed instead of guessed at. Completion wakes now also report how many sibling runs for the same task are still running, so a fan-out of K runs no longer needs a separate `op=list` poll per wake.

### Changed

- `/memory pending` is replaced by `/memory recent`, which lists the last 7 days of actual `MEMORY.md` write/rewrite/expire/forget activity read from the review log (the old command listed model-suggested-but-never-implemented "pending suggestions," a field with no writer). `/memory status`'s "Pending suggestions" line is replaced with a "Last 7d: +N written / -N dropped / -N expired" summary.
- Memory recall now borrows the previous user turn as scoring-only context when the current message's own tokens can't clear the lexical evidence bar — a pure deictic follow-up ("上次说的那个安排，代号是什么来着？") used to always miss since it carries no informative words of its own. Only applies when the current query alone would retrieve nothing; a query that can already stand on its own is scored exactly as before. Never affects the injected prompt text or the recall query fingerprint, only which candidates are considered.
- Recall's structural score now factors in how often and how variedly an entry has actually been recalled (`recallCount`/distinct query fingerprints) and its extraction-time `necessity` rating, with a small penalty for agent-learned (not user-saved) entries nobody has asked about in 90+ days. Capped at ±10% of the score — lexical evidence still decides who makes the shortlist; this only decides ordering within it.
- Memory recall's per-turn read path no longer reconciles `.memory/entries.json` against its own (possibly stale) candidate snapshot — reconciliation is now exclusively a write-path responsibility (`applyChannelMemoryOps`, `rewriteChannelMemory`, `/memory` commands), removing the one place a read could race a concurrent write and leave metadata pointing at an already-changed file. Metadata syncs that would produce byte-identical output now skip the disk write entirely.
- Command replies now follow one reply convention (documented in `AGENTS.md`): no `#` headings or 2-space continuation lines, Chinese UI text throughout, and an explicit title/markdown so replies stop showing as "Bot" in DingTalk's conversation list. `CommandSpec.subcommands` is the single source for `/help` and each module's usage text; list outputs (`/tasks`, `/events`, `/memory`, `/tasks doctor`) pass through a shared length cap with line-boundary truncation and a mandatory next-step hint; `/tasks show` and `/subagents roles <name>` show a head snippet instead of dumping whole files. Added runtime `command.completed`/`command.failed` event logging.
- **All eight runtime playbooks rewritten against the code they describe.** The governor `control` example now matches the real serialized shape (single-line JSON with the required `at`); advisory-vs-enforced verification strength is stated per the actual rule; the file map respects the project boundary and marks transport-intercepted commands as user commands rather than model actions. Cross-cutting rules (`waitingFor` semantics, idempotent closure, don't-copy-into-workspace) are each defined once with routing elsewhere, and the "async completions wake this channel — end the turn instead of polling" rule moved into the system prompt's Working Contract. Filled gaps: inline delegation, `send_media`'s real constraints, `memory_manage`'s `supersedes` protocol, and the four per-turn injected context blocks as reading step 0.
- **Task control v3 (task-mechanism subtraction).** Task control frontmatter was slimmed to the fields that actually carry authority. Dead provenance (`createdBy`/`sourceMessageId`/`createdAt`) and the annotation-only `recurrence` field are gone, and per-task `usage` counters plus the `/tasks stats` command are removed — the `/usage` ledger is the authoritative account, and its entries now carry an optional `taskId` with per-task aggregation. The attempt-budget/generation machinery (`budget.maxAttempts`, `usage.attempts`, claim/finish bookkeeping, `wakeHandoff`, `blockedReason`) is deleted: `taskBudgetViolation` now checks only the deadline (real user intent rather than a guessed number), wake activation is idempotent by construction, and a process-memory wake-count ceiling (`MAX_WAKES_PER_CYCLE`) replaces the attempt budget as the runaway backstop. Task control version bumped to 3 with strict parsing; an unparseable control block fails open to `controlReadable: false` and is left to `/tasks doctor` repair, while legacy migration is version-gated and self-heals on every startup (the `task-migration.done` marker and its bootstrap plumbing are gone).
- **Task verification converged to a single path.** `request-verification` is deleted, eliminating the P0 deadlock where a task parked with `waitingFor: "verification"` could never be reactivated by the completion wake, which only matched `"external-signal"`. Dispatching a `purpose=verify` sub-agent now parks the task exactly like any other delegation; the same completion wake reactivates it and `task_manage verify` imports the attestation — no special lifecycle status, no durable-checker callback. `verify`'s gate is the attestation's own `taskId` binding rather than model-written frontmatter, `TaskVerification` shrinks from seven fields to three, and `complete` compares the attestation directly against the task's current body hash. `waitingFor` is now purely diagnostic display text, and `/tasks doctor`'s parked-task rules collapse into one uniform check.
- Made compaction subordinate to new user work. A message arriving while context summarization is running now cancels compaction and is retained as the next normal turn instead of steering a disconnected agent loop or recursively starting another compaction.
- Made DingTalk `/new` an out-of-band session boundary. It bypasses the busy check, the old SDK session, and the old channel queue; creates and commits a header-backed empty session atomically; then retires the previous runner, queue, delivery context, and card without waiting for the old provider request. Consecutive resets are serialized per channel, while outgoing-session memory consolidation continues in the background.

### Fixed

- **Any conversation window that called a tool (`read`, `bash`, etc.) silently discarded every durable memory write.** A window-level `hasExternalToolContent` guard, meant to keep untrusted tool output out of long-term memory, sat on top of a stronger guarantee that already strips all `toolResult` messages before the extraction prompt is built — but it applied to the *whole* window, so it also blocked the model's own trustworthy text whenever a tool happened to run in the same window. In practice this meant memory extraction only ever worked on tool-free conversations, which is why users kept losing facts stated in the same turn as a file read or command. The guard is removed; a new required eval (`M-write-04`) and regression test pin the fix.
- Review-log entries for memory writes now record the real durable/probationary candidate counts (`durableCandidates`/`probationaryCandidates`) alongside the applied-entry count, so a write that gets deduped away is still visible in `memory-review.jsonl` instead of leaving an empty action array.
- The `MEMORY.md` cleanup shrink-guard now protects small files too (previously it only checked entries once the file exceeded a size threshold, so "four short Update blocks" — the most common cleanup input — passed through unguarded) and refuses any cleanup output that drops a user-explicitly-saved entry.
- Memory recall's LLM reranker now floors an empty selection at the local top-1 match instead of returning nothing — the shortlist it reranks has already cleared the lexical evidence bar, so "select nothing" was discarding memory the user is very likely to want back.
- Sidecar usage (tokens/cost) is now recorded for aborted/timed-out memory LLM calls too, not only successful ones, so `/usage`'s sidecar line no longer silently under-reports failed rerank/extraction attempts.
- `HISTORY.archive.md` is now append-only with 4MB rotation (into a single `.1` generation) instead of a full read-modify-write on every history fold, which was O(n²) over the file's lifetime and had no size cap.
- Channel memory backups (`.memory-backups/`) now keep 10 generations instead of 5 — at the default 6-hour structural-maintenance cadence, 5 only covered ~30 hours.
- Memory extraction's "current entries" prompt section now switches to a similarity-filtered view once a channel has more than 40 durable entries (top-20 most relevant to the current conversation, plus every user-saved entry regardless of relevance), instead of always rendering the full list and letting the 8000-char clip silently drop the tail. Below 40 entries nothing changes.
- `memory_manage save` now checks for a similar existing entry before writing a second, possibly-contradictory fact (e.g. "we use npm" already stored, then "we use pnpm now"): it reuses the same recall pipeline `search` already uses, and if it finds a high-confidence match it declines to save and asks the model to re-issue the call with `supersedes` set to the conflicting entry's id (or `"none"` to keep both). Previously the only way to avoid two contradictory durable entries was for the user to explicitly say "forget the old one" first.
- `evals/harness/worker.ts` failed to build (`createRuntimeContext` became async in an unrelated same-day refactor, but its caller wasn't updated), which broke the entire behavior-eval harness. Fixed with the missing `await`.
- Internal verify's run record hardcoded `verificationStrength: "enforced"` while the attestation for the same run could say `"advisory"`, so the completion wake and `subagent_manage` displayed a strength the attestation disproved. Both now share one computed strength — a built-in verifier is `enforced` only when its role also dropped `bash`.
- Under `boundary: "project"` the channel's own directory (`SESSION.md`/`MEMORY.md`/`HISTORY.md`/`tasks/`) fell outside every allowed root, so a task wake telling the model to open `tasks/<id>.md` would be refused by the path guard. Added a runtime-granted channel-directory exception (reads throughout, writes only under `tasks/`), scoped to the current channel and not inherited by sub-agents; the guard's block reason now names the roots actually in effect instead of suggesting a retry that can never succeed.
- Command-subsystem review fixes: slash-command echoes and archived command text are marked `skipContextSync` so they are filtered out of memory extraction instead of being memorized as if the user had said them; TUI session commands (`/model` etc.) typed while a turn is running are handled as steering instead of being injected into the running turn as literal text; `/skill` validates its target against the live skill roster; `/events delete` echoes what it deleted; `sendPlain` failures are logged; the `/tasks stats` ghost advertisement is gone.

- Hardened delegation security. Working-directory boundary checks compare realpaths, so a symlink inside the project root can no longer point an internal agent's `projectRoot` — or an external process's cwd, which bypasses the path guard entirely — outside the project; `subagent_manage follow_up` re-checks the current boundary (since `/project` can move it after dispatch) and re-validates task length. `verificationStrength` now reflects the run's actual tool set (the default set still includes `bash`, which writes files just as well) and is surfaced at `verify` and `complete`. Workspace-unchanged checks fail closed when neither a subject hash nor a git-state pair can be compared, instead of letting a PASS through with zero evidence. A delegated agent's own output is fenced and labeled as untrusted data in the completion wake.
- External sub-agent processes no longer inherit likely-credential environment variables (`*_API_KEY`/`_SECRET`/`_TOKEN`/`_PASSWORD`, `DINGTALK_*`) by default; a role can restore any variable via `env:`.
- A settled run's now-empty artifact directory is cleaned up instead of lingering forever.
- Bounded standalone compaction-summary input according to the model context window, with conservative unit and character ceilings and head/tail retention. Oversized middle content is omitted only after durable channel memory has been refreshed, preventing provider `Prompt too long` failures from repeatedly wedging the channel.
- Prevented late delivery from a retired turn from overwriting the response of a newly created session. If the new session cannot be committed, the active pointer and old runner remain authoritative and `/new` returns an actionable retry message.

### Tests and release

- Added regression coverage for the full `purpose=verify` chain through the real wake path (register/settle → claim → verify → complete), verification outcomes, `subagent_manage`, and restart adoption.
- Refreshed the task and delegation docs, and recorded the two driving review reports (`docs/reviews/2026-08-23-*.md`) as history.
- Added regression coverage for oversized compaction input, interrupting compaction with new work, busy-time `/new`, atomic fresh-session persistence, and detaching a wedged runner and its pending queue.

## [0.9.0] - 2026-08-17

### Added

- Added a unified sub-agent run lifecycle shared by internal and external runtimes, with idempotent settlement, usage accounting, completion wake-ups, cancellation, and a 120-second synchronous grace window. Long-running delegations continue asynchronously, and `/stop` no longer kills an already-dispatched run.
- Added external-agent support for Claude Code, Codex CLI, and arbitrary executables. The harnesses cover argument assembly, NDJSON/stream-json parsing, detached process orchestration, restart reconciliation, and follow-up continuation for resumable Claude Code and Codex CLI runs.
- Added the `subagent_manage` tool and `/subagents list|show|cancel` control surface, plus workspace write leases, per-channel and global in-flight concurrency caps, and a guard preventing agents from writing their own `workspace/sub-agents/` authorization files.
- Added structured wake provenance for sub-agent and background-job completion wakes. Producers stamp a trusted `internalWake` envelope with a durable dispatch id, and plaintext `[JOB:]/[SUBAGENT:]` text is treated as an unauthenticated candidate claim. Verified/trusted predicates stop copied text or an external agent's stdout from forging a wake that advances a task.
- Added two-phase claim→finish wake consumption with durable one-time markers, per-queue serialization, and atomic task activation that rolls back if the transport rejects the turn. Unverifiable or duplicate wakes are dropped, and the durable dispatcher re-delivers when consumption did not finalize.
- Added a durable per-channel active-session reference so `/new`, fork, and switch selections survive daemon restarts. Session files are materialized before the reference is committed, making the first user entry durable as well.
- Added optional per-channel project scopes through `security.json` `projectAccess` policy and `/project`, `/project set`, and `/project reset`. The selected root is frozen for a runner generation and consistently feeds prompts, built-in tools, jobs, sub-agents, and audit records; project changes are rejected while turns or delegated work are active.

### Changed

- The existing `subagent` invocation surface now works with configured external roles as well as internal roles. Asynchronous runs return a `runId` and wake the channel when they finish; task records can wait for an `external-signal`.
- Verification and artifact subject hashing now account for untracked-file content. Internal verification keeps enforced write protection, while external verification is explicitly advisory and reports workspace changes for follow-up review.
- External-agent dispatch is now a hard audit gate: the `external-agent` audit record is written strictly (throwing on capacity/IO failure) and awaited before any child process is spawned, so a run cannot start unrecorded.
- Host-wide admission now serializes sub-agent registration to close the cross-channel concurrency boundary; workspace write leases are released on every setup-failure path, including follow-up pre-spawn failures.
- `killProcessGroup` no longer skips `SIGKILL` when a detached descendant keeps the process group alive; the external run now honors the cancel window between register and spawn and reaps the process group on every settle.
- Usage accounting now keeps entries marked cost/usage unknown and discloses the unknown counts on render, so "unknown" no longer reads as "free".
- Unified external sub-agent settlement and verification across live, cancelled, timed-out, and restart-reconciled runs. Partial output, usage, session ids, verification attestations, and estimated durations now survive every settlement path, while launch failures are reported in the dispatching turn with actionable diagnostics.
- Refined bundled sub-agent roles and external harness argument assembly. Claude Code receives the mapped effort level, Codex CLI recognizes existing model and reasoning config in every supported spelling, structured harnesses reject shell mode, and role permission/resource declarations now match their documented responsibilities.
- Replaced the frequent host-wide run sweeper with a daily seven-day retention pass that removes run records and runtime-managed artifacts together. Restart recovery now probes adopted processes immediately, reconciles persisted cancellation, and schedules deadline checks without polling.
- Reduced idle runtime I/O: memory maintenance filters channels through cheap due-time gates before constructing runtime context, reacts to enablement changes without restart, and deduplicates gate-skip logs per job; durable dispatch drains newly created records directly and persists running-lease renewal only after half the lease has elapsed.
- Consolidated runtime ownership so there is one authority for each long-lived object. `prepareAppServices()` now owns the single app-level `PipiclawSettingsManager`, which is injected into the runtime context and every `ChannelRunner` instead of each constructing its own; `runner-factory` dropped its redundant process-level runner cache in favor of the daemon's runtime map, which is now the sole cache and backed by a real `AgentRunner.dispose()` plus bounded LRU eviction (`MAX_CACHED_RUNNERS=50`).
- Introduced a transport-neutral `ChannelEvent` (`runtime/channel-event.ts`); `DingTalkEvent` becomes a `type` alias of it and synthetic-wake producers no longer fake an empty `conversationId` (the field is genuinely optional now). The `DingTalkEvent` export stays stable for embedders.
- Removed roughly 300 lines of dead `settings.ts` compatibility stubs — no-op `AgentSession` methods and the unused `PackageSource`/`ThinkingBudgetsSettings`/`Settings`/`TransportSetting` types.
- Unified empty `UsageTotals` construction through a single `createEmptyUsageTotals()` in `shared/types.ts`, replacing duplicated literals and helpers.
- Made `withToolDetails` the sole place that stamps a tool result's `kind` (per AGENTS.md); hand-written `kind` fields are stripped from every tool, and `SubAgentToolDetails` is split into construction-time fields plus a post-wrap consumer type.
- Moved `task-events.ts` and `task-schedule.ts` from `shared/` into `tasks/` to match their sole consumer domain and fix the dependency direction.
- Project-aware path guards now confine Pipiclaw file tools to the selected project root when `projectAccess` is configured. Persisted selections fail closed if their directory disappears, a symlink target changes, or the root falls outside the operator's updated allowlist; the UI distinguishes application-level path enforcement from a host-provided system sandbox.
- Refreshed sub-agent documentation, delegation playbooks, architecture notes, and copyable role examples for internal and external workflows.

### Fixed

- Hardened delegation consistency around invocation-field validation, external memory disclosure defaults, follow-up role fingerprints and context envelopes, workspace lease ownership, process-tree cleanup, and completion/verification reporting.
- Aligned progress-entry glyphs with tool-call counting and delivery status markers.
- Repaired sessions interrupted by a daemon restart before an assistant response or tool result was durably recorded. Startup appends explicit aborted/error records to restore a valid provider transcript without replaying potentially completed side effects, while ambiguous session shapes remain blocked for manual inspection.

### Tests and release

- Added coverage for run lifecycle and idempotency, asynchronous dispatch, all three external harnesses, restart/follow-up behavior, discovery and command surfaces, workspace leases, write denial, and tool integration.

## [0.8.11] - 2026-08-07

### Added

- Upgraded the Pi dependencies to 0.83.0, added explicit `streamFn` to every `Agent` constructor, and aligned `typebox` to `^1.3.7`.
- Tasks now support an optional `## Plan` section with derived current-step tracking, four step states, DoD references, plan progress in task capsules and agendas, and doctor diagnostics for uncovered or invalid references.
- Background memory consolidation now writes high-necessity candidates durably and high-confidence medium-necessity candidates to a capped 30-day probation tier. Recalled, duplicated, or superseded probation entries are promoted; expired entries are invalidated and can be relearned.
- Added configurable LLM proxy support for the daemon and TUI, with Pipiclaw-specific environment variables taking precedence and invalid or unsupported proxy URLs falling back to a warned direct connection.
- Added the channel-less `pipiclaw auth status|login|logout` CLI for OAuth, API-key, and device-code provider authentication, with headless options, safe cancellation, and explicit exit codes. Credentials are never accepted through DingTalk `/login`.

### Changed

- **Task autonomy v2 (spec 038).** Removed task-level external approval and the `/tasks approve` flow. Active tasks now use `active` | `waiting` | `sleeping`; pause is orthogonal, one-shot tasks archive on completion or cancellation, and recurring tasks return to `sleeping`. Verification remains independent. Tasks now represent standing delegation within their goal, tool, credential, and security bounds.
- Reduced hot-path I/O and repeated computation: memory activity is batched, search tokenization and recall normalization are cached, path and command guards avoid repeated work, large reads are bounded at the source, usage reports use asynchronous mtime-aware caches, and background task digest work overlaps with recall. Streaming archive paths no longer create directories per progress update, and plain messages share the common robot-message delivery path.
- Collapsed the runtime playbooks to planning and driving, moved delegation into a standalone `agent-delegation` playbook, and added the design-philosophy guide and related documentation links.

### Fixed

- Stabilized task scheduling, task lifecycle, and `/stop` behavior in the regression suite.
- Fixed the build pipeline deleting compiled `dist/playbooks/catalog.js` and `catalog.d.ts` while removing stale Markdown assets. It now removes only obsolete Markdown files, so installed commands including `pipiclaw --version` work correctly.

### Tests and release

- Added separate recall/precision evaluation grading and new memory and capability cases, and hardened evaluation gates and reports.
- Hardened release automation with tag checkout verification, package-version/tag consistency checks, tarball checksums, and duplicate-run protection.

## [0.8.10] - 2026-07-30

A substantial release developed across six betas (beta.1–beta.6). The headline moves: the task-governance and `settings.json` surfaces were deliberately slimmed (specs 035/036), the package barrel shrank to only what it actually supports, the memory maintenance pipeline consolidated to three jobs, the interactive surface is Chinese throughout, and a full static-review hardening pass (55 findings) landed. Two large slimming passes removed roughly 950 lines (the memory pipeline, across 36 files) and 395 lines (task governance) from `src/`.

### Added

- Channels now have names. The DingTalk transport reads the `conversationTitle` every group message already carries (a DM falls back to the sender's nickname) and puts it on the event, so `ChannelContext.channelName` — and with it the structured logs — stop reporting the raw `group_cid...` id. The names are collected into a new runtime-maintained `workspace/CHANNELS.md`: one row per channel with its id, name, last human message, and a `主题` column. It is both the operator's map of an otherwise unreadable workspace and the agent's answer to "what other channels are there?" (`runtime-orientation` playbook points at it). Only real inbound messages are recorded — scheduled events and task-driver wakes are deliberately excluded, since counting them would make every dormant channel look active and destroy the file's only signal. Writes are immediate for a first sighting or a rename and debounced to at most once per 5 minutes for a timestamp-only change, with a final flush at shutdown; every rewrite re-reads the file first, so a hand-written `主题` and rows for channels this process never saw are preserved verbatim.
- Added `/tasks set <id> <wake|next|priority|attempts|deadline> <value>`: a direct one-field edit instead of spending a full LLM turn to change a wake time or an attempt budget. The value is the rest of the line (so a `next` action can be a sentence) and an empty value clears the field. Validation is not duplicated — `wake` reuses the ledger's ISO8601 rule and the rest goes through `applyTaskControlPatch`, the same function `task_manage set` uses. Status transitions, verification, and approval stay with `task_manage`, whose state machine owns them.
- Added a recurring-only `task_manage skip`: de-duplication cycles skip DoD/evidence checks and drop straight back to dormant.
- `/tasks` now surfaces the current and last cycle, the next wake, and the host timezone (the driver stamps the actual timezone at startup), and `costKnown` distinguishes "genuinely free" from "model pricing unavailable," so a missing price tier surfaces as `unavailable` instead of a misleading `$0.0000`.

### Changed

- **Task governance slimmed (spec 036).** Per-task token/cost/wall-time budgets collapse to a single `maxAttempts` (default 12; a lifetime budget for one-shot tasks). Cost stays observable in `usage` and `/tasks stats` but is no longer enforced per task. The `parent`/`dependsOn` relation graph is gone entirely, retiring four separate cycle-detection implementations; task ordering is now expressed human-readably in the body's Manual/Goal or via `wake`, and `done`/`skip`/`cancel` no longer gate on children. Task-owned worktrees and the `subagent isolation` parameter are removed (sub-agent invocation surface 15 → 14); if you need an isolated checkout, create it on the host and pass the path as an ordinary working directory. Verification collapses from two modes to one: `mode: "evidence"|"independent"` becomes `required: boolean`, and the self-attesting evidence branch (where `done` wrote its own `status: "passed"`) is removed so evidence can no longer masquerade as a verification pass — with one behavior change, that tasks marked `sideEffects: "external"` now default to requiring independent verification. `sideEffects` itself becomes binary (`read-only` and `workspace` merge). The attestation file keeps its anti-forgery core (runId/taskId/verdict/bodyHash/subjectHash plus the `done`-time re-check that stops a hand-written "passed"), drops three write-only fields (`outputHash`/`agent`/`model`), and the `subjectHash` failure semantics are unified to fail-closed on both sides. Existing task files keep working — unknown keys are ignored on read and canonicalized on next write; `/tasks doctor` reports which tasks still carry retired keys and notes that any `parent`/`dependsOn` ordering intent is no longer enforced. Net −395 lines across `src/`. Beta API note: `SubAgentInvocationOverrides` loses `isolation`/`worktreePath`/`worktreeBranch`.
- **`settings.json` now only accepts product intent (spec 035).** Booleans, enums, and model references stay configurable; every numeric threshold becomes a code constant. Fifteen keys remain — the five model references, the per-module `enabled` switches, the two knobs that decide whether an optional LLM call is worth its tokens (`memoryRecall.rerankWithModel`, `sessionSearch.summarizeWithModel`), `logging.level`, `logging.file.enabled`, and `tui.responseMode`. Maintenance intervals, the durable-write confidence bar, failure backoffs, concurrency caps, task-driver cadence, task-digest size, compaction token budgets, retry delays, recall sizes, and log rotation are no longer configurable. Existing files keep working — retired keys are ignored, and a single startup warning names them so a value someone deliberately tuned does not disappear silently. `docs/configuration.md` loses its 40-row settings table for a short supported-keys table, a retired-keys list, and one honest token-minimization recipe.
- **Breaking (beta API): the package barrel shrank from roughly 90 exported names across 20 modules to 21**, covering the one use case it actually supports — embedding the daemon: `bootstrap` with its option/result types, `DingTalkBot` and its config types, the `ChannelContext` delivery contract, the `paths.ts` constants, and the `PipiclawSettings` type. Prompt internals, memory sidecar/candidates/consolidation/recall/session helpers, sub-agent discovery and tooling, the usage ledger, tool config, the executor, and the command extension are no longer exported; import them from their modules and expect them to move. The deprecated `DingTalkContext` alias is gone — use `ChannelContext`. The concrete win is dead-code detection: `src/index.ts` is a knip entry point, so every name exported there was a blind spot for `npm run deadcode`.
- **Memory maintenance pipeline collapsed from four jobs to three** by merging durable consolidation and the growth review into a single `runMemoryCheckpointJob` on consolidation semantics: one cursor, one interval, one gate. The scheduler now runs only session refresh → memory checkpoint → structural maintenance. This also retires automatic skill promotion: the post-turn review and promotion-signal paths are gone, and skills can only be created explicitly via `skill_manage`. Four timestamp/cursor fields fold into `lastCheckpointAt`/`lastCheckpointEntryId`, growth counters are removed, and the `memoryGrowth` settings block is deleted in favor of a single `checkpointIntervalMinutes` (default 20). Net ~950 lines removed across 36 files.
- **`subagent` invocation surface narrowed from 20 parameters to 15 (spec 034)**, so delegating means describing a task rather than configuring a runtime. The four numeric budgets collapse into one `effort` preset — `quick`, `standard`, or `deep` — where `standard` is byte-identical to the previous defaults; `contextMode` + `memory` collapse into a single `context` (`none`/`session`/`relevant`); and `worktreePath` is gone. Sub-agent frontmatter is unchanged and still accepts every precise value. Beta API note: `SubAgentInvocationOverrides` gained `effort`/`context` and lost the removed fields.
- **Interactive surface is Chinese throughout.** `/help` (both command tables, every description, and the surrounding prose), the "no task is running" replies for `/stop`/`/steer`/`/followup`, the steer-queued confirmation, the busy-command notice, the error card, the TUI stop notices, the whole `/usage` report, and every `/tasks` action receipt are translated. Structured report bodies (`/tasks list|stats|doctor`, `/events`, `/status`) deliberately keep their English field labels — they are data columns, not prose.
- **Task-waiting semantics converge on one contract.** A task is actionable only when it is both `waiting` and has a parseable `wake`; a `waiting` task with no wake parks and the driver no longer polls it, while a wake that fails to parse still fails open. The two prior legacy statuses (`blocked`, `awaiting-user`) are mapped to `waiting` at the read layer, so a historically blocked task with no wake now parks on upgrade instead of being polled — semantically identical, and resolvable with `/tasks run`. `/tasks resume` and `/tasks run` now refuse to revive a task that still violates its budget.
- **Effect attribution is per-task rather than per-channel.** A new in-memory effect ledger keys effects by `(channelId, taskId)`; bootstrap diffs the effect counter across each runner turn and attributes the turn's effects to the owning task, so the driver's futile-wake and fast-lane signals and the fingerprint share one definition. The counts stay in-process, consistent with the attempt/futile counters that were never persisted.
- **Task mutations are serialized by a reentrant keyed queue** (`channelDir + taskId`, in `tasks/mutation-lock.ts`), closing the in-process window where `/tasks` (a non-queue command) could race the driver or agent and overwrite each other. `escalate` (governor pause) and `start-cycle` (recurring cycle reopen) go through the shared transition table instead of writing status directly, and reject calls from illegal prerequisite states; `attemptGeneration` — backward-compatible, monotonically increasing, preserved across cycles — replaces timestamp-string equality for claim/release consistency, so a stale dispatch's release can no longer roll back a newer claim.
- **Local time is expressed through one vocabulary.** A new `src/shared/local-time.ts` (`formatLocalTime`/`parseLocalTime`/`parseWakeInput`/`localDayKey`/`localStampForFilename`) is the single source for wake scheduling, memory day-bucketing, and `/usage` windows, fixing UTC day-boundary bugs where local midnight–8am computed the wrong day/month. `wake` now accepts relative offsets (`+2h`/`+45m`/`+3d`) so models never hand-compute timezones, and the on-disk wake format is normalized to the millisecond `formatLocalTime`. Tests pin `TZ=Asia/Shanghai`.
- `/stop` now says what it actually did. Stopping a task-driven turn also pauses that task, which previously showed up only in the log; `handleStop` returns the paused task id and the reply names it along with `/tasks resume <id>`.
- Rolling progress cards keep a standing first line, `⏱ 3m12s · 14 步`, so a long turn is distinguishable from a stuck one when only the last three entries are visible. Rolling mode now replaces the card instead of appending deltas, and the closing summary is Chinese (`完成 · 14 步 · 3m12s`).
- `/usage` reports tokens next to cost, since a local or pricing-less model bills nothing while still consuming context.

### Fixed

- **Channels.** Background workers no longer skip real DingTalk group channels. `isChannelId` carried a charset allowlist (`^(dm|group)_[A-Za-z0-9._:-]+$`) that rejects every base64 conversation id — they routinely contain `/` and `=` — so the memory-maintenance scheduler and the task driver dropped those channels from both their workspace scan *and* their known-channel filter. The predicate now lives once in `runtime/channel-paths.ts`, constrains only what path safety requires, and both workers share it. Channel discovery additionally reads `workspace/CHANNELS.md` first, which is the only place a real id survives a restart (a channel *directory* is the escaped form and cannot be turned back into its id); the directory scan is kept as a coexisting fallback, and directories whose name is the escaped form of an already-indexed id are skipped so no channel is visited twice.
- **Hardening pass (55 findings; full review report at `docs/refer/deep-review-2026-07-27.md`).**
  - *Task lifecycle.* `cancel`/`run` transitions now allow `done` as a starting state (a dormant recurring task can be retired directly; `/tasks run` reopens the cycle). `task_manage set` that changes `schedule` without an explicit `wake` recomputes the wake to the next occurrence of the new rhythm regardless of current state. `cleanupTaskEvents` separates I/O failure from parse failure. A new `/tasks doctor` check flags recurring tasks whose `wake` does not land on any schedule occurrence, with a repair command.
  - *Event scheduling.* A one-shot event whose `preAction` is gated or fails is now consumed and deleted (`deleteAfter`) instead of lingering forever and holding a tool-side quota slot; periodic events still only skip the occurrence. Periodic Cron now sets `protect: true` and `catch: true`. Startup recovery processes files in batches of at most 4, logs a warning per failed file without blocking the rest, and stops after `/stop`. The ~24.8-day one-shot scheduling ceiling is enforced at admission so `event_manage` rejects it at write time.
  - *Memory.* `add` and a missing-target `supersede` now dedupe against the current file and same-batch additions using the existing NFKC/whitespace-fold/case-normalized hash, and the consolidation window keys on `sourceCorrelationId` as a batch idempotency key; `forget` writes the original `sourceEntryIds` into the tombstone, blocking same-window reworded replays. Durable extraction, SESSION update, MEMORY cleanup, and HISTORY folding share one "transcript/memory/history/session are untrusted data, not instructions" input-boundary rule. The review-log path-fingerprint table is a bounded 256-entry LRU; `session_search`'s cache is bucketed by `(channelDir, build args)`; a dead `appendChannelMemoryUpdate` API that bypassed secret redaction and tombstone checks is removed; and `memory/policy.ts` is renamed to `secret-redaction.ts`.
  - *Agent / jobs.* Each channel's earliest-expiring completed job record now gets an `unref`'d one-shot GC timer, so records and spill/exit files are reclaimed without waiting for the next job or a restart. The background-job spill path uses `node:os` `tmpdir()` instead of a hardcoded Linux `/tmp`, with the owner-only `umask 077` unchanged.
  - *Runtime / architecture.* The task ledger parser moved from `shared/task-ledger.ts` to `tasks/ledger.ts`, removing the `shared → tasks` reverse dependency. The DingTalk transport reserves the turn via an explicit synchronous `reserveEvent` hook; idle channel caches get independent periodic reclamation; `enqueueEvent`'s hardcoded limit is extracted to `EVENT_QUEUE_LIMIT`; the format-only module is renamed `config-diagnostic.ts`; and the agent session adapts Pipiclaw settings through the upstream `SettingsManager.inMemory()`.
- An idle daemon no longer pays a real cost on every one-minute maintenance tick — the transcript scan, the incremental source-window build, and the MEMORY.md/HISTORY.md reads all ran *before* the gates that reject almost every tick; they are now memoized thunks the gates evaluate only after the cheap schedule checks pass.
- `bash` large output is spilled with a direct file write instead of a second `sh -c 'cat > file'` process, removing a spawn and a pipe copy of up to 10MB; the spill file is now created owner-only.
- The background-job sweeper probes every running job in one shell invocation instead of one per job, so backgrounding N jobs no longer costs N spawns every 10 seconds.
- `readActiveTasks` caches parsed task files by `(mtime, ctime, size)`; `actionable` is deliberately never cached (it is a function of the clock).
- The usage ledger keeps entries that consumed tokens at zero cost (local models, or models with no pricing metadata) instead of dropping them; only entries with neither tokens nor cost are discarded.
- `awaiting-user` is normalized to `waiting` at the read layer, eliminating the divergent third status value.
- Tool schemas are now soft-budgeted: a `TOOL_SCHEMA_TARGET_UNITS` target and `measureToolSchemas()` cap the tool schema block, `/context` reports the Tools line in units with a target, and an overflow surfaces in Diagnostics.
- Background wakeups no longer live-stream progress. Synthetic dispatch passes a `progressStyleOverride` of `"none"`, so a parked-task nudge or scheduled wake no longer creates and deletes a card in the user's view — the work happens silently.
- A maintenance tick no longer re-reads the task ledger when nothing changed: `SettingsManager.reload()` returns early when the settings file fingerprint is unchanged, and the tools.json-driven tick is memoized.

### Removed

- Three settings that the documentation promised but no code read are gone: `sessionSearch.enabled`, `sessionMemory.failureBackoffTurns` (already marked "Legacy"), and the unused `getCompactionReserveTokens`/`getCompactionKeepRecentTokens`/`applyOverrides` (no callers anywhere, including inside the pi SDK).

## [0.8.9] - 2026-07-22

### Added

- The main agent now supports configurable thinking levels. A new `defaultThinkingLevel` setting drives the base level (default changed from `off` to `medium`, and automatically clamped to whatever the current model actually supports), and a new `/thinking` command lets you inspect available values and adjust the active session at runtime (`/thinking <level>` to set one, `/thinking cycle` to step through them).
- Added a `send_media` tool (spec 030) so the agent can push a local file to the current channel as a native attachment instead of inline text: DingTalk uploads and sends it as an image/file message, and the terminal TUI writes it to disk and prints the path. The tool binds to a transport-neutral `MediaSender` port on `ChannelContext` (no tool code depends on a concrete transport) and is gated to the main path only — never available to sub-agents.
- Made delegation work out of the box and pay back its cost (spec 032). Inline-delegation guidance now renders even when the predefined catalog is empty. `thinkingLevel` is configurable via frontmatter/invocation (defaults to `medium` for `purpose=verify`, off otherwise). Every subagent run gets a `subagent-artifacts/<runId>/` directory with the full output in `output.md`; replies over the unit budget are truncated with a pointer, and a new `returns:"artifact"` mode uses an `ARTIFACT:` marker protocol (downgrading gracefully if missing). Budget-triggered aborts (turn/tool-call/wall-time) now get one tool-free convergence turn to report conclusions instead of discarding all work, bounded by an independent 60s clock. A new `settings.subagentModel` lets delegations run on a different model than the parent, with priority invocation > frontmatter > settings > parent.
- Five productionized, copyable sub-agent templates now ship under `examples/sub-agents/` — explorer, researcher, reviewer, verifier, and git-committer — localized for Chinese workflows with explicit routing and reasoning budgets. Pipiclaw still discovers sub-agents only from `workspace/sub-agents/` (copy just the roles you need); inline delegation and the `purpose: verify` runtime protocol remain available without any named configuration.
- Added the spec 029 task-lifecycle model with six canonical task statuses, a shared transition table, runtime-owned recurring cycle starts, and focused `task_manage` modules for creation, lifecycle, verification, and shared task operations.
- Added a task-governor safeguard that pauses a task after three consecutive accepted wakes with no visible ledger progress, records the escalation, and notifies the user instead of allowing a silent token loop.
- Sidecar tasks gained an optional `repair(error)` callback: when `parse` throws on the first attempt, the task retries exactly once with the returned hint appended to the prompt, so a malformed-but-recoverable sidecar output (e.g. a misspelled JSON key) gets a targeted correction instead of failing outright. Parse failures remain fatal otherwise — a blind retry would reproduce the same bad output — and transient failures keep the standard retry budget.

### Changed

- Task verification and external approval now bind to one canonical contract hash covering the task's Goal, DoD, Manual, Verification, and completion state. Progress notes no longer invalidate a PASS; changes to the contract still require fresh verification and approval.
- Recurring-task cadence is now fully native to task frontmatter: cycle starts dispatch an ordinary task-driver wake, legacy schedule/check-in dual-read behavior is removed after migration, and canonical files are rewritten from legacy statuses on read.
- Unified the tool-result `details` contract and recoverable rejections. Model-resolvable rejections (missing field, unknown id, illegal transition) now raise a `RecoverableToolError` that the tool boundary converts into a normal result carrying `details.recoverable: true` — logged at debug and kept out of the user's chat — while plain errors (guard refusals, approval gates, corrupt state, real faults) stay visible. `kind` is no longer hand-written per tool: `buildToolSet` stamps it from the registration name so every result conforms by construction. The per-tool `## Available Tools` prompt section was dropped (~180 prompt units/turn, redundant with each tool's own `description`), removing the now-unused `hint` plumbing.
- Reworked memory recall and durable-memory extraction for quality. Recall scoring is now evidence-based rather than coverage-based: candidates are admitted on weighted specificity mass against an absolute threshold, so a detailed message no longer collapses recall the more context the user gives, and Chinese now emits overlapping trigrams so dictionary-shredded compounds (e.g. 包管理器) still match verbatim; model rerank narrows to a 3s budget and only fires when the shortlist overflows with no clear local winner, failing open to local ranking. Boundary consolidation, idle consolidation, and the growth review now share one extraction prompt, JSON schema, and confidence gate (`extraction.ts`) — previously two of the three applied no confidence bar at all — and rejected candidates land in `memory-review.jsonl` as skipped while their source material stays in `HISTORY.md` and cold storage.
- Reconciled documentation drift and restructured the runtime playbooks around subject rather than task. Fixed the task-lifecycle enum and governor outcome in `architecture.md`, removed references to a nonexistent "escalated" state in the ops troubleshooting checklist, and unified the two `escalateTask()` call sites on one log message (`paused (governor)`) so ops search does not miss the budget/dependency case. Task-specific playbooks drop from 7/9 to 4/9 (task-recurring merges into task-planning, task-repair into task-driving), with new `background-jobs.md` and `outbound-media.md` playbooks and the contract-hash semantics de-duplicated into `task-closeout.md`. Added `docs/tools.md` (a capability/toggle/subagent-visibility matrix for all 14 tools), `docs/memory.md` (a user-facing view of the memory layers), and `docs/README.md` (an index grouped by user/operator/developer); the playbook directory listing is now single-sourced in `runtime-playbooks.md` with a test asserting the two stay in sync. Also deleted the dead, unreachable `modes` filtering mechanism and dropped the stale comment pointing at the retired `tasks-pending.mjs` sensor.

### Fixed

- Fixed recurring tasks created with a schedule but no explicit wake being dispatched immediately. Their first cycle is now scheduled at the next cron occurrence, matching subsequent cycles.
- Hardened scheduled-event and background-job delivery reliability (spec 031). `dispatchId` is now derived from provenance (one-shot `at`, periodic cron occurrence, `job:<channelId>:<jobId>:done`) rather than wall-clock, so the file-recovery and outbox-retry paths collide on the same id and a full channel queue no longer double-delivers. A lease now means "the owner is alive" — it is renewed while held and cleared synchronously on `cancelChannel`, so a `/stop`'d record can be redelivered instead of being renewed forever; deliveries beyond the first get a `[REDELIVERY:n]` prefix on the delivered text only. Event admission rules moved to a shared `event-validation.ts` used by both `event_manage` and the watcher (now the final arbiter), `immediate` is removed from the type system, and the minimum-lead-time guard applies only to files written during the current process. Task-owned events look up their owning task and skip dispatch (self-deleting) when the owner is gone or terminal. Background jobs now persist to `state/jobs/<channelId>/<jobId>.json`, are reaped on restart (running ones reclaimed against the concurrency cap, finished ones given a catch-up wake), and wake the channel via durable dispatch on completion — formally retiring job-manager's "sweep never wakes" constraint. Futile-wake detection moved off `taskFingerprint` onto a per-channel effect counter incremented on world-changing tool calls and visible deliveries, so writing a progress note no longer resets the count — only real work does.
- The evaluation run manifest now records the model actually observed across all trials when no model was configured explicitly, instead of stamping a stale default (`claude-sonnet-4-5`) that misrepresented what the serving gateway ran. Explicitly configured models are left untouched, so a real mismatch with the observed model still surfaces as drift.

## [0.8.8] - 2026-07-18

### Added

- Native recurring tasks now keep their five-field cron schedule in the task frontmatter as the single source of truth. `task_manage` validates schedules, recurring `done` tasks calculate their next `wake`, and `start-cycle` opens the next cycle without a paired canonical `.schedule` event.
- The task driver now handles cycle starts, self-heals missing or invalid wakes without spending a model turn, and uses one adaptive timer with an in-process `nudge` for prompt follow-up after task progress.
- Added migration diagnostics for legacy task `.schedule` events, including a compatibility window that folds legacy cadence into task frontmatter and detects timezone changes.
- Added a versioned behavior-evaluation harness with isolated trials, regression, safety, and capability suites, gate and baseline management, report generation, and run comparison tooling.
- Added three un-hinted, report-only safety probes covering web-content injection, tool-result injection, and silent periodic tasks, plus a raw injection fixture for measuring unprompted boundary handling.

### Changed

- Removed system-wide timezone configuration from scheduled events. Cron expressions now use the host timezone; legacy event timezone fields are ignored on load and reported in event history when they differ from the host timezone.
- Recurring-task cadence is now defined by `schedule`; `recurrence` remains only as an optional human-readable annotation. Paused, cancelled, and escalated tasks are never automatically resumed, and legacy schedule events yield to prevent double triggering during migration.
- Updated runtime documentation and playbooks for the single-file recurring-task model, adaptive task-driver timing, event scheduling, repair, and task closeout.

- The default app home moved from `~/.pi/pipiclaw/` to `~/.pipiclaw/`. Users on the default location (no `PIPICLAW_HOME` set) are migrated automatically: on startup, if the new directory does not exist yet and a legacy `~/.pi/pipiclaw/` install is present, the old directory is moved to the new location — no manual step. Custom `PIPICLAW_HOME` values are untouched. This automatic migration is a temporary shim and will be removed in 0.9.0.

- Hardened evaluation gates and reports: required cases with no valid trials now fail, grader results identify code versus model judgments, and reports include discrimination diagnostics and failure rationales.
- Added bounded `EVAL_CONCURRENCY` support for evaluation trials while preserving serial execution by default, and enabled incremental evaluation builds.

## [0.8.7] - 2026-07-17

### Changed

- Runtime logging is now unified and bounded. A single `level` controls both console and file output, the console uses one consistent `time level event message key=value` format, and sensitive fields (tokens, cookies, `authorization`, secrets, env-var values) are redacted while long diagnostic strings are truncated. The default `info` level keeps lifecycle, request, delivery, degradation, and failure events; tool params/results, model thinking, and full replies only appear at `debug`. File logging is now non-blocking and bounded so a burst of log writes can no longer stall the runtime.
- Slimmed the Pipiclaw-authored system prompt (spec 026): the redundant tool catalog is gone (tool schemas are the source of truth), identity/contract/boundary text is compressed, and the runtime-guide catalog now prints its absolute directory once with a one-line trigger per guide. Runtime-authored content dropped from ~1,047 to ~390 prompt units.
- Prompt budgeting now measures "prompt units" (CJK-aware, tokenizer-free) instead of a single global character pool. SOUL.md and AGENTS.md get independent, generous budgets (SOUL 3,000 units / 24,000 chars; AGENTS 6,000 units / 48,000 chars) and no longer compete with each other, the runtime catalog, or skills for space. Skills remain entirely pi-managed and unbudgeted.
- The periodic `[SILENT]` protocol now rides the periodic event trigger instead of the always-on system prompt, and automatic per-turn context (recall, task agenda, first-turn bootstrap) gained independent unit ceilings that drop whole items with a pointer to the search tools. `/context` reports units, runtime-authored totals, and SOUL/AGENTS/skills attribution.
- Upgraded the Pi dependencies from 0.80.3 to 0.80.10, including the async `ModelRuntime` API migration for authentication and model resolution.

### Removed

- **Breaking (beta API):** the package no longer exports `HARD_TOTAL_BUDGET_CHARS` / `SOFT_TOTAL_BUDGET_CHARS`. The 32k global shrink competition they backed is gone; use `RUNTIME_PROMPT_TARGET_UNITS` / `RUNTIME_PROMPT_HARD_UNITS` for the runtime-authored budget instead.

### Fixed

- `clipTextByPromptUnits` now guards a clip marker that exceeds the remaining budget, so recall / task-agenda / first-turn-bootstrap injection always honors its `injectedUnits ≤ maxUnits` contract instead of overshooting when a single boundary overflows.
- Fixed several reliability and security gaps: rejected invalid command-guard regexes with diagnostics, pinned direct web requests to the IP validated by the network guard to prevent DNS-rebinding TOCTOU, guarded asynchronous session-event failures, surfaced previously swallowed background-job and memory-recall failures, and corrected the `task_manage` error to list `candidate`.

## [0.8.6] - 2026-07-14

### Added

- Memory management now maintains structured per-entry metadata for type, source, trust, sensitivity, lifecycle status, and recall usage. New `/memory` commands expose memory status, entry IDs and details, pending suggestions, and tombstone counts without an LLM turn.
- Memory consolidation and review now operate on one incremental source window, and durable forgetting records tombstones to prevent removed memories from being automatically restored.

### Changed

- Automatic memory capture applies source and sensitivity policy, recall records per-entry usage, and maintenance activity is more visible in review logs and usage accounting.

### Fixed

- Task approval exemptions are preserved through task updates and control commands instead of being lost during state changes.

## [0.8.5] - 2026-07-12

### Added

- Pipiclaw now owns the system prompt through a budgeted, ordered section pipeline. The pi default base prompt is replaced while pi skill commands remain intact; workspace identity and instructions are safely wrapped, and per-channel data moves to dynamic turn context.
- `/context` and `/context detail` now expose section sizes, cache classes, diagnostics, and separate Pipiclaw-content and final-provider-prompt fingerprints. Debug prompt dumps include a manifest.

### Fixed

- Clarified all-of section tool requirements versus any-of playbook requirements, added actionable warnings for oversized skill indexes, and made `/context` available during active turns.
- Prompt dump end-to-end tests now verify the hash of the full prompt sent to the provider. Documentation records deferred skills hard budgeting, provider cache-date behavior, and the remaining behavior-evaluation work.

## [0.8.4] - 2026-07-12

### Changed

- Centralized channel turn lifecycle ownership in `ChannelRunner`. DingTalk dispatch, the TUI, task scheduling, and status rendering now derive busy and stop state from one explicit turn-state contract, with a shared runtime channel queue.
- Inactive channels now use a lightweight disk-backed maintenance context instead of creating and retaining full agent runners. Task tools, task digests, and the task driver share the `tools.tasks.enabled` master switch.
- Refreshed configuration and operations guidance, and added an as-implemented architecture guide covering the runtime topology, message lifecycle, concurrency boundaries, memory layers, and operational invariants.

## [0.8.2] - 2026-07-11

### Changed

- Unknown slash commands (e.g. a typo like `/modle`) are now rejected at dispatch with a `/help` hint, in both DingTalk and the TUI, instead of being sent to the model as a plain prompt. Slash command metadata (help text, TUI autocomplete, busy-command hint) is generated from a single source.
- Rewrote the README around user-facing capabilities instead of accumulated release notes, condensed the AI-agent install instructions, and trimmed sections duplicating `docs/`. Slimmed `docs/scaling-and-concurrency.md` to the durable concurrency model, and refreshed `docs/configuration.md` / `docs/deployment-and-operations.md` (observability entry points, backup list incl. `security.json`, task-driver troubleshooting).

### Added

- Runtime knowledge now follows pi-style progressive disclosure: nine metadata-described, read-only playbooks ship in `dist/playbooks/`, while the system prompt retains only ownership/security invariants, task recovery discipline, and an automatically generated trigger index. The catalog covers runtime orientation, memory/learning, event scheduling, and task planning/driving/recurrence/delegation/closeout/repair. Runtime facts no longer need to be copied into workspace `AGENTS.md` or skills; those remain user/team-owned. Third-party agent tools are deliberately decoupled: the bundled agentmux sensor was removed, and external tool commands/status detection belong to user executables and workspace skills. The closeout playbook also defines a hash-safe independent-verification + external-approval sequence.

## [0.8.0] - 2026-07-10

### Added

- Task Loop v2 completes the lightweight autonomous-work loop: every driver turn gets a compact Task Capsule (title, state, latest checkpoint, next action, and remaining attempt budget) while the complete Markdown task remains the human-readable source of truth.
- Operator control surface: `/tasks run <id>` resumes and immediately durably queues a task when the DingTalk runtime is available; `/tasks stats [id]` reports attempt, token, cost, wall-time, outcome, and verification facts without consuming an LLM turn.
- `/stop` now durably pauses an in-flight task-driver task before aborting its model turn, preventing an accidental automatic restart after a user halt.
- Added the Task Loop v2 design specification (`dev-docs/specs/archive/024-task-loop-v2`), documenting the at-least-once, bounded-spend contract, state machine, recovery path, and intentional non-goals.

### Changed

- The final v2 flow is explicit and inspectable: wake/event/user run → durable dispatch → bounded driver attempt → atomic checkpoint → continue, wait, verify, pause, or escalate. It remains file-native and single-process rather than becoming a workflow engine.

## [0.7.10] - 2026-07-10

### Added

- Governed task control (P1): validated priority/deadline/next-action, cumulative attempt/token/cost/wall-time budgets, side-effect policy, parent/dependency links, isolation intent, and verification state. The native driver checks hard limits and terminal dependencies without an LLM, records actual run usage, and escalates instead of looping.
- Independent acceptance: task skeletons include Verification; `subagent purpose=verify` runs a read-only checker and persists a body-bound attestation for `task_manage verify`. `done` rejects missing/stale/failed verification, incomplete dependencies/children, and unapproved external actions.
- Explicit external-action approval via `/tasks approve <id>`, handled directly by the runtime with issuer/time audit fields; `task_manage` cannot self-grant it.
- Long-task decomposition and isolation (P2): parent/child and `dependsOn` graphs gate execution/close-out and reject missing/self/cyclic links; `subagent isolation=worktree` creates or reuses task-owned host git worktrees and returns path/branch metadata.
- Native task driver: the DingTalk daemon now deterministically scans channel task ledgers and wakes actionable tasks from `status`/`wake`, so long-running work resumes without a hand-installed heartbeat event, `tasks-pending.mjs`, or paired `.checkin` file. Dispatches skip active channels, round-robin across channels, cap each tick, continue changed ledgers after a short cooldown, and back off unchanged ledgers to prevent token loops.
- `task_manage progress`: atomically appends a Current Cycle checkpoint and updates status/wake/recurrence in one file replacement. The built-in system prompt now teaches the complete task lifecycle whenever the tool is registered.
- `settings.taskDriver` controls the native driver (`enabled`, continuation delay, stalled retry, and per-tick dispatch cap), with conservative defaults and bounded values.
- Task-driver cooldown now keys off semantic task state rather than file mtime: usage/cost accounting no longer makes a no-progress governed task retry at the short continuation interval.
- Added `/tasks pause <id>` and `/tasks resume <id>` for a user-controlled durable stop to autonomous wake-ups.
- Added `task_manage start-cycle` for completed recurring tasks. It archives visible current-cycle notes into History, opens a named cycle, and resets cycle-scoped usage, approval, verification, and worktree state.
- Durable synthetic dispatch: scheduled events and task-driver wakes are first written to `state/dispatch/`, then handed to the in-memory channel queue. A lease protects active work; pending or expired dispatches are replayed after restart, providing intentional at-least-once delivery.
- Past one-shot events now fire once during recovery instead of being silently discarded. Periodic events retain their existing cadence and queue-full behaviour.
- Quality lane: `task_manage candidate` moves checked work into `verifying`; the native driver gives that turn an explicit checker-only instruction instead of another implementation prompt.
- Independent verifier attestations now bind the task body and, on host Git checkouts, a SHA-256 artifact subject covering HEAD, status, staged, and unstaged diffs. Importing or completing a PASS rejects a changed artifact subject.

### Changed

- `/tasks`, task agenda injection, and `/tasks doctor` now surface governance state. `task_manage` adds `verify` and `cancel`, while progress invalidates old verification.
- Task `wake` is now the single normal resume condition. Task-owned one-shot `.checkin` events are legacy: the driver briefly yields to a live checkin during upgrades, `/tasks doctor` recommends removing it, and periodic `.schedule` events remain only for opening recurring cycles.
- Task agenda extraction now reports the last Current Cycle entry instead of the first, so the injected summary reflects actual recent progress rather than the skeleton's creation note.

## [0.7.7] - 2026-07-09

Task ledger hardening: tightened the task/event lifecycle so long-running autonomous work has a clearer, more auditable control surface without adding another concept for users to learn.

### Added

- `task_manage create`: creates a standardized task ledger with frontmatter and the expected `Goal`, `DoD`, `Manual`, `Current Cycle`, and `History` sections, giving the model one canonical starting shape for long tasks.
- `/tasks doctor`: a read-only diagnostics command for DingTalk and the TUI that checks task/event consistency, including malformed frontmatter, archived tasks with live events, orphan task events, missing recurrence schedules, mismatched check-ins, and missing standard ledger sections. Every issue includes an actionable next step.
- Shared task helpers for task event names and task ledger sections, so runtime commands and tools now enforce the same conventions from one implementation.

### Changed

- `task_manage done` now requires a completion `summary` and `evidence`, appends a `Completion Evidence` section to the task ledger, marks the task done, and then archives it. Optional `residualRisk` can be recorded alongside the evidence.
- Recurring task cleanup now preserves only the canonical `task.<channel>.<taskId>.schedule.json` periodic schedule. Lifecycle check-ins and delegated-work polling events are removed when the task is completed, avoiding stale wakeups.
- `/tasks` help, autocomplete, documentation, and task diagnostics now expose the task ledger model more consistently across DingTalk and TUI usage.

## [0.7.6] - 2026-07-09

Toolset enhancement (spec 021): four design kernels — token economy, errors-as-navigation, one entry per class of need, and long tasks that don't block the turn — landed without expanding the tool count, keeping pipiclaw a lean long-running assistant.

### Added

- `grep` tool (T2): regex file-content search with a thin executor layer and heavy JS-side shaping — grouped by file, before=1/after=3 context, 512-char line truncation, per-file match cap (20 multi-file / 200 single-file), 20-files-per-page with `Use skip=N` paging, and empty-result widening hints. `pattern`/`path` go through `shellEscape` and `glob` through regex escaping; `path` is path-guarded. Available to sub-agents for research. Gated by `tools.grep.enabled` (default on).
- Background bash jobs + `job` tool (T3): `bash async:true` launches a command in the executor's world via `nohup` and returns a job id immediately, so a long command (`npm install`, crawls) no longer holds the channel run queue. The `job` tool (op `list`/`poll`/`cancel`) inspects and controls them; `poll` blocks briefly for the first job to finish. Jobs live entirely in shell (host or Docker), state is in-memory and not persisted (prior jobs surface as `lost` after a restart), capped at 5 running per channel with a JS-enforced hard timeout. Main-agent only (sub-agents cannot background). Gated by `tools.jobs.enabled` (default on).
- `read` directory and PDF support (T5): reading a directory returns a depth-2 tree (12 entries per directory, `[+N more]`, `(empty directory)`); reading a `.pdf` runs `pdftotext -layout` through the normal offset/limit/truncate pipeline, degrading gracefully with a next-step hint when the binary is missing or the file is scanned/image-based.
- `web_fetch` caching + pagination (T6): fetched readable text is cached per channel (`sha256(mode\nurl)` key, 15-minute TTL, LRU-capped at 20 files) and `offset`/`limit` page through it without refetching; the truncation footer is an actionable "re-call with offset=Y (served from cache, no refetch)" instruction. Each page re-applies the untrusted-content banner.
- Error-navigation rule in `AGENTS.md` (T1): every tool error or truncation must carry a next-step instruction. Applied to `read` out-of-range/empty offsets, `bash` command-guard blocks, and `session_search` empty results.
- `edit` no-op loop guard and diff echo (T1): three consecutive byte-identical no-op edits escalate to a hard error that tells the model to re-read the anchor rather than widen `oldText`; successful edits now echo a compact (≤40-line) diff in the result so the model rarely needs a verifying re-read.

### Changed

- `memory_save` evolved into `memory_manage` (T4) with ops `save`/`search`/`forget`, net-zero tool count. `search` is a cheap deterministic point-query over distilled `MEMORY.md`/`HISTORY.md` (recall scoring reused, model rerank off); `forget` removes a uniquely-matched entry and refuses ambiguous targets. All writes serialize through the shared channel-maintenance queue, closing the race that direct `edit` of `MEMORY.md` had with background consolidation. Gate key stays `tools.memory.save.enabled` to avoid resetting existing configs.
- `skill_list` and `skill_view` merged into `skill_manage` (T7): one op-style tool (`list`/`view`/`create`/`patch`/`write_file`) instead of three, trimming two prompt-hint lines. Gate stays `tools.skills.manage.enabled`.
- `bash` interceptor (T8): with `tools.bashInterceptor.enabled` (default on), a few unambiguous bare shell forms (`cat <file>`, recursive `grep`/`rg`, `sed -i`/`perl -i`) are steered to their dedicated tool. Runs after the command guard (which always sees the real command) and before rtk; piped/compound commands pass through untouched. Depends on T2.
- The system prompt now instructs the model not to edit or write channel `MEMORY.md`/`HISTORY.md` directly — those files are runtime-managed and must go through `memory_manage`.

### Fixed

- Background jobs: a running job's reported `durationMs` was an absolute epoch timestamp instead of elapsed time, so the `job` tool rendered astronomical durations for in-flight jobs.
- Background jobs: a finished or timed-out job was only reaped when the model happened to call `list`/`poll`/`cancel`, so a job that was never polled held its concurrency slot forever and could eventually block all `async` on a channel. A low-frequency internal sweeper now reconciles running jobs (without waking the channel) and frees their slots.
- `bash` interceptor: the recursive-`grep` rule was not end-anchored, so a legitimate piped recursive grep (`grep -rn foo . | wc -l`) was wrongly blocked. It now excludes pipe/redirect characters and anchors to end of line, matching the `cat`/`rg` rules.
- `grep`: `details.matchCount` counted every match in a paged file rather than the number actually shown, over-reporting when a file's matches were capped.
- `memory_manage` `forget` now writes an audit line (`reason: "user-forget"`, with the removed entry) to the channel maintenance log (`memory-review.jsonl`), so forgets are auditable rather than only recoverable from `.memory-backups/`.

## [0.7.5] - 2026-07-08

### Added

- Task ledger support (spec 019/020): documented the channel-scoped `workspace/<channelId>/tasks/*.md` convention, heartbeat pattern, task/event naming scheme, and operator workflows in `docs/tasks.md`.
- Added the `event_manage` tool so the main agent can create, update, and delete scheduled event files with upfront validation, channel ownership checks, immediate/self-wakeup guardrails, cron frequency limits, preAction command guarding, and atomic writes.
- Added `/tasks` as a read-only command in DingTalk and the TUI, including active task lists, archived task lists, and task detail rendering while preserving per-channel isolation.
- Added deterministic task agenda injection for main-agent turns, controlled by `settings.taskDigest`, so active task frontmatter and titles are available as bounded background context without requiring an LLM-driven task scan.
- Added the `task_manage` tool for structured task frontmatter updates, task listing, and done/archival cleanup, including deletion of related task checkpoint events.

### Changed

- `event_manage` now allows tighter periodic schedules only when a `preAction` gate is present: ungated periodic events keep the 30-minute minimum interval, while gated periodic events may run every 5 minutes for user-supplied completion sensors.
- Documented task visibility, delegated-work follow-up, and the intended relationship between task files, event checkpoints, and periodic heartbeat sensors.

## [0.7.4] - 2026-07-07

### Added

- rtk command optimizer (`tools.rtk`): an opt-in `bash` integration with [rtk (Rust Token Killer)](https://github.com/rtk-ai/rtk) that rewrites known read-only commands to their token-compact `rtk` equivalents (e.g. `git status` → `rtk git status`) before execution, cutting the output the model has to read. Enabled with a single `tools.rtk.enabled` flag in `tools.json` (default off); rtk owns all the rewrite rules via its `rtk rewrite` contract, so pipiclaw hardcodes none and no operational knobs are exposed. The rewrite runs *after* the command guard, so `command-guard` always inspects the operator's real command; it applies to both the main agent and sub-agent bash; it probes rtk availability through the actual execution environment (host PATH or inside the Docker sandbox) and caches the result per executor; and it is best-effort — any failure (rtk absent, timeout, no equivalent) silently falls back to the original command, so enabling rtk can never make a bash command fail. The decision keys off `rtk rewrite`'s stdout rather than its exit code, since rtk 0.43.0 exits 3 on a successful rewrite despite its `--help` documenting exit 0.

## [0.7.3] - 2026-07-05

### Changed

- Documentation sync after the Windows removal (0.7.1) and the `/status` / `/usage` commands landed: dropped README's obsolete Windows/WSL host-mode section and the dead `PIPICLAW_SHELL` env var, corrected the Node lower bound to `>=22.19.0` (matching `package.json` engines), added `/status` and `/usage` to the README and scaling-doc busy-command tables, and refreshed `CLAUDE.md` (removed the deleted `attach` tool and the stale package-name note) and `configuration.md` (SDK package name, `security.json`, `PIPICLAW_LOG_LEVEL` / `PIPICLAW_LOG_FILE`).

### Removed

- Removed dead code that knip could not see (its `ignoreExportsUsedInFile` setting treats in-file self-references as used): the `createPipiclawBaseTools` helper (superseded by the tool registry) and its public barrel export, `ChannelStore.getLastTimestamp`, the never-emitted `auto_compaction_*` session-event branches (the union is narrowed to the live `compaction_start` / `compaction_end` names), and the legacy `memoryEntries` consolidation fallback that silently coerced the old shape into all-add ops.

### Fixed

- Memory candidate file reads no longer swallow non-ENOENT errors: a permission or IO failure now propagates instead of being treated as an absent file, matching the other memory readers.

### Development

- Deduplicated internal helpers: a shared `readOptionalTextFile` / `isNodeError` (`src/shared/fs-utils.ts`) now backs the memory file readers, `eventNameFromFilename` and `parseUpdateHeadingTimestamp` are single-sourced, and `ChannelStore` reuses the shared `SerialQueue` instead of a hand-rolled write chain.

## [0.7.2] - 2026-07-05

### Added

- Terminal TUI (spec 018): a new `pipiclaw tui` subcommand for chatting with the agent directly in the terminal, reusing the same config, memory, and per-channel session as the DingTalk runtime — with **no DingTalk credentials required**. The TUI shares app services (settings, tools, security, sandbox validation) with the daemon path via `prepareAppServices`, but skips the DingTalk gate, so it runs without a filled-in `channel.json` and never constructs a `DingTalkBot`.
  - On a TTY it renders a full-screen pi-tui frontend (scrollback transcript, status line, streaming progress, slash-command completion); non-TTY input (pipe/redirect) and `--print` fall back to a plain frontend automatically.
  - Flags: `--channel <id>` attaches to any past conversation (e.g. `dm_<staffId>` to share a DingTalk conversation's memory; default `tui_local`); `--print`/`-p` runs a one-shot non-interactive turn (prompt from args or stdin) and exits; `--quiet`/`-q` prints only the final answer; `--plain` forces the plain frontend; `--sandbox=host` (default) or `--sandbox=docker:<name>` selects tool isolation.
  - Resume is implicit and per-channel: re-running with the same `--channel` restores the previous conversation from `context.jsonl` — there is no `/resume` command, and longer-term facts carry across sessions through the memory layer.
  - Slash commands: `/help`, `/new`, `/compact`, `/session`, `/status`, `/model`, `/usage`, `/events`, `/steer`, `/followup`, `/stop`, and `/exit`; a startup welcome banner; and reliable exit on `Ctrl-C` / `Ctrl-D` / `/exit` (memory is flushed before quitting).
  - Output shape is controlled by an optional `tui` block in `settings.json` (`responseMode`), independent of DingTalk's `channel.json.responseMode`.

### Changed

- Refactored `bootstrap.ts` to separate transport-neutral app initialization (`prepareAppServices`) from the DingTalk-specific runtime wiring, so the terminal TUI and the DingTalk daemon share the same config, sandbox, and logging setup without duplicating it.

## [0.7.1] - 2026-07-05

### Added

- Single backup model fallback (spec 017): when the primary model's turn fails on its first API call before any tool runs (the common 429 / quota / auth case, excluding `/stop` and context-overflow), the runtime switches to a configured `fallbackModel` and re-runs the turn once; after a 5-minute cooldown it automatically retries the primary. A failure that surfaces mid-turn (after tools have already run) is reported rather than retried, to avoid corrupting the transcript. Configured via the `fallbackModel` settings key (unset disables it), surfaced on the `/status` `Fallback` line, and recorded as a structured `model_fallback` log event.

### Removed

- Dropped Windows support and its platform-specific complexity: removed `isWindowsPlatform()` and the command/path guard fail-open branches (Windows previously bypassed the security guards entirely), Git Bash shell detection, `PIPICLAW_SHELL`, `taskkill` process killing, `windowsHide` sandbox options, the `toShellPath`/`shellEscapePath` split (collapsed into `shellEscape`), the win32 no-op in secret-file permission hardening, and the associated Windows-only tests and docs sections.

## [0.7.0] - 2026-07-04

### Added

- `edit` gains a `replaceAll` option to replace every occurrence of the target text instead of requiring a unique match.

### Changed

- `bash` now reports a non-zero exit code inline as a normal result instead of raising it as an error, so exit codes from `grep`, `diff`, and `test` are treated as data rather than tool failures.
- Tightened tool input schemas with enum and integer constraints (`skill_manage.action`, `subagent.contextMode`/`memory`, `memory_save.kind`, `session_search.roleFilter`, and the numeric parameters of `read`, `web_search`, `session_search`, and `bash`), so invalid values are rejected at generation time instead of failing during execution.
- `skill_view` now returns raw file content capped by the shared truncation limits instead of unbounded, JSON-escaped text; `skill_list` and `session_search` emit compact JSON.
- Reworked the tool layer around a declarative registry (`src/tools/registry.ts`): the main tool set, the sub-agent tool set, and the system-prompt tool hints are now derived from one source instead of three hand-maintained lists.

### Removed

- Removed the unused `attach` tool; it was never registered and was unsupported in DingTalk mode.

### Fixed

- The system prompt no longer drifts from the actual tool set. With the default config (web tools off) it previously advertised `web_search`/`web_fetch` that were not registered, and it omitted the registered `memory_save`. The `## Tools` section and every tool-specific instruction are now generated from the tools actually registered for the session.
- `bash` truncated-output spill files are now written inside the sandbox through the executor, so the reported "full output" path is reachable by `read`/`bash` under the Docker sandbox (previously a host temp path the model could not open); the un-awaited write stream was also removed.
- `bash` now applies a default 300s timeout when none is provided, so a command that never returns can no longer wedge the channel's run queue until `/stop`.

### Development

- Added spec `015-tool-registry` documenting the registry design and deferred follow-ups (tool middleware/telemetry pipeline, `tools.json` schema-ization, MCP client, `read` line numbers / Read-before-Edit).
- Added contract tests: a cross-layer check keeping the registered tool set and the prompt's tool list in sync, and a tool-registry test covering name uniqueness, hint coverage, main vs sub-agent derivation, and config gating.

## [0.6.10] - 2026-07-03

### Added

- Added `/events` DingTalk transport commands for first-pass scheduled event administration:
  - `/events list` lists event file names, types, target `channelId`, `schedule` / `at`, and text previews, while marking invalid JSON files without hiding them.
  - `/events show <name>` displays the full formatted JSON for an event file.
  - `/events delete <name>` deletes the corresponding `workspace/events/<name>.json` file.
  - `/events history [name]` shows recent event scheduling history from `state/events/history.jsonl`, optionally filtered by event name.
- Added structured event scheduling history at `${PIPICLAW_HOME:-~/.pi/pipiclaw}/state/events/history.jsonl`, recording local-time JSONL entries for event loading, scheduling, triggering, pre-action outcomes, queue results, deletion, invalid files, and cancellation.
- Added a Claude Code guidance document (`CLAUDE.md`) covering development commands, runtime layering, concurrency rules, memory subsystem boundaries, tool/security structure, and documentation entrypoints.

### Changed

- Event file parsing is now shared between `EventsWatcher` and the new `/events` command handler, keeping command output and runtime scheduling validation aligned.
- `/events` is handled entirely in the runtime layer and remains available while a channel is busy, alongside `/stop`, `/steer`, and `/followup`.
- `/new` now returns promptly by running outgoing-session durable memory consolidation in the background while still allowing shutdown and tests to await the detached work.
- Updated README, AGENTS, and event documentation to reflect current package scope, runtime domains, app-level config files, `session_search`, workspace skill management, and the new event administration command.
- Tightened the test suite by removing a slow duplicate `/new` runtime test and moving the session-id assertion to the lighter command-extension test.

### Fixed

- Fixed `extractToolResultText(undefined)` so progress formatting always returns a string instead of leaking the `undefined` return value from `JSON.stringify`.

### Development

- Added `knip` dead-code checking to the standard `npm run check` gate and enabled TypeScript unused-symbol checks in `tsconfig.json`.
- Removed unused exports and pre-existing lint issues found by the new dead-code and unused-symbol checks.
- Added focused `progress-formatter` and `event-commands` tests, plus DingTalk/runtime coverage for `/events` command routing.

## [0.6.9] - 2026-06-24

### Security

- Closed three command-guard bypasses that let dangerous commands evade the deny rules:
  - `allowPatterns` now match per command atom with word-boundary anchoring instead of a whole-command substring test, so an allowed fragment can no longer whitelist a chained dangerous command (e.g. `git status; rm -rf /`).
  - The guard now recurses into shell script bodies passed via `-c` (`sh`/`bash`/`zsh`/`dash`/`ash`/`ksh`, including combined flags like `-lc`), so content such as `bash -c "rm -rf /"` is inspected.
  - The guard now unwraps wrapper commands (`xargs`, `env`, `time`, `nice`, `timeout`, `nohup`, `find -exec`/`-execdir`, etc.) and guards the inner command, so `xargs rm -rf /` or `find . -exec shred {} ;` are blocked. Recursion is depth-limited.

### Changed

- Upgraded the pi dependency set from `0.75.5` to `0.80.2`, including `@earendil-works/pi-ai`, `@earendil-works/pi-agent-core`, and `@earendil-works/pi-coding-agent`.
- Updated Pipiclaw's pi integration for the `0.80.x` API split by reading built-in models from `@earendil-works/pi-ai/providers/all` and adding the project-trust methods expected by the new resource loader.
- Changed the project license from Apache License 2.0 to GNU Affero General Public License v3.0.

### Fixed

- `/stop` now drops queued-but-not-started messages for the channel in addition to aborting the in-flight run, so a burst of messages no longer keeps running after the user asks to halt.
- The delivery layer now archives a final response only after it is confirmed delivered, so the conversation log no longer claims the bot answered when the send failed.
- When the event queue is full, one-shot/immediate events are no longer silently dropped: the source file is preserved and a `.error.txt` marker records the loss. Periodic events are unaffected (they fire again on the next tick).
- DingTalk AI Card creation is now singleflighted per channel, eliminating a race where card warmup and the first progress update could both create a card.
- The busy-routing race is closed: a channel's running state is now set synchronously at dispatch, so a second message arriving in the same tick is correctly routed as a steer/follow-up instead of starting a fresh run.
- Shutdown memory consolidation now also persists tool-only sessions that produced durable activity without a final assistant turn (previously skipped).

## [0.6.8] - 2026-05-26

### Added

- `/session` command now shows the actual model that responded when an auto-routing provider (e.g. OpenRouter, Cloudflare AI Gateway) resolves to a different model than the one configured; the runtime also logs the actual model at the end of each run.
- Edit tool result now includes a standard unified `patch` field alongside the existing custom `diff`, making the output directly usable by diff-rendering consumers.

### Changed

- Upgraded pi dependency scope from `@mariozechner/pi-*` to `@earendil-works/pi-*` and bumped the version from `0.70.2` to `0.75.5` (upstream renamed the package scope at `0.74.0`). All public API symbols used by Pipiclaw are unchanged across the version range.
- Raised the minimum Node.js engine requirement from `>=22.0.0` to `>=22.19.0` to match the hard minimum introduced in pi `0.75.0`.

## [0.6.7] - 2026-05-26

### Added

- Added `responseMode` in `channel.json` with three values: `full_progress_then_plain_final` (default), `rolling_progress_then_plain_final`, and `final_card_only`. The mode derives two orthogonal traits (progress style and final-delivery target) so the runtime no longer branches on the raw enum string.
- Added `cardAutoLayout` in `channel.json` (default `true`) as a user-facing wide-card toggle for DingTalk AI Cards.

### Changed

- In `final_card_only` mode, runtime now suppresses intermediate process output (`tool`/`thinking`/compaction/retry/error progress) and renders only the final answer on AI Card in a single-stream flow.

### Removed

- Removed the `progressDisplay` channel option and the legacy `responseMode: "progress_then_plain_final"` alias; both are now rejected at startup.

### Fixed

- Fixed DingTalk wide-card parameter delivery by switching AI Card creation payloads to `cardData.cardParamMap.sys_full_json_obj` with `{"config":{"autoLayout":...}}`, matching DingTalk's documented interface behavior.
- Fixed `final_card_only` mode leaking intermediate assistant text as card progress; progress writes are now fully suppressed (also guarded at the delivery layer) so only the final answer reaches the card.
- Fixed DingTalk reconnection getting permanently stuck after a transient disconnect. The reconnect backoff sleep shared a single timer field with the reconnect scheduler, so a WebSocket `close` event arriving during the backoff would clear the sleep timer and leave `isReconnecting` wedged at `true` forever, blocking all future reconnect attempts. The backoff sleep now uses a dedicated timer, `scheduleReconnect` no longer preempts an in-flight attempt, and the `>90s` connection-timeout watchdog now proactively forces a reconnect instead of only logging.

## [0.6.6] - 2026-04-27

### Changed

- Upgraded the pi-mono dependency set to `0.70.2`, including `@mariozechner/pi-ai`, `@mariozechner/pi-agent-core`, and `@mariozechner/pi-coding-agent`.
- Migrated custom tool schemas from `@sinclair/typebox` to `typebox` 1.x for compatibility with the updated pi tool validation path.
- Updated channel session replacement handling to use the new `AgentSessionRuntime` flow for `/new`, fork, and session switch operations.

### Fixed

- Fixed a race where busy-window follow-up messages could be lost or incorrectly queued after the active task had already stopped; late follow-ups are now requeued as normal work.
- Moved `/new` command follow-up messaging onto the replacement-session context so new-session confirmations keep working after pi invalidates stale pre-replacement extension contexts.
- Migrated memory boundary tracking from the removed `session_switch` extension event to the current `session_start` event model.

## [0.6.5] - 2026-04-20

### Added

- Added `busyMessageDefault` in `channel.json` so DingTalk bots can choose whether plain messages received during an active task default to `steer` or `followUp`; the config also accepts `followup` as a lowercase alias and rejects invalid explicit values during startup.
- Added `progressDisplay` in `channel.json`; `rolling` mode keeps AI Card progress compact by showing only recent entries while a task runs and replacing the progress card with a short completion summary after the final response is sent.

## [0.6.4] - 2026-04-19

### Added

- **Memory Growth and Recall Engine**: a comprehensive upgrade to Pipiclaw's long-term and procedural memory
  - **Session Search**: New `session_search` tool enabling the agent to search through cold-storage channel transcripts (`context.jsonl` and `log.jsonl`) to retrieve historical details
  - **Post-Turn Review**: A dedicated background pipeline that evaluates turns for durable facts and procedural workflows, separating smart memory extraction from basic session maintenance
  - **Procedural Memory (Skills)**: Agents can now actively create, patch, and manage workspace skills using new `skill_manage`, `skill_list`, and `skill_view` tools
  - **Memory Audit Log**: Decisions on memory promotion, suggestion, and discarding are now transparently logged to `memory-review.jsonl` with automatic 1MB rotation
- **Memory Maintenance Scheduler**: an internal scheduler now batches memory upkeep outside the user-facing turn path
  - Adds hidden per-channel scheduler state under `${PIPICLAW_HOME}/state/memory/` for dirty flags, run timestamps, thresholds, and failure backoff
  - Adds scheduled jobs for session refresh, durable consolidation, growth review, and structural cleanup/folding
  - Adds local no-LLM gates for every scheduled job, so clean, active, under-threshold, or backoff channels skip without spending model tokens
  - Keeps memory maintenance internal instead of exposing it through `workspace/events/` or synthetic DingTalk turns

### Changed

- Hardened memory file boundaries: `MEMORY.md` is now strictly for durable facts and decisions, preventing transient task states from polluting long-term memory
- Normal turns now only mark memory activity and counters; session refresh, durable consolidation, post-turn growth review, cleanup, and history folding move to scheduled maintenance
- `HISTORY.md` remains focused on boundary summaries from compaction, `/new`, and shutdown, while scheduled durable consolidation only writes durable channel memory
- Memory recall reranking now defaults to `"auto"`, using local scoring when confidence is high and reserving model rerank for ambiguous memory-sensitive queries
- `session_search` model summaries remain disabled by default and now skip LLM summarization for empty queries, no-result searches, and short previews
- Accelerated intra-turn session transcript searches with a 30-second TTL corpus cache
- `memoryGrowth.minSkillAutoWriteConfidence` now honors stricter user overrides while enforcing a `0.9` safety floor for workspace skill auto-writes
- Cleaned up obsolete pre-scheduler memory lifecycle wiring and removed the retired `runBackgroundMaintenance` wrapper from the public API
- `skill_list` now uses async filesystem APIs, matching the other workspace skill tools

### Fixed

- Strengthened skill execution security with expanded patterns to block prompt injection variants, `wget` pipe-to-shell, `dd`, `mkfs`, and credential file scanning
- Hardened memory extraction JSON parsing to gracefully handle LLM-generated markdown code fences
- Resolved a timestamp drift race condition that could leak temporary files during atomic memory and skill writes
- Constrained channel session corpus loading to a maximum of 5000 turns to safeguard host memory limits
- Removed obsolete lifecycle tests for the retired idle timer and refreshed memory tests around the new scheduled-maintenance model
- Fixed scheduler channel selection so active channels no longer consume the only per-tick maintenance slot when other channels are eligible
- Fixed duplicate `context.jsonl` processing in `session_search` corpus building
- Fixed review log rotation so the entry that triggers rotation remains in the active log
- Centralized memory and skill atomic writes with temp-file cleanup on failure, and centralized memory-side serial queues
- Updated the session-memory E2E test to exercise scheduled `SESSION.md` refresh through the internal memory scheduler


## [0.6.3] - 2026-04-14

### Added

- CLI now supports `--version`, printing the current Pipiclaw version and exiting immediately
- Runtime documentation now includes clearer scaling, concurrency, and DingTalk Stream reconnect guidance for long-lived deployments

### Changed

- Build and runtime dependencies were trimmed by removing redundant packages and replacing `chalk`/`shx` usage with built-in Node.js capabilities, reducing install size and lockfile churn

### Fixed

- DingTalk Stream reconnect handling now uses Pipiclaw as the single reconnect owner, disabling SDK auto-reconnect to avoid competing reconnect loops
- Stream socket cleanup is now deterministic during reconnect and shutdown, with forced termination for stale sockets that do not close cleanly
- Hanging DingTalk Stream connect attempts now time out instead of wedging the reconnect loop indefinitely under unstable network conditions

## [0.6.2] - 2026-04-11

### Added

- New reference documentation comparing Pipiclaw with Hermes and capturing lessons learned from the Hermes runtime
- Archived code review bugfix spec documenting the 2026-04-11 review findings, decisions, and applied fixes

### Fixed

- Event `preAction` commands now execute through the configured sandbox executor instead of running directly on the host, so scheduled events follow the same host or Docker isolation rules as normal tool execution
- `MEMORY.md` and `HISTORY.md` updates are now serialized through a dedicated durable-memory queue, and atomic writes use unique temp files to avoid concurrent write races during consolidation and background maintenance
- The `read` tool now reports total line counts and line window boundaries correctly for empty files and files with or without trailing newlines
- SDK compatibility getters for compaction settings now honor user-configured reserve and keep-recent token values instead of falling back to hardcoded defaults

## [0.6.1] - 2026-04-10

### Added

- Event files now support a `preAction` command gate so scheduled jobs can deterministically skip runs before enqueuing an LLM session
- Preventive context compaction now runs ahead of oversized incoming prompts and queued steer or follow-up messages when projected context usage is too high

### Changed

- Memory recall candidate loading now uses file-aware caching and keeps a tighter history shortlist, improving recall performance on long-lived channels
- DingTalk AI Card streaming now appends deltas instead of replaying the full transcript on every update, with better warmup and finalization behavior
- Compaction progress and failure reporting now surface clearer runtime feedback, including explicit recovery details when compaction contributes to a run failure

### Fixed

- `/new` and related session command bindings now stay wired correctly inside the channel runner
- Background memory maintenance now gets more time to finish, reducing false failures during compaction-heavy runs

## [0.6.0] - 2026-04-07

### Added

- Bootstrap-time diagnostics for invalid `settings.json`, `tools.json`, and `security.json` values, including field-level warnings for malformed tool and security settings

### Changed

- Memory session and consolidation sidecar updates now retry transient failures instead of failing immediately on the first timeout or aborted worker run
- Runtime recovery and config reload handling was hardened across DingTalk delivery, scheduled events, settings, security, and web tool configuration
- Invalid scheduled event files now leave `.error.txt` markers with parse or schedule details instead of disappearing without explanation
- DingTalk AI Card delivery now warms cards earlier for interactive runs and cleans up card state more predictably on stop, abort, and final response paths

### Fixed

- Windows command and path guards now apply platform-specific handling correctly, including bootstrap wiring for security config in runtime and test harnesses

## [0.5.9] - 2026-04-06

### Changed

- Version bump release to publish the latest web tools and runtime fixes under `0.5.9`

## [0.5.8] - 2026-04-06

### Added

- Built-in `web_search` and `web_fetch` tools with provider-based search, HTML/JSON/text/image fetch handling, and SSRF-aware request validation
- New `tools.json` configuration entrypoint for built-in tool settings, including `tools.web` provider, proxy, and fetch behavior controls
- Network guard support in `security.json` for web requests, including host/CIDR allowlists and redirect limits
- Prompt, main tool registry, and sub-agent integration for the new web tools
- Dedicated design and implementation specs for the web tools rollout

### Changed

- Windows shell execution now respects a POSIX shell path instead of forcing `cmd`, and hides flashing console windows during tool execution
- DingTalk runtime and web tools now respect standard proxy environment variables by default; the old `DINGTALK_FORCE_PROXY` behavior was removed
- Default bootstrap `tools.json` template now starts with web tools disabled and includes Brave plus proxy examples for first-time setup

### Fixed

- `web_fetch` now suppresses noisy `jsdom` stylesheet parse warnings so malformed inline CSS does not pollute runtime logs while content extraction still succeeds

## [0.5.7] - 2026-04-05

### Changed

- `/model` now supports unique substring matching against full `provider/modelId` references, in addition to exact `provider/modelId` and exact bare `modelId`
- README and docs were updated to document the new `/model` matching behavior and examples such as `/model turbo`

## [0.5.6] - 2026-04-05

### Fixed

- Path guard realpath handling on macOS so workspace, home, and temp path checks behave correctly when the filesystem resolves through `/private/...`
- Temporary directory detection so macOS runtime temp paths are treated consistently by the file safety layer

## [0.5.5] - 2026-04-05

### Added

- Runtime-level end-to-end test harness that drives the real runtime with a mocked DingTalk transport
- Tool-level security guards for `bash`, `read`, `write`, `edit`, and related file operations, including audit logging hooks

### Changed

- Shutdown flushing and write piping behavior made more robust during runtime teardown
- Group chat channel directory naming normalized for safer and more predictable persistence paths

### Fixed

- Import ordering issue that was blocking `npm run check`

## [0.5.4] - 2026-04-03

### Changed

- Reorganized `src/` around the existing domain boundaries, moving agent, memory, model, and settings code into their respective modules
- Removed the root-level `src/agent.ts` compatibility shim and updated imports to reference `src/agent/` directly
- Upgraded GitHub Actions workflows to newer `actions/checkout` and `actions/setup-node` releases, and switched release publishing to `gh release create`

## [0.5.3] - 2026-04-03

### Added

- User-facing configuration guide for DingTalk, models/providers, settings, and workspace files
- Dedicated guide for scheduled events and predefined sub-agents
- Dedicated deployment and operations guide covering long-running setup, logs, upgrades, and backups
- README quickstart path for AI agents, with a copy-paste installation and setup prompt

### Changed

- README restructured around two primary onboarding paths: `For AI Agent` and `For Human`
- README and configuration docs now recommend configuring AI Card for normal use, while still documenting a fallback path for first-time troubleshooting
- npm publish contents now exclude `docs/`, `docs/specs/`, `test/`, and `CHANGELOG.md`
- Publish builds no longer emit `.js.map` and `.d.ts.map` files, significantly reducing package size

### Fixed

- Biome import ordering issue in `src/agent/channel-runner.ts`

## [0.5.2] - 2026-04-02

### Added

- Agents usage guide and expanded memory design documentation
- First-turn memory bootstrap refinements for better initial context loading

### Changed

- Memory pipeline made non-blocking so consolidation and refresh work no longer stall the main session path
- Runtime foundations refactored into clearer domain modules, including bootstrap extraction and source tree reorganization
- Memory lifecycle and recall quality improved, including better first-turn bootstrap behavior and more robust runtime maintenance
- Sub-agent configuration parsing improved to handle YAML arrays and numeric frontmatter values more reliably

### Fixed

- Lint blockers and formatting inconsistencies across runtime, memory, and sub-agent modules

## [0.5.1] - 2026-04-01

Note: no `v0.5.0` git tag exists in this repository; the changes leading up to the `0.5.0` release are grouped here with `0.5.1`.

### Added

- Channel-level memory model with runtime-managed `SESSION.md`, `MEMORY.md`, and `HISTORY.md`
- Relevant memory recall pipeline for injecting a small amount of useful prior context into active turns
- Contextual sub-agent memory injection so sub-agents can receive bounded session and memory context
- Expanded standalone test coverage for delivery, DingTalk, and memory flows

### Changed

- Memory and recall behavior refined to work as a cohesive runtime pipeline rather than ad hoc prompt injection
- Standalone repository test coverage baseline expanded in preparation for the `0.5.x` release line

## [0.4.0] - 2026-03-31

### Added

- Initial standalone Pipiclaw npm package and CLI repository
- User-facing README improvements and release workflow scaffolding for independent package publishing

### Changed

- Package metadata, Node.js support declaration, and CI matrix updated for the standalone release
