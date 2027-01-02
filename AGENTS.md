# AGENTS.md

## Project

Pipiclaw is an always-on personal AI coding assistant runtime built on `@earendil-works/pi-coding-agent`, centered on two primary channels: **DingTalk** (mobile/async IM with AI Card streaming and native media) and the **Web Workbench / OpenAI Responses Web API** (`channels.webapi` local Unix socket + TCP HTTP/WS hosting the built-in `channels.web` / `web/` desktop console, plus SDK/script access). `pipiclaw tui` is **not** a third primary channel, but the lightweight companion terminal client over the local Responses API socket ("小而精、小而美") for quick onboarding, local/SSH ops, and `--print` scripting rather than competing with full terminal IDEs. On top of the SDK, Pipiclaw adds layered desk memory with SQLite FTS5 search, scheduled/sensor/trigger events, long-horizon tasks, desks (named work contexts shared across channels), MCP servers, and unified delegation to internal agents or external harnesses (`claude-code`, `codex-cli`, `cursor-cli`, `antigravity-cli`, `pi-cli`, `exec`).

**Doc precedence:** code & tests > [docs/](docs/README.md) & [architecture](dev-docs/architecture.md) > `src/playbooks/` ([guide](dev-docs/runtime-playbooks.md)) > active [specs](dev-docs/specs/README.md). Skip `docs/leverage/` when verifying behavioral contracts (it is conceptual essays, not a spec).

## Development Commands

Requires Node.js `>= 24.16.0`.

| Command | Purpose |
|---|---|
| `npm run check` | Full gate: `lint` + `typecheck` + `typecheck:web` + `arch` + `deadcode` + `test` + `test:web` (`web/src` included in lint/arch R3+R7/knip) |
| `npm run lint` | Biome check (autofix: `npx biome check --write .`) |
| `npm run typecheck` | `tsc --noEmit -p tsconfig.json` (`noUnusedLocals`/`noUnusedParameters`) |
| `npm run arch` | `scripts/check-architecture.mjs`: DAG, cycles, 900-line cap, dangling imports, doc links/paths, `AGENTS.md` budget, comment hygiene, `schemas/config.schema.json` freshness |
| `npm run deadcode` | Knip unused exports/files (`ignoreExportsUsedInFile: true`) |
| `npm run test` | Unit/integration tests (single case: `npx vitest run <file> -t "<name>"`) |
| `npm run test:e2e` | Offline deterministic full-stack e2e (builds daemon first; pass `<file> -t "<name>"` or `--silent=false` after `--`) |
| `npm run test:e2e:live` | Real-model smoke cases (`~/.pipiclaw/settings.json`; manual/nightly) |
| `npm run playbooks:measure` | Measure `src/playbooks/*.md` prompt units (`task-lead.md` ≤ 800u) |
| `npm run test:evals` | Offline eval-tooling tests (mock provider + oracle controls) |
| `npm run eval` | Read-only daily eval plan (`npm run eval -- cycle` runs real-model probes) |
| `npm run build` | `tsc -p tsconfig.build.json`, copy `src/playbooks/*.md` → `dist/playbooks/`, chmod `dist/main.js` |

**Validation matrix (prefer targeted runs over full suites):**
- **Default for scoped changes:** Run only affected checks and tests — e.g. `npx biome check <files>`, `npm run typecheck`, `npm run arch` (when imports/docs/structure change), and targeted unit/e2e cases (`npx vitest run <file>...`, `npm run test:e2e -- <file>...`). Do **not** blindly run full `npm run check` or full `npm run test:e2e` on localized edits.
- **Broad / cross-cutting changes:** Run full `npm run check` (and full `npm run test:e2e` when touching core runtime/cross-subsystem paths).
- **Runtime, memory, delegation, tools, or command plane:** Cover `runner ↔ session ↔ tools ↔ memory ↔ delivery`, transport queues, and restart recovery with the affected `test/e2e/deterministic/<file>.test.ts` file(s).
- **`src/playbooks/*.md`:** + `npm run playbooks:measure`. **`evals/`:** + `npm run test:evals`.
- **Prompts/playbooks, tool guidance, memory recall, or task/delegation policy:** + `npm run eval -- plan --changed-since <ref>` and run affected `dev` cases when credentials exist.
- **Moving/splitting files:** `scripts/move-modules.mjs` (rewrites imports), then `npm run arch`.

Unit and deterministic e2e runs print copyable rerun commands and write Vitest JSON reports to `.cache/test-results/`.

## Core Structure

Dependencies flow strictly downward (same-layer imports forbidden; `import type` counts). `scripts/check-architecture.mjs` (`npm run arch`) is the executable source of truth (DAG, cycles, 900-line cap, `0/0/0` baseline — no new exceptions); the detailed per-module map lives in [dev-docs/architecture.md](dev-docs/architecture.md). Register any new top-level `src/` dir in `scripts/check-architecture.mjs`, [dev-docs/architecture.md](dev-docs/architecture.md), and the layer summary below:

- **L0:** `shared` (`src/shared/`), `commands` (`src/commands/catalog.ts`, `reply-limits.ts`)
- **L1:** `foundation` (`src/log.ts`, `paths.ts`, `executor.ts`, `file-store.ts`)
- **L2:** `security`, `usage`, `tasks` (execution in `runtime/task-lane*.ts`), `desk` (never parses channel ids), `playbooks`
- **L3:** `channel`, `tools-contract` (`src/tools/contract/`)
- **L4:** `config` (may only `import type` from `channel`)
- **L5:** `models`, `web`, `skills`, `mcp`
- **L6:** `memory`, `events` (never touches task files)
- **L7:** `jobs`, `subagents`
- **L8:** `tools` (`src/tools/` excluding `contract/`)
- **L9:** `agent`
- **L10:** `commands-router` (`src/commands/router.ts`), `app`
- **L11:** `dingtalk`, `webapi`, `tui` (never imports `runtime/`, `desk/` writes, or `webapi/`)
- **L12:** `runtime` (daemon composition root; everything except `tui`)
- **Entry:** `src/main.ts`, `src/index.ts` (sole compatibility promise & knip entry point — keep exports minimal and stable; everything else under `src/` is internal)

## Runtime Model

Config/state live under `APP_HOME_DIR` (`~/.pipiclaw` or `PIPICLAW_HOME`; paths in `src/paths.ts` & `src/desk/paths.ts`). Full lifecycle & concurrency map: [dev-docs/architecture.md](dev-docs/architecture.md).

- **App config:** `config.jsonc` (unified JSONC with offline `$schema`: `model`, `channels`, `tools`, `security`, `delegation`, `memoryMaintenance`, `logging` — product intent only; numeric thresholds stay code constants; TypeBox SSOT in `src/config/schema.ts` → `schemas/config.schema.json`), `auth.json` (credentials), `models.json` (custom providers/gateways).
- **App state (`state/`):** `daemon.lock` (one runtime per app home), `config.schema.json` (synced offline schema copy), `auth/identity.json`, `dingtalk/`, `webapi/` (socket, `keys.json` bearer hashes, conversations, responses), `tui/conversations.json`, `dispatch/`, `memory/`, `search-index/<desk>.sqlite` (derived incremental FTS5 index — rebuilt on deletion), `events/` (history + `trigger-dedupe/`), `logs/`, `usage/`, `jobs/`, `subagent-runs/`.
- **Workspace (`workspace/`):** `SOUL.md`, `AGENTS.md`, `MEMORY.md`, `ENVIRONMENT.md`, `CHANNELS.md` (generated), `skills/`, `sub-agents/`, `desk-bindings.json` (channel id → desk; sole binding record).
- **Desk (`workspace/desk-<desk>/`):** `desk.json` (optional alternate absolute `cwd` without moving state, plus optional `archivedAt`), `memory/<name>.md` (one durable fact per file) + generated `MEMORY.md` (never hand-edited), `journal/YYYY-MM-DD.md` (background maintenance only: reflect & task archive digester), `tasks/` (`<id>.md`, `<id>.jsonl`, `<id>.experiments.jsonl`, `.sessions/`, `.delivery/`, `.closing/`), `events/`, `subagent-artifacts/`, `inbox/`, `logs/`, `.memory-work/`, `work/<taskId>/`, working files.
  - Init creates `default`. Authorized human ingress auto-binds missing DingTalk bindings to `default` before attachments or command routing; existing bindings (even broken targets) stay intact. Other desks are created explicitly (`/desk new`, `pipiclaw tui --desk <x> --create`, `pipiclaw tui --here`). Reads and synthetic wakes never auto-bind; TUI opens `default` unless `--desk` is given. Unbound desks stay active while holding runnable tasks or task-spawning events (deliveries queue in `tasks/.delivery/` until rebind or `/tasks adopt`).
- **Conversation (`desk-<desk>/conversations/<kind>-<n>/`):** session JSONL, `active-session.json`, `context.jsonl`, `log.jsonl`, `last_prompt.json`. Channel ids (`<transport>:<native>`) are addresses, never path segments. `log.jsonl`/`context.jsonl` are cold storage — query via `session_search`.

## Engineering Rules

### Product & Design Principles
- Deliver the smallest complete workflow for common tasks, including recovery. Show common choices first, fold away advanced details and leave rare deployment options in files or the CLI when practical.
- Give each capability one owner. Share the same editor across entry points. Reuse domain logic, validation, permissions and lifecycle. Introduce abstractions only when concrete needs justify their upkeep.
- Map controls directly to existing settings. Preserve one source of truth, hand edits, comments and the meaning of omitted values. Show scope, effective values and when changes apply. Distinguish a successful save from successful activation.
- Keep inspection passive. Make connection tests and process starts explicit. Explain disruptive effects before confirmation and give a concrete recovery step on failure.

### Architecture, Code Placement & Docs Hygiene
- Preserve domain boundaries (`npm run arch`): move shared code downward or inject a lower-layer port. `scripts/architecture-baseline.json` is `0/0/0` — never add exceptions.
- **Primary channels vs. TUI:** DingTalk (`src/dingtalk/`) and Web Workbench / OpenAI Responses Web API (`src/webapi/` + `web/`) are the two primary channels (`Transport` implementations). `src/tui/` is the lightweight companion client over the local Web API socket — keep it small, refined, and free of TUI-specific runtime hacks.
- Place code in the lowest owning layer. Use kebab-case without repeating the directory (`events/commands.ts`, not `event-commands`), `<domain>/commands.ts` for slash handlers, and `types.ts` to break same-dir cycles. Avoid catch-all `utils`/`helpers`, barrel files, and re-export shims.
- Keep `src/main.ts` thin (`runtime/bootstrap.ts` owns assembly), prefer explicit types over `as any`, and prioritize runtime reliability over cosmetic refactors.
- Data migration is offline operator work — never add reusable migration scripts, old-format readers, compatibility fields, or migration-marker startup paths; keep current-format integrity checks and crash recovery.
- **Docs & comment hygiene (SSOT):** Keep every fact in one authoritative doc and link elsewhere. Specs in `dev-docs/specs/` live only during design/implementation plus **7 days post-landing**, after which durable contracts are absorbed into `docs/` & `dev-docs/architecture.md` and the spec is removed from `HEAD` (Git history/tags preserve full provenance). Keep `AGENTS.md` ≤ 20 KiB. In code comments, explain **current invariants and *why*** (concurrency, crash recovery, OS/process hygiene, active SDK quirks) — never leave orphan doc codes (`fix plan §`, `review 2026-`, bare `D#`/`P0`/`F6`) or "previously we did X" archaeology.

### Tools & Errors
- `tools/<name>.ts` is an adapter (schema, validation, domain call, `content`/`details`). Domain logic lives in its domain module, importing only `tools/contract/`, never `tools/`.
- Reject bad tool calls with `RecoverableToolError` (`src/shared/recoverable-error.ts`) when the model can fix it alone (missing field, unknown id, illegal transition). Throw plain `Error` only when the user must act or know (guard refusal, approval gate, corrupt state, real fault). Only plain errors reach chat — the test is **"can the model resolve this alone?"**, not severity.
- Every tool error or truncation output must include an actionable next step (e.g., `Use offset=N to continue`, `use grep instead`).
- `details` is the runtime channel (`buildToolSet` stamps `kind` authoritatively — tools omit `kind`); `content` is compact high-signal text (avoid raw `JSON.stringify`). Keep schemas single-purpose and lean (`TOOL_SCHEMA_TARGET_UNITS = 3,000`).
- Read-before-write / external-change notices are non-blocking soft notes (`Note: ...`), never hard errors.

### Runtime, Tasks, Events & Delegation
- **Single-owner concurrency invariants:** per-channel turns serialize through `ChannelQueue` (`runtime/channel-queue.ts`); busy state is owned solely by `TurnPhase` (`agent/types.ts`); per-desk memory writes share the process-level singleton `DeskMemoryQueue` (`memory/desk-memory-queue.ts` + `.locks/memory.lock`, never inline or key by channel); task mutations serialize via `withTaskMutation` (never hold it across long-running external commands such as `evalCommand`); config/state files use `writeFileAtomically`.
- `SubAgentRunManager` alone owns settlement, usage, leases, and completion wake (preserve idempotency markers). Run/job managers are per desk; wakes return to the starting channel only while still bound. The runtime owns durable external-run wake/recovery (embedded TUI runtimes stop with the terminal); `/stop` never cancels dispatched runs.
- Task state is derived solely by the runtime from observed facts — never model-declared (no `state`/`waiting`/`paused` tool params; "waiting with nothing to wake it" is unrepresentable). Tasks support flat `mode` (`standard` | `optimize` | `compete` | `evolve`; `optimize` runs in an isolated worktree via `task_trial` with immutable SHA-256 checks).
- Task steps run only in `runtime/task-lane.ts` in their own runner/session, never in a channel queue; silent by default except `task_report`, `task_ask`, and deterministic receipts/notices (persisted in `tasks/.delivery/`).
- Tasks are one-off projects; recurring/scheduled work is an event with a `task` template (`task.mode` rejects `optimize`). `VERDICT` is recorded information (Markdown-tolerant), never a runtime gate.
- External agents bypass Pipiclaw's guards — role command, CLI sandbox, host account, and env are the permission boundary (`mutates` is a workspace lease, not a sandbox; `write`/`edit` obey active RW checkout leases, `bash` and external processes do not). Maintain process/zombie hygiene (`pid > 1`, `LC_ALL=C TZ=UTC` `lstart`, `Z` state checks), avoid bare status-code failure regexes, put tasks before boilerplate in handoffs, preserve head+tail on wake/settlement truncation, and never re-inject initial envelopes on `follow_up`.
- Event admin commands (`events/commands.ts`) stay path-confined to the desk's `events/` and event history.

### Prompts, Playbooks, Memory & Commands
- Runtime playbooks (`src/playbooks/*.md`) are developer-curated and read-only at runtime; put mechanism knowledge there, not in a runtime-writable carrier. Gate fixed runtime prose (`RUNTIME_PROSE_TARGET_UNITS = 350`) and real runtime profiles (`RUNTIME_PROMPT_TARGET_UNITS = 700`) via `requires-tools` and optional `task-modes`. Never mutate/slide historical `toolResult` messages on normal turns (preserves KV prompt cache).
- Skills load only from `workspace/skills/` and `~/.agents/skills/` (valid workspace skills win on collisions; never desk/channel-scoped or merged with SDK auto-discovery; external edits need `/reload`).
- Memory reflection verifies reflected identifiers (paths, URLs, commits, commands) against source anchors (`memory/anchors.ts`).
- Adding a stateless slash report `/foo` touches exactly three files: `commands/catalog.ts`, `<domain>/commands.ts`, and `commands/router.ts`. Session commands (`/model`, `/compact`, …) live in `agent/session/command-extension.ts`.

## Test Layering

Three layers with distinct jobs (full admission guide: [dev-docs/reviews/test-quality.md](dev-docs/reviews/test-quality.md), eval guide: [dev-docs/evals.md](dev-docs/evals.md)):
- **Unit (`npm run check`):** one module's branches, edges, contracts. Default to **no net growth** (extend/replace first; justify growth with risk + count delta). Omit tests that only fail on wording, templates, private helpers, copied constants, or pure moves. Pin exact text only for protocols, persisted formats, escaping, and actionable ids (user copy shape is pinned by `test/user-copy-shape.test.ts`). Retain concurrency, recovery, persistence integrity, accounting/idempotency, security boundaries, and parser/budget edges.
- **Deterministic e2e (`npm run test:e2e`):** full-stack **mechanism** (timing, persistence, restart, delivery order, guard wiring). Hard rules: (1) mechanism only (prove bypass via `0` provider requests); (2) assert side effects, never literal reply copy; (3) use mock provider `hold`/`arrived`/`release` barriers — no `sleep` or polling controllable events; (4) cite the regression commit/failure class in a comment; (5) 100% offline & deterministic; (6) run a mutation check once and record it in the comment. Prove crash recovery via a separate daemon process (not in-process `restart()`).
- **Behavior evals (`npm run eval -- cycle`, not a gate):** real-model behavior quality (`dev` 6 cases, `core` 12×3, paired `candidate`). Run `npm run eval -- plan --changed-since <ref>` and affected `dev` cases (when credentials exist) on prompt/playbook/tool-guidance/memory-recall/task-policy changes; run `npm run test:evals` on `evals/` edits. Preserve failed evidence and never overwrite failures.

## User-Facing Copy Conventions

Applies to all human-visible runtime output (slash replies, pushes, progress cards, error bubbles, TUI). [界面用语对照](docs/interaction-and-commands.md#界面用语与内部术语对照) is the single source of Chinese UI terms; internal design terms (契约, 结算, 墓碑化 …) stay in dev docs and model text only.

- **Audiences & isolation:** Users (DingTalk, TUI) read Chinese (identifiers stay English with Chinese label, e.g. `类型（type）`); operators (CLI stdout/stderr, logs) read English; model text never enters user channels (use dual renderers `renderTaskLogLine`/`renderTaskLogLineForUser`, `renderTaskBoard`/`renderTaskBoardForUser`, guard `message`/`blocked`). Never leak tool names, prompt tags, `op=…`, or producer tags (`SUBAGENT`) into user copy; every next step is a concrete user/deployer action.
- **Shape rules** (pinned structurally by `test/user-copy-shape.test.ts`):
  1. Three shapes only: confirmation (1 sentence), report (bold headline + blocks), or error (1 reason + 1 next step; usage only on bad args).
  2. No `#` headings (`**bold**` first line); one flat `- ` bullet level (`flattenMarkdownForChat` reshapes quoted markdown).
  3. Route reports through `capReply` (DingTalk ≤ 1,500 chars); on truncation, name the next command. Empty state: `暂无 X。` + one-line "how to start".
  4. Runtime pushes carry the actionable id (task id, `run_…`) and use four markers only: ✅ done, ⚠️ needs attention, 🛑 stopped, ⏳ in progress (`✕` reserved for progress-card error lines).
  5. Derive shared copy: busy hint & `/help` grouping from `availableWhileBusy`, task states from `taskStateLabel`, queue/`/new` from `commands/catalog.ts`, durations from `formatElapsedZh`, doc links from `docsUrl`.
- **Logs:** `log.logWarn(event, message, { channelId, reason, fields })` with `<domain>.<object>.<verb>` event names, fixed `<Subject> failed` messages, and variable details in `reason`/`fields` ("task" = long-horizon task; "turn" = conversation round).

## Git & Release Hygiene

- Conventional Commits (`feat:`, `fix:`, `refactor:`, `test:`, `docs:`, `chore:`) with a concise imperative subject; explain *why* in the body when non-obvious.
- **Never add a `Co-Authored-By:` trailer** (or similar agent signature).
- Package version lives in `package.json` and the top-level package entry in `package-lock.json`.
- Pushing a `v*` tag matching `package.json` (or dispatching `.github/workflows/release.yml`) runs full offline verification, packs and smoke-tests the tarball, extracts `CHANGELOG.zh-CN.md`/`CHANGELOG.md`, and creates or updates the GitHub Release (with `SHA256SUMS.txt` and automatic prerelease detection). npm publishing stays manual via `scripts/publish.sh`.
