<div align="center">

# Pipiclaw

**Your Always-On Personal AI Engineering Assistant — Powered by Web Workbench & DingTalk**

Review diffs, experiment curves, and live runs in the desktop **Web Workbench**, and hand off or follow up anytime from **DingTalk** — one self-hosted assistant that remembers your project conventions, orchestrates your models, MCP tools, and coding agents in the background, and comes back with verified deliverables.

<p>
  <a href="./README.md">简体中文</a> · <strong>English</strong> · <a href="https://github.com/oyasmi/pipiclaw/blob/master/docs/README.md">Documentation</a>
</p>

<p>
  <a href="https://www.npmjs.com/package/@oyasmi/pipiclaw"><img src="https://img.shields.io/npm/v/@oyasmi/pipiclaw?color=2563eb&label=npm" alt="npm version"></a>
  <a href="https://github.com/oyasmi/pipiclaw/actions/workflows/ci.yml"><img src="https://github.com/oyasmi/pipiclaw/actions/workflows/ci.yml/badge.svg?branch=master" alt="CI status"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D24.16.0-16a34a" alt="Node.js >= 24.16.0">
  <img src="https://img.shields.io/badge/platform-Linux%20%7C%20macOS%20%7C%20WSL2-64748b" alt="Platform">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-ea580c" alt="License: AGPL v3"></a>
</p>

**[Why Pipiclaw](#why-pipiclaw) · [In Action](#see-it-in-action) · [Quick Start](#quick-start) · [Core Capabilities](#core-capabilities) · [Slash Commands](#common-commands) · [FAQ](#faq) · [Docs](#documentation)**

</div>

---

## Why Pipiclaw

Even if you already pay for **Claude Code**, **Codex CLI**, **Cursor**, and top LLM APIs, three everyday gaps slow down real engineering work:

1. **Work stalls away from your desk — and chat alone hits a review wall**: Terminal coding CLIs die or go dark the moment you step away; yet when multiple background runs, worktree diffs, and optimization trials pile up, plain chat text quickly turns into a bottleneck for fast human review.
2. **Copy-pasting across disconnected tools**: You triage logs in one window, implement in Claude Code, review in Codex, and poke browsers or issue trackers separately — acting as human glue between isolated tools.
3. **Repeating project context every session**: Every fresh chat forgets your repo layout, deployment guardrails, and personal conventions unless you repeat them.

**Pipiclaw brings everything together into one always-on personal engineering assistant.** Running on your workstation or server, it centers on two primary channels — a built-in **Web Workbench** (a high-bandwidth browser control tower for multi-thread chat, 30-second task decisions, read-only Worktree Git Diff review, experiment curves, and workspace asset management) and **DingTalk** (zero public IP setup for mobile handoffs and async updates). **Use Web Workbench standalone with zero IM setup, use DingTalk standalone, or run both side by side sharing the exact same memory, tasks, and workers.**

| What You Care About | Typical Chatbots | Standalone Coding CLIs | **Pipiclaw** |
|---|---|---|---|
| **Reach & Review Bandwidth** | Mobile-friendly, but blind to local repos & tools | Full local power, but chained to a terminal window | **High-bandwidth Web Workbench + anytime DingTalk mobile access on one brain** |
| **Multi-Hour Background Work** | Times out after one reply | Blocks your terminal; stops on disconnect | **Dedicated background task lane + lossless foreground-to-background job promotion & restart recovery** |
| **Multi-Agent & Tool Synergy** | Locked to a single model | Separate tabs & manual context handoffs | **Orchestrates built-in models, external MCP servers & Claude / Codex / Cursor / Antigravity / Pi** |
| **Persistent Memory** | Ephemeral chats or brittle keyword search | Static rule files only | **Auto-curated long-term memory + daily journals + full-text search you can browse or permanently forget** |
| **Instant Human Control** | Wait until generation finishes | `Ctrl-C` at your keyboard | **One-click Web Workbench controls, or instant `/stop`, `/steer`, task pause & process kill in DingTalk** |

---

## See It in Action

Here is how the **Web Workbench + DingTalk** dual-channel loop plays out in a real workday:

```text
09:15  [On your commute · DingTalk DM]
You ──▶ "Switch the user export endpoint to streaming, add large-file unit tests in an
         isolated branch, and have codex-review independently audit the diff."

09:16  [Background task starts · Chat stays free]
Bot ──▶ Creates a background task, breaks down work items, and dispatches local claude-main
        inside a managed Git worktree to implement and run tests.
        (Meanwhile, you keep chatting in the same DingTalk thread about other issues.)

09:32  [Steer mid-flight]
You ──▶ "/tasks msg export-stream Preserve UTF-8 BOM compatibility for CSV exports"
        (Injected straight into the running task.)

09:50  [Back at your desk · Open Web Workbench]
Bot ──▶ claude-main passes tests → dispatches read-only codex-review → records VERDICT: PASS.
You ──▶ Spot the ready task pinned under "Needs Attention", open the Side-by-Side Git Diff
        viewer to inspect every changed file, and copy the one-line `git merge` command to
        land it on your branch — using zero extra LLM tokens.
```

What else users build into their daily workflow:

- **🖥️ High-Bandwidth Desktop Review, Effortless Mobile Control**: Track multiple threads, `optimize` benchmark curves, live sub-agent logs, and desk assets in the Web Workbench — then step away and seamlessly receive updates, answer task questions, or steer work from DingTalk.
- **⏰ Scheduled Inspections & Inbound Webhook Triggers**: Run Cron events with local gate scripts (**zero tokens spent when nothing changed**), or point GitHub / CI / monitoring alerts at inbound webhook triggers to automatically open investigation tasks and report back.
- **🔀 Route Every Subscription & MCP Tool Where It Shines**: Keep fast Q&A on economical models; send deep engineering work to `claude-*`, `codex-*`, `cursor-*`, `agy-*`, or `pi-*`; mount Playwright, Linear, GitHub, or internal database MCP servers under one unified orchestrator.
- **🗂️ Clean Multi-Project Separation**: Share the `default` desk across everything out of the box, or create isolated **Desks** in one click from the Web Workbench sidebar (or `/desk new`) — each with its own memory, tasks, events, and repository working directory.

---

## Quick Start

Go from zero to an always-on setup in minutes: **install & open Web Workbench (no DingTalk or key needed locally) → optionally connect DingTalk (zero public IP) → plug in external coding agents & MCP servers → keep it running 24/7**. *(For gateway recipes and step-by-step DingTalk setup tips, see **[docs/quickstart.md](https://github.com/oyasmi/pipiclaw/blob/master/docs/quickstart.md)**.)*

<details>
<summary>💡 <b>Shortcut: Paste this prompt into Claude Code / Codex / Cursor and let it set up Pipiclaw for you</b></summary>

```text
Please install and initialize Pipiclaw for me:

1. Check Node.js >= 24.16.0; stop and explain if it is not met.
2. Run npm install -g @oyasmi/pipiclaw; on a permission failure do not sudo on your own.
3. Run `pipiclaw auth status` once to initialize ~/.pipiclaw/.
4. Ask me whether I want to use an environment API key, a custom provider in ~/.pipiclaw/models.json, or run `pipiclaw auth login` myself; do not invent missing values.
5. Ask which channels I want to enable:
   - Desktop Web Workbench (fresh initialization already enables local loopback `channels.webapi.tcp: "127.0.0.1:8787"` and `channels.web.enabled: true` by default; direct local loopback needs no key; for remote/reverse-proxy access, issue a key with `pipiclaw webapi key add web --all-desks`, stored in `state/webapi/keys.json`).
   - DingTalk: collect clientId, clientSecret, my DingTalk staffId (for `allowFrom`), and optional cardTemplateId item by item, write them into `channels.dingtalk`, and set `enabled` to `true`.
6. When configuration is done, ask first whether to start: use `pipiclaw start` for background daemon mode (or foreground `pipiclaw run`) and run `pipiclaw doctor` for a read-only health check.
7. Honestly list the operations performed, files changed, URLs, verification results, and anything still missing; do not pretend it succeeded.
```

</details>

### Step 1: Install & Open the Web Workbench (No DingTalk or Key Required Locally)

Prerequisites: **Node.js `>= 24.16.0`** (latest 24.x security patch recommended) on **Linux / macOS >= 13.5** (on Windows, use **WSL2**). The npm package bundles the pre-built Web Workbench static assets with zero external CDN dependencies.

```bash
npm install -g @oyasmi/pipiclaw
```

Configure a model and start the service — fresh `~/.pipiclaw/config.jsonc` **already enables** the local loopback Web Workbench (`channels.webapi.tcp: "127.0.0.1:8787"` and `channels.web.enabled: true`, with `autoTitle` enabled by default), so no manual config edit is required to get started locally:

```bash
# Option A (fastest): run directly in an interactive terminal — on first run with no model configured,
# `pipiclaw start` walks you through model login and prints the http://127.0.0.1:8787/ URL
pipiclaw start

# Option B: configure credentials ahead of time via interactive login or environment variable
pipiclaw auth login              # 40+ built-in subscription OAuth & API-key providers
# or: export ANTHROPIC_API_KEY=sk-ant-...
pipiclaw start                   # start in the background and print http://127.0.0.1:8787/ (or `pipiclaw run` in foreground)
pipiclaw status                  # inspect status, PID, enabled channels, and log paths
```

The default `~/.pipiclaw/config.jsonc` already includes this local Web Workbench configuration (edit only if you want to change the port or disable it):

```jsonc
{
  "$schema": "./state/config.schema.json",
  "channels": {
    "webapi": {
      "enabled": true,
      "socket": true,
      "tcp": "127.0.0.1:8787"
    },
    "web": {
      "enabled": true
    }
  }
}
```

Open **`http://127.0.0.1:8787/`** in your browser — you are straight inside the **Pipiclaw Web Workbench**, ready to chat, switch desks, and manage background work!

- **Zero-friction local access**: Direct loopback requests (`127.0.0.1` / `localhost` / `[::1]`) authenticate automatically as the local owner with **no key required**.
- **LAN / remote / reverse-proxy access**: Bind the desired address (with `tls` or an HTTPS reverse proxy), run `pipiclaw webapi key add web --all-desks` (omit `--all-desks` to scope to `default`), and unlock in the browser to receive a same-origin `HttpOnly` signed session cookie. Removing the key revokes browser sessions immediately.
- **Custom gateways / local Ollama**: Copy the built-in `_examples` block in `~/.pipiclaw/models.json`, or check the [Configuration Guide](https://github.com/oyasmi/pipiclaw/blob/master/docs/configuration.md).

### Step 2: Connect DingTalk When Needed (No Public IP Required)

Pipiclaw uses **DingTalk Stream Mode**, so any workstation or private server with outbound internet access connects directly — no public IP, domain name, or webhook relay required:

1. Create an **Enterprise Internal App** on the [DingTalk Open Platform](https://open-dev.dingtalk.com/) and copy its **`Client ID`** and **`Client Secret`**.
2. Add the **Bot** capability, choose **Stream Mode** for message receiving, and publish the app.
3. *(Recommended)* Create an AI Card template and copy its **`Card Template ID`** for live streaming progress cards during long DM turns (for desktop widescreen rendering, see the [DingTalk widescreen card guide](https://open.dingtalk.com/document/development/configure-widescreen-cards); Pipiclaw enables `autoLayout` by default).

Enable `channels.dingtalk` in `~/.pipiclaw/config.jsonc` alongside Web Workbench so both channels share the same desks, memory, and tasks (or set `web.enabled: false` if you only want DingTalk):

```jsonc
{
  "$schema": "./state/config.schema.json",
  "channels": {
    "dingtalk": {
      "enabled": true,
      "clientId": "your-actual-client-id",
      "clientSecret": "your-actual-client-secret",
      "cardTemplateId": "optional-card-template-id",
      "allowFrom": ["your-dingtalk-staff-id"] // comments supported
    },
    "webapi": {
      "enabled": true,
      "socket": true,
      "tcp": "127.0.0.1:8787"
    },
    "web": {
      "enabled": true
    }
  }
}
```

- Only `clientId` and `clientSecret` are strictly required (`robotCode` falls back to `clientId`).
- For personal deployments, put your own DingTalk `staffId` in `allowFrom`; to allow specific trusted groups without listing every member, add their native group `conversationId`s to `allowFromGroup` (`[]` allows none; set `["*"]` only when intentionally opening access to everyone who can see the app).

Restart to apply channel changes:

```bash
pipiclaw restart
```

Open DingTalk on your phone or desktop, **DM the bot** or **@mention it in a group**, and seamlessly collaborate with the exact same assistant running in your Web Workbench!

### Step 3: Plug In External Coding Agents & MCP Servers (Optional)

#### 1. Built-In Scouts & External Coding Agents

Fresh installs ship with two read-only, shell-free built-in roles out of the box (`scout` for local codebase/log reconnaissance and `web-scout` for web & docs research). If you also have `claude`, `codex`, Cursor's `agent`, Antigravity's `agy`, or `pi` installed and logged in under the same OS user, detect and enable them interactively:

```bash
pipiclaw subagents list                          # inspect active roles and detected external CLI templates
pipiclaw subagents init                          # review permissions and interactively enable templates
# or install by name: pipiclaw subagents init claude-main codex-main codex-review
```

*(14 curated external templates covering `claude-*`, `codex-*`, `cursor-*`, `agy-*`, `pi-*`, `glm-*`, and read-only `codex-review` / `pi-review` are included with zero restart required — see [Sub-Agent Examples](https://github.com/oyasmi/pipiclaw/blob/master/examples/sub-agents/README.md).)*

#### 2. Mount External MCP Servers (`tools.mcp`)

Connect headless browsers (Playwright), issue trackers (Linear, GitHub), or internal databases by adding `tools.mcp.servers` (`stdio` or Streamable `http`) to `~/.pipiclaw/config.jsonc` — zero overhead when unconfigured:

```jsonc
{
  "tools": {
    "mcp": {
      "enabled": true,
      "servers": {
        "playwright": {
          "transport": "stdio",
          "command": "npx",
          "args": ["-y", "@playwright/mcp@latest", "--headless"],
          "description": "Headless browser automation and screenshots"
        }
      }
    }
  }
}
```

Send `/reload` in chat (or click reload in the Web Workbench's **Skills & MCP** view) to activate and inspect live connection status.

> [!IMPORTANT]
> **Permission Notice**: External coding agents and MCP servers run outside Pipiclaw's built-in command and path guards (and write-capable CLI templates enable autonomous edit flags by default). Review the [Security Guide](https://github.com/oyasmi/pipiclaw/blob/master/docs/security.md) and [Agent Delegation Guide](https://github.com/oyasmi/pipiclaw/blob/master/docs/sub-agents.md) before enabling them.

### Step 4: Keep It Running 24/7 in the Background (Recommended)

Use the built-in daemon commands for clean local background management without manual `nohup` / `kill`:

```bash
pipiclaw start      # launch in background (logs to ~/.pipiclaw/state/logs/daemon.log)
pipiclaw status     # check PID, uptime, Web Workbench / DingTalk status, and log paths
pipiclaw doctor     # read-only one-shot health check (config, models, proxy, channels, roles, lock)
pipiclaw restart    # gracefully stop, release lock, and start again
pipiclaw stop       # graceful SIGTERM shutdown (pass --force if needed)
```

For automatic crash restarts and boot startup on an always-on workstation, Mac mini, or server, supervise foreground `pipiclaw` (`pipiclaw run`) under `systemd` (Linux), `launchd` (macOS), or `pm2`:

```bash
pm2 start pipiclaw --name pipiclaw && pm2 save
```

See [Deployment & Operations](https://github.com/oyasmi/pipiclaw/blob/master/docs/deployment-and-operations.md) for Linux `systemd` units, macOS `launchd` plists, environment isolation, backups, and troubleshooting.

---

## Core Capabilities

### 🖥️ 1. Web Workbench: High-Bandwidth Desktop Control Tower (Zero Extra LLM Cost)

A self-hosted three-column responsive browser workbench (zero external CDN, Light / Dark / System themes) that surfaces every conversation and background runtime truth in one place — browsing, reviewing, and controlling tasks consumes **zero extra model tokens**:

- **Multi-Thread Chat & Desk Management**: Pin, rename, search, and track unread indicators across threads; filter or create desks and configure repository directories; switch models and thinking levels right from the composer; `/` command palette, collapsible tool/reasoning traces, mid-turn Steer / Follow-up / Stop, drag-and-drop image & file uploads, inline image Lightbox, and downloadable deliverable cards.
- **30-Second Task Decisions & Read-Only Diff Review**: Attention-prioritized **"Needs Attention"** section pinned at top (answer `task_ask` questions inline, one-click budget top-up & resume like `+10 steps` / `+$2`, one-click adopt frozen tasks into your current Web thread, stall alerts); structured Work Items and loop-log timeline with `VERDICT` badges; **strictly read-only managed Worktree Git Diff viewer** (Unified & Side-by-Side views + copyable host `git diff` / `git merge` commands — never mutates your branch behind your back); interactive pure-SVG **`optimize` experiment curves** (click any `kept` node to inspect that round's diff) and **`compete` side-by-side candidate comparisons**.
- **Live Runs/Jobs & Desk Assets Hub**: Real-time tracking of active and recent sub-agents and background jobs (stall indicators, read-only incremental log streaming, live mid-run Steer for internal sub-agents, one-click cancel, and "bring into chat to follow up"); unified views for **Memory & Journal** (category filters, probation health, one-click permanent forget, daily journal reader), **Events & Triggers** (timers, Cron jobs, redacted Webhook `curl` snippets & trigger history), and **Skills & MCP** (`SKILL.md` previews, live MCP status lights & hot reload).
- **Multi-Tab Right Inspector Dock**: Dock up to 8 tabs side by side (Markdown/file preview, Git Diffs, live Run/Job output, context & usage metrics) and safely open standalone `.md` files in a new browser tab.

### 📱 2. DingTalk Mobile Channel: Zero-Public-IP Async Companion

- **Reachable Anywhere, Live Progress & Native Files**: Connects outbound via DingTalk Stream Mode and shares the exact same desks, memory, and background tasks as your Web Workbench. Instant `🤔` reaction acknowledgments, on-demand rolling AI Cards for long DM turns, and native image/file delivery straight to your phone.
- **Steer Mid-Turn, Stay Quiet in Groups**: Send a message while busy to steer mid-turn (`/steer`) or queue with `/followup`; group chats stay card-free with semantic silence support, proactive group posting with real `@` mentions, cross-group file delivery, and group-level allowlists (`allowFromGroup`).

### 🛤️ 3. Background Tasks, High-Leverage Modes & Events / Triggers

- **Dedicated Task Lane & 4 Modes**: Multi-step projects progress across hours without blocking chat and recover cleanly across restarts. Beyond `standard` delivery tasks, Pipiclaw supports `optimize` (metric optimization in an isolated Git worktree with SHA-256 immutable path guards and atomic Keep/Revert trials), `compete` (parallel exploration & synthesis), and `evolve` (compounding living assets) — all guarded by step, USD, timeout, and error circuit breakers.
- **Reactive Async Orchestration**: Long foreground shell commands (120s default) automatically promote to background jobs on timeout instead of failing; completed jobs and delegations wake the assistant automatically and inject updates mid-turn without manual polling.
- **Timers, Cron Sensors & Inbound Webhook Triggers**: Schedule one-off reminders or Cron jobs gated by **zero-token local pre-action scripts**, or connect GitHub / CI / monitoring webhooks to `POST /v1/triggers/{desk}/{name}` (with HMAC-SHA256 verification, deduplication, and cooldowns) to spawn alerts or background tasks automatically.

### 🤝 4. Multi-Agent Delegation & Lightweight MCP Ecosystem

- **Lead Assistant + Specialized Workers**: Your lead assistant owns intent, context, and verification — dispatching out-of-the-box read-only built-in sub-agents (`scout`, `web-scout`, with `fork` context inheritance, mid-run progress reports, live steer, and session follow-up) or local **Claude Code / Codex CLI / Cursor CLI / Antigravity CLI / Pi CLI** for heavy multi-file coding and independent review.
- **Managed Git Worktrees & Crash-Safe Recovery**: Parallel write delegations spin up isolated Git worktrees backed by checkout read/write leases, support multi-turn session `follow_up`, and reconcile seamlessly across daemon restarts.
- **Zero-Cache-Churn MCP Client**: Daemon-wide lazy connection pool for `stdio` and Streamable HTTP MCP servers with fixed on-demand discovery proxy tools — zero overhead when unconfigured, and mounting dozens of external tools never bloats schemas or breaks prompt KV caching.

### 🧠 5. Transparent, Controllable & Full-Text Searchable Memory

- **Long-Term Conventions + Daily Journals + SQLite FTS5 Search**: Durable rules live in `memory/*.md` (verified against source anchors) and load automatically; daily progress lands in `journal/`; each desk maintains an incremental **SQLite FTS5** index over conversation transcripts, memories, journals, and archived tasks.
- **Probation & Permanent Forgetting**: Newly inferred habits enter a 30-day probation window first; delete unwanted entries permanently from the Web Workbench or via `/memory forget <name>` so background maintenance never brings them back.

### 🛡️ 6. Instant Takeover & 100% Local Plain-Text Data

- **LLM-Independent Control Plane**: Every Web Workbench action and commands like `/stop`, `/tasks`, `/subagents`, `/mcp`, `/status`, and `/usage` run directly in the local runtime — **responding instantly even if an upstream model API is slow or down**.
- **Plain-Text Ownership & Pragmatic Guards**: All configs, memories, journals, task specs, and usage ledgers live as readable plain text under `~/.pipiclaw/`, protected by a pragmatic command guard (default-allow for daily dev/ops + focused catastrophic-operation blacklist), sensitive path guard, and optional SSRF network guard.

### Mental Model at a Glance

```mermaid
flowchart LR
    subgraph Entry["Dual Primary Channels (Standalone or Side by Side)"]
        WEB["🖥️ Web Workbench<br/>(Desktop Browser Control Tower)"]
        DT["📱 DingTalk DM / Group<br/>(Zero-Public-IP Mobile Channel)"]
    end

    subgraph Assistant["Your Pipiclaw Assistant"]
        CMD["⚡ Instant UI Controls & Slash Commands<br/>(Zero-Token Takeover)"]
        CHAT["💬 Multi-Thread Chat & Routing"]
        TASK["🛤️ Background Tasks · Cron Events · Webhook Triggers"]
    end

    subgraph Desk["Desk (default / per-project workspaces)"]
        MEM["🧠 Long-Term Memory · Daily Journal · Full-Text Search · Repo CWD"]
    end

    subgraph Workers["Tools, MCP & Coding Agents"]
        LOCAL["🔍 Built-In Tools & Live Internal Sub-Agents"]
        CLI["🛠️ Claude Code · Codex · Cursor · Antigravity · Pi"]
        MCP["🧩 External MCP Servers<br/>(Playwright · Linear · GitHub ...)"]
    end

    WEB & DT --> CMD & CHAT
    CHAT & TASK <--> Desk
    CHAT & TASK --> LOCAL & CLI & MCP
```

| Everyday Term | What It Means for You |
|---|---|
| **Dual Primary Channels** | **Web Workbench** (high-bandwidth desktop browser control tower) and **DingTalk** (anytime mobile/async IM), both backed by the exact same runtime state. |
| **Channel** | A conversation thread (a Web Workbench thread, a DingTalk DM, or a DingTalk group), each keeping its own chat history. |
| **Desk** | A named workspace owning long-term memory, journals, tasks, events, and a repository working directory. Everything shares `default` out of the box; create more whenever you want project separation. |
| **Task** | A multi-step project advancing in the background (`standard`, `optimize`, `compete`, or `evolve`) without blocking chat — reviewable and steerable visually in Web Workbench or via `/tasks`. |
| **Event & Trigger** | A timer/Cron schedule or inbound webhook endpoint that wakes the assistant or spawns tasks, optionally gated by zero-token local check scripts. |
| **Sub-Agent & MCP** | Helpers and external integrations orchestrated by your assistant — built-in sub-agents, local coding CLIs, and lazily connected external MCP servers. |

---

## Common Commands

In the **Web Workbench**, switching models/thinking levels, managing desks, and reviewing tasks, diffs, runs, memory, events, or MCP status are all direct UI actions — and `/` slash commands work seamlessly in both **Web Workbench** and **DingTalk** (send `/help` for the full list, or `/help <command>` for examples):

### ⚡ Available Anytime (Handled locally in milliseconds — even mid-reply or if a model hangs)

| Command | When to Use It |
|---|---|
| `/help [command]` | Browse all commands, or view subcommands and examples for one (e.g. `/help tasks`) |
| `/status` | Check health, active model, context usage, task summary, and live background activity |
| `/stop` | Immediately abort the current chat reply (background tasks and active delegations keep running) |
| `/steer <message>` | Nudge or redirect a running reply on the fly (plain messages sent while busy do this by default) |
| `/followup <message>` | Queue your next request to run right after the current reply finishes |
| `/tasks [show\|msg\|adopt\|pause\|resume\|cancel...]` | Inspect background tasks, send instructions (`msg`), adopt reports, pause, resume with extra budget, or cancel |
| `/subagents [list\|show\|output\|cancel\|roles]` | Inspect active/recent Claude/Codex/Pi delegations, read live output, or `cancel` a process immediately |
| `/events <list\|show\|delete\|history>` | List or delete scheduled reminders, Cron jobs, and inbound triggers, or inspect trigger history |
| `/mcp [list\|show <name>]` | Read-only view of configured MCP servers, connection states, discovered tool counts, and env hints |
| `/desk [list\|new\|cwd\|bind\|archive\|unarchive]` | View desks, create a desk, set its repo directory, or archive/unarchive it (`bind` and changing `cwd` require idle) |
| `/usage [7d\|month]` | View token consumption and cost breakdown for your desk and globally |
| `/context [detail]` | Inspect system prompt size, tool schema footprint, and prompt cache hit stats |
| `/skills [list\|show <name>]` | List loaded workspace and shared user skills |
| `/new` | Start a fresh chat session while keeping your long-term desk memory intact |

### 🛋️ Available When Idle (Run after the current reply finishes)

| Command | When to Use It |
|---|---|
| `/memory [status\|list\|show\|journal\|forget]` | Browse saved memories, read daily journals, or permanently delete/block an item (`forget`) |
| `/model [name-or-substring] [--default]` | Check the active model or switch models (`--default` persists to `config.jsonc` while preserving comments) |
| `/thinking [low\|medium\|high\|cycle...] [--default]` | Tune reasoning depth (`--default` persists to `config.jsonc` while preserving comments) |
| `/compact [instructions]` | Compress a long chat history manually, optionally stating what details to preserve |
| `/session` | Check message turns, tool calls, and cumulative spend for the current conversation |
| `/reload` | Hot-reload updated skills, `config.jsonc` (including incremental MCP reconnects), and role profiles with diagnostics |

---

## Where Your Data & Config Live

Everything lives in `~/.pipiclaw/` (override anytime via `PIPICLAW_HOME=/your/path`) — backing up or moving machines is as simple as copying one folder:

```text
~/.pipiclaw/
├── config.jsonc      # Unified config (model, Web Workbench/DingTalk channels, MCP/web/task switches, security, logging; JSONC + offline $schema)
├── auth.json         # Model credentials (managed via pipiclaw auth login)
├── models.json       # Custom model providers, OpenAI-compatible gateways & local Ollama endpoints
├── state/            # Runtime state (incl. remote access key hashes, offline config.schema.json, logs, media & usage)
└── workspace/        # Your personal assets:
    ├── SOUL.md       # Customize assistant persona, tone & language preferences
    ├── AGENTS.md     # Shared engineering rules & workflow conventions
    ├── skills/       # Reusable workflow skills (also loads shared skills from ~/.agents/skills/)
    ├── sub-agents/   # Enabled external coding agent profiles (built-in scout / web-scout ready out of the box)
    └── desk-default/ # Default desk's memory/, daily journal/, tasks/, and events/
```

See the **[Configuration Guide](https://github.com/oyasmi/pipiclaw/blob/master/docs/configuration.md)** for custom gateways, proxies (`PIPICLAW_PROXY`), MCP servers, web search, and guard recipes.

---

## FAQ

<details>
<summary><b>1. Do I need DingTalk to use Pipiclaw, or can I use Web Workbench alone?</b></summary>

**You can use Web Workbench completely standalone.** Enable `channels.web`, configure a model, and open `http://127.0.0.1:8787/` for the full multi-thread chat, task review, Worktree Git Diff, live run monitoring, and asset management experience. You can enable DingTalk anytime later and both channels will share the exact same desks and tasks.
</details>

<details>
<summary><b>2. Do I need a public IP for DingTalk or remote Web Workbench access? How is access secured?</b></summary>

- **DingTalk**: Connects outbound via DingTalk's official Stream Mode — **no public IP, domain name, or tunnel required**.
- **Web Workbench**: Defaults to local `127.0.0.1` loopback with zero key setup. For LAN, remote, or reverse-proxy access, issue a high-entropy key via `pipiclaw webapi key add web --all-desks` behind TLS or an HTTPS reverse proxy; unlocking exchanges the key for a same-origin `HttpOnly; SameSite=Strict` signed session cookie, and removing the key revokes active browser sessions immediately.
</details>

<details>
<summary><b>3. Will background tasks keep running if I close my laptop lid?</b></summary>

Pipiclaw runs locally on the host where you installed it. If your laptop sleeps, the process pauses until wake-up (and then automatically reconnects and resumes). For **true 24/7 access** from your browser and phone, run Pipiclaw on an always-on desktop, Mac mini, home server, or cloud VM.
</details>

<details>
<summary><b>4. Do Claude Code / Codex / Cursor or external MCP servers cost extra? What is the security model?</b></summary>

Pipiclaw adds zero middleman fees — it invokes the official CLIs installed on your machine or the MCP servers you configure.
**Security scope**: Pipiclaw is built for individual developers (and small trusted setups), not hard multi-tenant SaaS isolation. External coding CLIs and MCP servers run under your OS user account and **bypass Pipiclaw's built-in command and path guards**. Run them in dedicated project directories or under a dedicated OS user. See the [Security Guide](https://github.com/oyasmi/pipiclaw/blob/master/docs/security.md).
</details>

<details>
<summary><b>5. How does web search work and how do I upgrade Pipiclaw?</b></summary>

- **Web search (enabled by default)**: Works immediately with keyless DuckDuckGo, and automatically upgrades to Parallel, Exa, Tavily, or Jina (with DuckDuckGo fallback) when `PARALLEL_API_KEY`, `EXA_API_KEY`, `TAVILY_API_KEY`, or `JINA_API_KEY` is exported. Customize or disable it under `tools.web` in `~/.pipiclaw/config.jsonc`.
- **Upgrade**: Run `npm install -g @oyasmi/pipiclaw@latest` followed by `pipiclaw restart`. All configs, memories, and task records under `~/.pipiclaw/` stay untouched.
</details>

---

## Documentation

Explore the full user guides in **[docs/README.md](https://github.com/oyasmi/pipiclaw/blob/master/docs/README.md)** *(currently primarily in Chinese)*:

| Goal | Guide |
|---|---|
| ⚡ Step-by-step onboarding, gateway snippets & DingTalk tips | [Quick Start Guide](https://github.com/oyasmi/pipiclaw/blob/master/docs/quickstart.md) |
| 🖥️ Web Workbench guide, remote keys, SDK & trigger integrations | [Web Workbench & API Guide](https://github.com/oyasmi/pipiclaw/blob/master/docs/webapi.md) |
| 💬 Master DMs, groups, AI Cards, desks & slash commands | [Interaction & Commands](https://github.com/oyasmi/pipiclaw/blob/master/docs/interaction-and-commands.md) |
| ⚙️ Configure custom models, gateways, proxies, web search & MCP | [Configuration Guide](https://github.com/oyasmi/pipiclaw/blob/master/docs/configuration.md) · [Field Reference](https://github.com/oyasmi/pipiclaw/blob/master/docs/configuration-reference.md) |
| 🤝 Set up & customize Claude Code / Codex / Cursor / Antigravity / Pi | [Agent Delegation](https://github.com/oyasmi/pipiclaw/blob/master/docs/sub-agents.md) · [Profile Examples](https://github.com/oyasmi/pipiclaw/blob/master/examples/sub-agents/README.md) |
| 📋 Run background tasks, metric optimization, Cron & webhook triggers | [Events & Tasks](https://github.com/oyasmi/pipiclaw/blob/master/docs/events-and-tasks.md) |
| 🧠 Manage long-term memory, journals, probation & forgetting | [Memory Guide](https://github.com/oyasmi/pipiclaw/blob/master/docs/memory.md) |
| 🧩 Build reusable Skills & review built-in tool / MCP boundaries | [Skills Guide](https://github.com/oyasmi/pipiclaw/blob/master/docs/skills.md) · [Built-In Tools](https://github.com/oyasmi/pipiclaw/blob/master/docs/tools.md) |
| 💡 Best practices for high-leverage autonomous delivery | [Leverage Notes](https://github.com/oyasmi/pipiclaw/blob/master/docs/leverage/README.md) |
| 🚀 Host 24/7 with systemd/pm2, review guards & troubleshoot | [Deployment & Operations](https://github.com/oyasmi/pipiclaw/blob/master/docs/deployment-and-operations.md) · [Security Guide](https://github.com/oyasmi/pipiclaw/blob/master/docs/security.md) · [Scaling & Concurrency](https://github.com/oyasmi/pipiclaw/blob/master/docs/scaling-and-concurrency.md) |

---

## Building from Source & Contributing

Want to build from source (including the Web Workbench frontend), customize locally, or contribute?

```bash
git clone https://github.com/oyasmi/pipiclaw.git
cd pipiclaw
npm install && npm --prefix web install
npm run build && npm run build:web && npm run check && npm run test:web
```

Find the architecture, engineering conventions, behavior evaluation guide, and design records in the [project development docs](https://github.com/oyasmi/pipiclaw/blob/master/dev-docs/README.md). Issues and Pull Requests are welcome!

---

## License

Licensed under the [GNU Affero General Public License v3.0 (AGPL-3.0)](./LICENSE).
