# AGENTS.md

## Project

Pipiclaw is an always-on personal AI coding assistant runtime built on `@earendil-works/pi-coding-agent`, centered on two primary channels: **DingTalk** (mobile/async IM with AI Card streaming and native media) and the **OpenAI Responses Web API** (local Unix socket + optional TCP HTTP/WS for SDKs, scripts, and custom clients). `pipiclaw tui` is **not** a third primary channel, but the official lightweight companion terminal client built over the local Responses API socket — intentionally kept small, focused, and refined for quick onboarding verification, local/SSH console ops, and `--print` scripting rather than competing with full-featured terminal coding IDEs. On top of the SDK, Pipiclaw adds layered desk memory with SQLite FTS5 search, scheduled/sensor events, long-horizon tasks, desks (named work contexts shared by DingTalk and Web API conversations), and unified delegation to internal agents or external harnesses (`claude-code`, `codex-cli`, `cursor-cli`, `antigravity-cli`, `exec`).

**Doc precedence:** code & tests > [docs/](docs/README.md) & [architecture](dev-docs/architecture.md) > `src/playbooks/` ([guide](dev-docs/runtime-playbooks.md)) > [specs](dev-docs/specs/README.md) & [dev-docs](dev-docs/README.md) (archived specs: `dev-docs/specs/archive/`).

## Development Commands

Requires Node.js `>= 22.19.0`.

| Command | Purpose |
|---|---|
| `npm run check` | Full gate: `lint` + `typecheck` + `arch` + `deadcode` + `test` |
| `npm run lint` | Biome check (autofix: `npx biome check --write .`) |
| `npm run typecheck` | `tsc --noEmit -p tsconfig.json` (`noUnusedLocals`/`noUnusedParameters`) |
| `npm run arch` | `scripts/check-architecture.mjs`: DAG, cycles, 900-line cap, dangling imports & doc `.ts` refs (`--prune` shrinks cleared baseline entries) |
| `npm run deadcode` | Knip unused exports/files (`ignoreExportsUsedInFile: true`) |
| `npm run test` | Unit/integration tests (single case: `npx vitest run <file> -t "<name>"`) |
| `npm run test:e2e` | Offline deterministic full-stack e2e (builds daemon first; pass `<file> -t "<name>"` or `--silent=false` after `--`) |
| `npm run test:e2e:live` | Real-model smoke cases (`~/.pipiclaw/settings.json`; manual/nightly) |
| `npm run playbooks:measure` | Measure `src/playbooks/*.md` prompt units (`task-lead.md` ≤ 800u) |
| `npm run test:evals` | Offline eval-tooling tests (mock provider + oracle controls) |
| `npm run eval` | Read-only daily eval plan (`npm run eval -- cycle` runs real-model probes) |
| `npm run build` | `tsc -p tsconfig.build.json`, copy `src/playbooks/*.md` → `dist/playbooks/`, chmod `dist/main.js` |

**Validation matrix (prefer targeted runs over full suites):**
- **Default for normal/scoped changes:** Run only checks and tests affected by the change — e.g. `npx biome check <files>`, `npm run typecheck`, `npm run arch` (when imports/structure change), and targeted unit/e2e cases (`npx vitest run <file>...`, `npm run test:e2e -- <file>...`). Do **not** blindly run full `npm run check` or full `npm run test:e2e` on localized edits.
- **Large / cross-cutting changes or full-verification pushes:** Run full `npm run check` (and full `npm run test:e2e` when touching core runtime/cross-subsystem paths) only when the change is broad or the scenario clearly warrants full-suite verification.
- **Runtime, memory, delegation, tools, or command plane:** Cover `runner ↔ session ↔ tools ↔ memory ↔ delivery`, transport queues, and restart recovery with the affected `npm run test:e2e -- test/e2e/deterministic/<file>.test.ts` file(s); run the full e2e suite only for wide cross-subsystem changes.
- **`src/playbooks/*.md`:** + `npm run playbooks:measure`. **`evals/`:** + `npm run test:evals`.
- **Prompts/playbooks, tool guidance, memory recall, or task/delegation policy:** + `npm run eval -- plan --changed-since <ref>` and run affected `dev` cases when credentials exist.
- **Moving/splitting files:** `scripts/move-modules.mjs` (rewrites imports), then `npm run arch`.

Unit and deterministic e2e runs print copyable rerun commands and write Vitest JSON reports to `.cache/test-results/`.

## Core Structure

Dependencies flow strictly downward (same-layer imports forbidden; `import type` counts). `scripts/check-architecture.mjs` (`npm run arch`) enforces this table, file cycles, the 900-line cap, dangling paths, and `.ts` refs in `AGENTS.md`, `CLAUDE.md`, and `dev-docs/architecture.md`. If this table and the script disagree, the script wins — update this table in the same commit.

| Layer | Module | Path | Owns | May import | Key files |
|---|---|---|---|---|---|
| 0 | `shared` | `src/shared/` | domain-free helpers | — | `serial-queue.ts`, `atomic-file.ts`, `file-lock.ts`, `recoverable-error.ts` |
| 0 | `commands` | `src/commands/catalog.ts`, `reply-limits.ts` | slash-command catalog & reply budget | — | `catalog.ts`, `reply-limits.ts` |
| 1 | `foundation` | `src/log.ts`, `paths.ts`, `executor.ts`, `file-store.ts`, `proxy-from-env.d.ts` | logging, paths, host I/O ports (`Executor`, `FileStore`) | shared | the five files named |
| 2 | `security` | `src/security/` | command, path, network guards & audit log | layers 0–1 | `command-guard.ts`, `path-guard.ts`, `network.ts`, `logger.ts` |
| 2 | `usage` | `src/usage/` | usage ledger, rendering, `UsageTotals` | layers 0–1 | `ledger.ts`, `render.ts`, `totals.ts` |
| 2 | `tasks` | `src/tasks/` | task contract, derived state, loop log, budget, `/tasks`, `TaskControl` (execution in `runtime/task-lane*.ts`) | layers 0–1 | `contract.ts`, `state.ts`, `control.ts`, `loop-log.ts`, `commands.ts` |
| 2 | `desk` | `src/desk/` | desks (`default` + explicit), `desk.json`, `desk-bindings.json`, conversations, `/desk`; never parses channel ids | layers 0–1 | `types.ts`, `paths.ts`, `registry.ts`, `commands.ts` |
| 2 | `playbooks` | `src/playbooks/` | read-only bundled runtime playbooks | layers 0–1 | `catalog.ts`, `*.md` |
| 3 | `channel` | `src/channel/` | transport/ingress contracts, turn output port, events, channel ids/index, store | layers 0–1, security, desk, usage | `transport.ts`, `ingress.ts`, `channel-context.ts`, `channel-id.ts` |
| 3 | `tools-contract` | `src/tools/contract/` | tool `details` contract, presentation, execution-stage trace, tool-name lists | layers 0–1, security | `details.ts`, `presentation.ts`, `execution-trace.ts`, `names.ts` |
| 4 | `config` | `src/config/` | `settings.json` & `tools.json` loading/validation | layers 0–1, channel (`import type` only) | `settings.ts`, `tools.ts` |
| 5 | `models` | `src/models/` | model refs, runtime, API keys, backup fallback | layers 0–1, config | `reference.ts`, `runtime.ts`, `fallback.ts` |
| 5 | `web` | `src/web/` | search/fetch clients, provider fallback, extraction | layers 0–1, security, config | `client.ts`, `search.ts`, `search-providers.ts`, `fetch.ts` |
| 5 | `skills` | `src/skills/` | workspace & user-shared skill loading, reading, `/skills` | layers 0–1, security | `loader.ts`, `catalog.ts`, `roots.ts`, `commands.ts` |
| 6 | `memory` | `src/memory/` | per-desk memory, journal, reflect, anchor checks, FTS5 search, `/memory` | layers 0–1, desk, channel, config, models, usage | `store.ts`, `reflect.ts`, `anchors.ts`, `search-index-db.ts`, `session-search.ts` |
| 6 | `events` | `src/events/` | scheduled/sensor events, watcher, `/events`; never touches task files | layers 0–1, desk, channel, security, tasks | `types.ts`, `parse.ts`, `watcher.ts`, `commands.ts` |
| 7 | `jobs` | `src/jobs/` | background shell jobs | layers 0–1, desk, channel, tasks | `manager.ts`, `runtime.ts`, `launch.ts`, `probe.ts`, `kill.ts` |
| 7 | `subagents` | `src/subagents/` | role discovery/resolve, delegation dispatch, internal/external runs, leases, `/subagents` | layers 0–1, security, usage, tasks, desk, channel, config, models, memory, tools-contract | `discovery.ts`, `dispatch.ts`, `runs.ts`, `internal/run.ts`, `external/dispatch.ts` |
| 8 | `tools` | `src/tools/` (not `contract/`) | model-facing tool adapters: schemas, validation, domain calls, `content`/`details` | layers 0–7 | `registry.ts`, `subagent.ts`, `job.ts`, `task-manage/` |
| 9 | `agent` | `src/agent/` | per-(desk, channel) SDK session, turn pipeline, compaction, prompts, session commands | layers 0–8 | `channel-runner.ts`, `session/session-host.ts`, `turn/turn-pipeline.ts`, `prompt/` |
| 10 | `commands-router` | `src/commands/router.ts` | shared stateless report command dispatcher | layers 0–9 | `router.ts` |
| 10 | `app` | `src/app/` | app-home scaffolding, CLI args, shared services, daemon lifecycle CLI, LLM proxy, `pipiclaw auth` | layers 0–9 | `home.ts`, `services.ts`, `daemon-command.ts`, `proxy.ts`, `auth-command.ts` |
| 11 | `dingtalk` | `src/dingtalk/` | DingTalk Stream transport, AI cards, media, inbound/delivery, `channel.json` | layers 0–10 | `transport.ts`, `bot.ts`, `cards.ts`, `delivery.ts` |
| 11 | `webapi` | `src/webapi/` | OpenAI Responses HTTP/WS transport (local socket + optional TCP), `state/webapi/` | layers 0–10 | `transport.ts`, `server.ts`, `service.ts`, `routes/` |
| 11 | `tui` | `src/tui/` | lightweight companion terminal client over the Web API socket (not a primary channel); never imports `runtime/`, `desk/` writes, or `webapi/` | layers 0–1, tools-contract, config, desk, app | `cli.ts`, `client.ts`, `session.ts`, `render.ts` |
| 12 | `runtime` | `src/runtime/` | daemon composition root & cross-subsystem services | everything except `tui` | `bootstrap.ts`, `ingress.ts`, `shutdown.ts`, `task-lane.ts` |
| — | `entry` | `src/main.ts`, `src/index.ts` | CLI entrypoint & public library surface | any | `main.ts`, `index.ts` |

`src/index.ts` is the sole compatibility promise (minimal daemon-embedding barrel; knip entry point — keep exports stable, do not grow it). Everything else under `src/` is internal.

## Runtime Model

Config/state live under `APP_HOME_DIR` (`~/.pipiclaw` or `PIPICLAW_HOME`; paths in `src/paths.ts` & `src/desk/paths.ts`). Full lifecycle & concurrency map: [dev-docs/architecture.md](dev-docs/architecture.md).

- **App config:** `channel.json` (`dingtalk`/`webapi` `enabled`), `auth.json`, `models.json`, `settings.json` (product intent only: booleans, enums, model refs — numeric thresholds stay code constants), `tools.json` (web), `security.json` (guards).
- **App state (`state/`):** `daemon.lock` (one runtime per app home), `search-index/<desk>.sqlite` (derived incremental FTS5 index over transcripts/notes/journals — rebuilt on deletion), `webapi/` (socket, conversations, responses), `tui/conversations.json`, `events/`, `logs/`, `usage/`, `jobs/`, `subagent-runs/`.
- **Workspace (`workspace/`):** `SOUL.md`, `AGENTS.md`, `MEMORY.md`, `ENVIRONMENT.md`, `CHANNELS.md` (generated), `skills/`, `sub-agents/`, `desk-bindings.json` (channel id → desk; sole binding record).
- **Desk (`workspace/desk-<desk>/`):** `desk.json` (optional alternate absolute `cwd` without moving state, plus optional `archivedAt`), `memory/<name>.md` (one durable fact per file) + generated `MEMORY.md` (never hand-edited), `journal/YYYY-MM-DD.md` (background maintenance only: reflect & task archive digester), `tasks/` (`<id>.md`, `<id>.jsonl`, `<id>.experiments.jsonl`, `.sessions/`, `.delivery/`, `.closing/`), `events/`, `subagent-artifacts/`, `inbox/`, `logs/`, `.memory-work/`, `work/<taskId>/`, working files.
  - Init creates `default`. Authorized human ingress auto-binds missing DingTalk bindings to `default` before attachments or command routing; existing bindings (even broken targets) stay intact. Other desks are created explicitly (`/desk new`, `pipiclaw tui --desk <x> --create`, `pipiclaw tui --here`). Reads and synthetic wakes never auto-bind; TUI opens `default` unless `--desk` is given. Unbound desks stay active while holding runnable tasks or task-spawning events (deliveries queue in `tasks/.delivery/` until rebind or `/tasks adopt`).
- **Conversation (`desk-<desk>/conversations/<kind>-<n>/`):** session JSONL, `active-session.json`, `context.jsonl`, `log.jsonl`, `last_prompt.json`. Channel ids (`<transport>:<native>`) are addresses, never path segments. `log.jsonl`/`context.jsonl` are cold storage — query via `session_search`.

## Engineering Rules

### Architecture & Code Placement
- Preserve domain boundaries (`npm run arch`): move shared code downward or inject a lower-layer port. `scripts/architecture-baseline.json` may only shrink (`--prune`, never `--init`, no new exceptions). Register any new top-level `src/` dir in both `scripts/check-architecture.mjs` and the table above.
- **Primary channels vs. CLI/TUI positioning:** DingTalk (`src/dingtalk/`) and the OpenAI Responses Web API (`src/webapi/`) are the two primary channels (`Transport` implementations). `src/tui/` is the official lightweight terminal client over the local Responses API socket (not a third primary channel). It may continue to iterate and improve, following a **"small, refined, and clean" (小而精、小而美)** principle — optimizing quick onboarding checks, local/SSH console operations, and `--print` workflows over the standard Responses API, without chasing an all-in-one terminal coding IDE or adding TUI-specific runtime hacks.
- Place code in the lowest owning layer. Use kebab-case names without repeating the directory (`events/commands.ts`, not `event-commands`), `<domain>/commands.ts` for slash handlers, and `types.ts` to break same-dir cycles. Avoid catch-all `utils`/`helpers`, barrel files, and re-export shims.
- Keep `src/main.ts` thin (`runtime/bootstrap.ts` owns assembly), prefer explicit types over `as any`, and prioritize runtime reliability over cosmetic refactors.
- Data migration is offline operator work — never add reusable migration scripts, old-format readers, compatibility fields, or migration-marker startup paths; keep current-format integrity checks and crash recovery.

### Tools & Errors
- `tools/<name>.ts` is an adapter (schema, validation, domain call, `content`/`details`). Domain logic lives in its domain module, importing only `tools/contract/`, never `tools/`.
- Reject bad tool calls with `RecoverableToolError` (`src/shared/recoverable-error.ts`) when the model can fix it alone (missing field, unknown id, illegal transition). Throw plain `Error` only when the user must act or know (guard refusal, approval gate, corrupt state, real fault). Only plain errors reach chat — the test is **"can the model resolve this alone?"**, not severity.
- Every tool error or truncation output must include an actionable next step (e.g., `Use offset=N to continue`, `use grep instead`).
- `details` is the runtime channel (`buildToolSet` stamps `kind` authoritatively — tools omit `kind`); `content` is compact high-signal text (avoid raw `JSON.stringify`). Keep schemas single-purpose and lean (`TOOL_SCHEMA_TARGET_UNITS = 3,000`).
- Read-before-write / external-change notices are non-blocking soft notes (`Note: ...`), never hard errors.

### Runtime, Tasks, Events & Delegation
- **Single-owner concurrency invariants:** per-channel turns serialize through `ChannelQueue` (`runtime/channel-queue.ts`); busy state is owned solely by `TurnPhase` (`agent/types.ts`); per-desk memory writes share the process-level singleton `DeskMemoryQueue` (`memory/desk-memory-queue.ts` + `.locks/memory.lock`, never inline or key by channel); task mutations serialize via `withTaskMutation` (never hold it across long-running external commands such as `evalCommand`); config/state files use `writeFileAtomically`.
- `SubAgentRunManager` alone owns settlement, usage, leases, and completion wake (preserve idempotency markers). Run/job managers are per desk; wakes return to the starting channel only while still bound. The runtime owns durable external-run wake/recovery (embedded TUI runtimes stop with the terminal); `/stop` never cancels dispatched runs.
- Task state is derived solely by the runtime from observed facts — never model-declared (no `state`/`waiting`/`paused` tool params; "waiting with nothing to wake it" is unrepresentable, spec 064). Tasks support flat `mode` (`standard` | `optimize` | `compete` | `evolve`; `optimize` runs in an isolated worktree via `task_trial` with immutable SHA-256 checks).
- Task steps run only in `runtime/task-lane.ts` in their own runner/session, never in a channel queue; silent by default except `task_report`, `task_ask`, and deterministic receipts/notices (persisted in `tasks/.delivery/`).
- Tasks are one-off projects; recurring/scheduled work is an event with a `task` template (spec 052; `task.mode` rejects `optimize`). `VERDICT` is recorded information (Markdown-tolerant), never a runtime gate.
- External agents bypass Pipiclaw's guards — role command, CLI sandbox, host account, and env are the permission boundary (`mutates` is a workspace lease, not a sandbox; `write`/`edit` obey active RW checkout leases, `bash` and external processes do not). Maintain process/zombie hygiene (`pid > 1`, `LC_ALL=C TZ=UTC` `lstart`, `Z` state checks), avoid bare status-code failure regexes, put tasks before boilerplate in handoffs, preserve head+tail on wake/settlement truncation, and never re-inject initial envelopes on `follow_up`.
- Event admin commands (`events/commands.ts`) stay path-confined to the desk's `events/` and event history.

### Prompts, Playbooks, Memory & Commands
- Runtime playbooks (`src/playbooks/*.md`) are developer-curated and read-only at runtime; put mechanism knowledge there, not in a runtime-writable carrier. Gate fixed runtime prose (`RUNTIME_PROSE_TARGET_UNITS = 350`) and real runtime profiles (`RUNTIME_PROMPT_TARGET_UNITS = 700`) via `requires-tools` and optional `task-modes`. Never mutate/slide historical `toolResult` messages on normal turns (preserves KV prompt cache).
- Skills load only from `workspace/skills/` and `~/.agents/skills/` (valid workspace skills win on collisions; never desk/channel-scoped or merged with SDK auto-discovery; external edits need `/reload`).
- Memory reflection verifies reflected identifiers (paths, URLs, commits, commands) against source anchors (`memory/anchors.ts`).
- Adding a stateless slash report `/foo` touches exactly three files: `commands/catalog.ts`, `<domain>/commands.ts`, and `commands/router.ts`. Session commands (`/model`, `/compact`, …) live in `agent/session/command-extension.ts`.

## Test Layering

Three layers with distinct jobs; putting an assertion in the wrong layer is a review defect.

| Layer | Proves | Assertion style | Runs in |
|---|---|---|---|
| unit | one module's branches, edges, contracts | anything fakeable | `npm run check` |
| e2e (deterministic) | full-stack **mechanism**: timing, persistence, restart, delivery order, guard wiring | observable side effects (disk, provider request body, delivery order, audit/run state) — never wording | `npm run test:e2e` |
| evals | real-model **behaviour quality** | grader / oracle controls / reference comparison | `npm run eval -- cycle` (not a gate) |

### Unit-test admission and size control
- Test count and fixtures are maintenance costs. **Default to no net growth for an existing feature:** extend the closest valuable scenario or replace a weaker one first (never merge unrelated failures just to cut count). Any growth must name the new risk, explain why unit/e2e misses it, and report the case-count delta. Do not chase coverage %.
- Name a plausible bug and impact before adding a case. Omit cases that only fail on intentional wording, templates, field order, private helpers, or refactors (pure move/split/rename updates imports/fixtures without adding tests per collaborator).
- Never test copied constants, branchless getters/setters/formatters, `new X() instanceof X`, echoing forwarding mocks, or test-owned third-party setup. Keep matrices in their owning domain. Pin exact text only for protocols, persisted formats, escaping, and actionable ids (user copy is checked structurally by `test/user-copy-shape.test.ts`).
- Retain concurrency, recovery, persistence integrity, accounting/idempotency, security boundaries, and parser/budget edges. Prune low-value cases rather than skipping or weakening checks ([test quality review](dev-docs/reviews/test-quality.md)).

### Deterministic e2e hard rules
1. **Mechanism only:** never judge answer quality; prove model bypass via `0` provider requests.
2. **Side effects, not rendered text:** never pin literal help/status/reply copy.
3. **Test-controlled timing:** use mock provider `hold`/`arrived`/`release` barriers — no `sleep`, no polling controllable events.
4. **Name the regression:** every case comment cites the commit or failure class it catches.
5. **Offline & deterministic:** zero network/credentials across the entire test lifetime (including lazy registries & shutdown).
6. **Mutation check:** break the guarded code once, confirm the case fails, and record it in the comment.

**E2E admission:** Same no-net-growth default (extend/replace first; justify growth with cross-module gap, impact, count delta, and mutation check). Prove wiring via real producer → runtime → consumer paths, crash recovery via a separate daemon process (not in-process `restart()`), and completion via persistence/settlement ([test quality review](dev-docs/reviews/test-quality.md#历史数据及限制)).

### Behavior-eval iteration
- On changes to model-facing prompts/playbooks, tool guidance, memory recall, or task/delegation policy, run `npm run eval -- plan --changed-since <ref>` and run affected `dev` cases if credentials exist; record run id, failures, and attribution (missing credentials ≠ pass). Pure code moves need no paid probes; `evals/` edits require `npm run test:evals`.
- `dev` (6 cases) for daily feedback, `core` (12 × 3) for periodic/release regression, paired `candidate` for model/major prompt decisions. Preserve failed evidence and separate product vs fixture/oracle/provider failures; oracle fixes create a new assessment/run, never overwrite failures.
- Paid runs check executable positive/negative/equivalence controls first (failures abort at 0 model calls; uncovered cases stay `INCONCLUSIVE`). Use `cycle` for diagnostics, sealed replay, and gitignored local references (`evals/results/references/`); model judges are advisory only ([dev-docs/evals.md](dev-docs/evals.md)).

## User-Facing Copy Conventions

Applies to all human-visible runtime output: slash replies, runtime pushes (task receipts, delegation notices, wake failures, busy hints), progress cards, error bubbles, and TUI. [Spec 053 §D4](dev-docs/specs/053-user-facing-copy/design.md) is the single source of Chinese UI terms (等待条件, 最晚检查时间, 任务说明, 工作项, 任务记录, 观察期, 工作日记, 工具调用 …); design terms (等待票, 兜底, 契约, 结算, 墓碑化) stay in specs and model text only.

- **Audiences & languages:** Users (DingTalk, TUI) read Chinese (typed/file identifiers stay English with a Chinese label, e.g. `类型（type）`); operators (CLI stdout/stderr, logs) read English; model text is separate.
- **Audience isolation:** Model text never enters user channels; shared data uses dual renderers (`renderTaskLogLine`/`renderTaskLogLineForUser`, `renderTaskBoard`/`renderTaskBoardForUser`, guard `message`/`blocked`). User copy never contains tool names (`read`, `task_create`, `subagent_run` …), prompt tags (`<available_skills>`), call syntax (`op=…`), or producer tags (`SUBAGENT`). Every next step is a concrete user action (message, slash command, or explicit deployer action).
- **Shape rules** (pinned structurally by `test/user-copy-shape.test.ts` — never assert literal wording):
  1. Three shapes only: confirmation (1 sentence), report (bold headline + blocks), or error (1 reason + 1 next step; usage only on bad args).
  2. No `#` headings — use a `**bold**` first line.
  3. One flat `- ` bullet level: no 2-space sub-fields, no space-aligned columns, no verbatim long dumps (`flattenMarkdownForChat` reshapes quoted markdown).
  4. Route reports through `capReply` (DingTalk ≤ 1,500 chars); on truncation, name the next command instead of dumping more content.
  5. Empty state: `暂无 X。` + one-line "how to start".
  6. Runtime pushes carry the actionable id (task id, `run_…`) and use four markers only: ✅ done, ⚠️ needs attention, 🛑 stopped, ⏳ in progress (`✕` is reserved for progress-card error lines).
  7. Derive shared copy: busy hint & `/help` grouping from `availableWhileBusy`, task states from `taskStateLabel`, queue/`/new` from `commands/catalog.ts`, durations from `formatElapsedZh`/`formatSpanZh`, doc links from `docsUrl`.
- **Logs:** Use `log.logWarn(event, message, { channelId, reason, fields })` with `<domain>.<object>.<verb>` event names, fixed `<Subject> failed` messages, and variable details in `reason`/`fields`. In logs, "task" = long-horizon task; "turn" = conversation round.

## Git & Release Hygiene

- Conventional Commits (`feat:`, `fix:`, `refactor:`, `test:`, `docs:`, `chore:`) with a concise imperative subject; explain *why* in the body when non-obvious.
- **Never add a `Co-Authored-By:` trailer** (or similar agent signature).
- Package version lives in `package.json` and the top-level package entry in `package-lock.json`.
- Pushing a `v*` tag matching `package.json` (or dispatching `.github/workflows/release.yml`) runs full offline verification, packs and smoke-tests the tarball, extracts `CHANGELOG.zh-CN.md`/`CHANGELOG.md`, and creates or updates the GitHub Release (with `SHA256SUMS.txt` and automatic prerelease detection). npm publishing stays manual via `scripts/publish.sh`.
