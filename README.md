# Codex plugin for Claude Code (hybrid fork)

Use Codex from inside Claude Code for code reviews or to delegate tasks to Codex.

This is a fork of [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc) that keeps
everything the official plugin does and adds what was missing in day-to-day use: robust background
jobs, cancellation that actually stops the command, approvals, steering, forking, token and exit-code
reporting, a `codex exec` fallback and an MCP server. It installs under the same command names
(`/codex:*`), so it is a drop-in replacement: **install it instead of the official plugin, not next
to it.**

## What You Get

- `/codex:review` for a normal read-only Codex review
- `/codex:adversarial-review` for a steerable challenge review
- `/codex:rescue`, `/codex:transfer`, `/codex:status`, `/codex:result`, and `/codex:cancel` to delegate work, hand off sessions, and manage background jobs
- `/codex:approve`, `/codex:deny` and `/codex:approvals` to answer the prompts of a background job
- `/codex:steer` to redirect a running job, and `task --fork` to branch from an earlier thread
- `/codex:orchestrate` to have Claude plan and run several Codex jobs of different sizes and efforts (parallel scouts, worktree writers, reviewers, escalation)
- a dependency-free MCP server (`scripts/mcp-server.mjs`) so non-Claude-Code clients can use the same commands

### What changed from the official plugin

| Area | Official 1.0.6 | This fork |
| --- | --- | --- |
| App-server dies mid-turn | The job stays `running` forever and the shared broker wedges | The job fails in about a second, the broker exits and the next call starts a fresh one |
| `/codex:cancel` | Interrupts the turn; the shell command keeps running | Also cleans the thread's background terminals, so the command stops |
| Orphaned brokers | Live until `SessionEnd` runs | Exit on their own after `CODEX_COMPANION_BROKER_IDLE_MS` (30 min) and are not reused under a different `PATH` or `CODEX_HOME` |
| `CLAUDE_ENV_FILE` | Grows on every resume and compaction (upstream issue 528) | Rewritten in place, other tools' lines are kept |
| Job state on disk | World-readable (0644) | Owner-only (0600 files, 0700 directories) |
| Permissions | Read-only, or `--write` | `--sandbox read-only\|workspace-write\|danger-full-access` and `--approval never\|on-request\|on-failure`; read-only and `never` stay the defaults |
| Approvals | Refused with `-32601` | Background jobs ask; you answer with `/codex:approve` or `/codex:deny` |
| Results | Prose only | Token usage and every command's exit code in `--json`, `/codex:status` and `/codex:result` |
| Errors | Raw API text | Common failures (expired login, unsupported model, usage limit, stopped app-server) get a one-line hint |
| Codex without an app-server | Unsupported | Tasks run through `codex exec` and `/codex:setup` says what is unavailable |
| Protocol drift | Found by users | A test generates the installed Codex's JSON schema and fails if the plugin uses a method it lacks |

## Requirements

- **ChatGPT subscription (incl. Free) or OpenAI API key.**
  - Usage will contribute to your Codex usage limits. [Learn more](https://developers.openai.com/codex/pricing).
- **Node.js 18.18 or later**

## Install

If you have the official plugin installed, remove it first (`/plugin uninstall codex@openai-codex`): both register `/codex:*`.

Add the marketplace in Claude Code:

```bash
/plugin marketplace add gabrielsecco22/codex-plugin-cc
```

Install the plugin:

```bash
/plugin install codex@codex-hybrid
```

Reload plugins:

```bash
/reload-plugins
```

Then run:

```bash
/codex:setup
```

`/codex:setup` will tell you whether Codex is ready. If Codex is missing and npm is available, it can offer to install Codex for you.

If you prefer to install Codex yourself, use:

```bash
npm install -g @openai/codex
```

If Codex is installed but not logged in yet, run:

```bash
!codex login
```

After install, you should see:

- the slash commands listed below
- the `codex:codex-rescue` subagent in `/agents`

One simple first run is:

```bash
/codex:review --background
/codex:status
/codex:result
```

## Usage

### `/codex:review`

Runs a normal Codex review on your current work. It gives you the same quality of code review as running `/review` inside Codex directly.

> [!NOTE]
> Code review especially for multi-file changes might take a while. It's generally recommended to run it in the background.

Use it when you want:

- a review of your current uncommitted changes
- a review of your branch compared to a base branch like `main`

Use `--base <ref>` for branch review. It also supports `--wait` and `--background`. It is not steerable and does not take custom focus text. Use [`/codex:adversarial-review`](#codexadversarial-review) when you want to challenge a specific decision or risk area.

Examples:

```bash
/codex:review
/codex:review --base main
/codex:review --background
```

This command is read-only and will not perform any changes. When run in the background you can use [`/codex:status`](#codexstatus) to check on the progress and [`/codex:cancel`](#codexcancel) to cancel the ongoing task.

### `/codex:adversarial-review`

Runs a **steerable** review that questions the chosen implementation and design.

It can be used to pressure-test assumptions, tradeoffs, failure modes, and whether a different approach would have been safer or simpler.

It uses the same review target selection as `/codex:review`, including `--base <ref>` for branch review.
It also supports `--wait` and `--background`. Unlike `/codex:review`, it can take extra focus text after the flags.

Use it when you want:

- a review before shipping that challenges the direction, not just the code details
- review focused on design choices, tradeoffs, hidden assumptions, and alternative approaches
- pressure-testing around specific risk areas like auth, data loss, rollback, race conditions, or reliability

Examples:

```bash
/codex:adversarial-review
/codex:adversarial-review --base main challenge whether this was the right caching and retry design
/codex:adversarial-review --background look for race conditions and question the chosen approach
```

This command is read-only. It does not fix code.

### `/codex:rescue`

Hands a task to Codex through the `codex:codex-rescue` subagent.

Use it when you want Codex to:

- investigate a bug
- try a fix
- continue a previous Codex task
- take a faster or cheaper pass with a smaller model

> [!NOTE]
> Depending on the task and the model you choose these tasks might take a long time and it's generally recommended to force the task to be in the background or move the agent to the background.

It supports `--background`, `--wait`, `--resume`, and `--fresh`. If you omit `--resume` and `--fresh`, the plugin can offer to continue the latest rescue thread for this repo.

Examples:

```bash
/codex:rescue investigate why the tests started failing
/codex:rescue fix the failing test with the smallest safe patch
/codex:rescue --resume apply the top fix from the last run
/codex:rescue --model gpt-5.4-mini --effort medium investigate the flaky integration test
/codex:rescue --model spark fix the issue quickly
/codex:rescue --background investigate the regression
```

You can also just ask for a task to be delegated to Codex:

```text
Ask Codex to redesign the database connection to be more resilient.
```

**Notes:**

- if you do not pass `--model` or `--effort`, Codex chooses its own defaults.
- if you say `spark`, the plugin maps that to `gpt-5.3-codex-spark`
- follow-up rescue requests can continue the latest Codex task in the repo

### `/codex:transfer`

Creates a persistent Codex thread from the current Claude Code session and prints a `codex resume <session-id>` command.

Use it when you started a debugging or implementation conversation in Claude Code and want to continue that same context directly in Codex.

Examples:

```bash
/codex:transfer
/codex:transfer --source ~/.claude/projects/-Users-me-repo/<session-id>.jsonl
```

The plugin's existing `SessionStart` hook supplies the current transcript path automatically; `--source` is available as a manual override. The transfer uses Codex's external-agent session importer, so it follows the same conversion rules as importing Claude history in the Codex App and creates visible turns that can be continued in the App or TUI. The source must be under `~/.claude/projects`, and older Codex versions that do not expose session import must be upgraded before using this command.

### `/codex:status`

Shows running and recent Codex jobs for the current repository.

Examples:

```bash
/codex:status
/codex:status task-abc123
```

Use it to:

- check progress on background work
- see the latest completed job
- confirm whether a task is still running

### `/codex:result`

Shows the final stored Codex output for a finished job.
When available, it also includes the Codex session ID so you can reopen that run directly in Codex with `codex resume <session-id>`.

Examples:

```bash
/codex:result
/codex:result task-abc123
```

### `/codex:cancel`

Cancels an active background Codex job.

Examples:

```bash
/codex:cancel
/codex:cancel task-abc123
```

### `/codex:approve`, `/codex:deny` and `/codex:approvals`

A background task started with `--approval on-request` (or `on-failure`) pauses whenever Codex wants to
run a command or change files, and waits for you:

```bash
/codex:rescue --background --approval on-request --sandbox read-only create the release notes
/codex:approvals
/codex:approve task-abc123
/codex:approve task-abc123 --session
/codex:deny task-abc123
```

`/codex:status` also lists what a job is waiting on. A request nobody answers within
`CODEX_COMPANION_APPROVAL_TIMEOUT_MS` (default 15 minutes) is declined, so the job cannot hang. `--session`
asks Codex to remember the approval, and is refused if Codex did not offer it for that request. When Codex
offers no "decline", deny sends the "cancel" it does offer. Approvals need `--background`.

### `/codex:steer`

Sends new instructions to the turn a background job is running:

```bash
/codex:steer task-abc123 also keep the public API stable
```

### `/codex:orchestrate`

Claude acts as the orchestrator: it reads the repository, splits the goal into a few Codex jobs, sizes each one (read-only scout at `low`, writer at `medium`, deep or reviewer at `high`), shows you the plan, runs it wave by wave, checks the results itself and reports. Codex jobs are workers; Claude decides the plan and what counts as done.

```bash
/codex:orchestrate audit the auth module for session bugs
/codex:orchestrate --workflow tournament --max-parallel 3 implement slugify so check.py passes
/codex:orchestrate --dry-run --workflow partition migrate the handlers to the new client
```

Workflows (`--workflow auto` picks the cheapest that fits):

| Workflow | Shape |
|---|---|
| `survey` | several read-only scouts in parallel over different parts of the code |
| `pipeline` | plan, implement in a worktree, review the diff, fix what was confirmed |
| `partition` | parallel writers on disjoint parts, merged and checked together |
| `tournament` | 2-3 competing implementations in separate worktrees; Claude picks the winner by running the check |
| `debate` | an implementation plus an independent adversarial review and a break-it scout |
| `ladder` | start at `low`; on failure fork the job at a higher effort, up to `xhigh` |

`--max-parallel <n>` caps simultaneous jobs (default 4, at most 6), `--dry-run` prints the plan and stops, `--yes` skips the plan confirmation. Merging, cleanup and every Codex approval request always ask you; nothing is pushed.

Jobs that write run in their own `git worktree`, started from `HEAD`. Job state is kept per git root, so the orchestrator keeps a ledger of job id and directory and passes `--cwd` to `status`, `result`, `steer` and `cancel`. If you inspect those jobs by hand, do the same: `/codex:status` in the main repository does not list jobs started in a worktree.

### Sandbox and forking

`task` (and `/codex:rescue`) accept `--sandbox read-only|workspace-write|danger-full-access`. `--write` is
kept as an alias for `workspace-write`; `danger-full-access` prints a warning and is never chosen for you.
`--fork <job-id|thread-id>` starts from a copy of an earlier thread and leaves the original untouched.

### `/codex:setup`

Checks whether Codex is installed and authenticated.
If Codex is missing and npm is available, it can offer to install Codex for you.

You can also use `/codex:setup` to manage the optional review gate.

#### Enabling review gate

```bash
/codex:setup --enable-review-gate
/codex:setup --disable-review-gate
```

When the review gate is enabled, the plugin uses a `Stop` hook to run a targeted Codex review based on Claude's response. If that review finds issues, the stop is blocked so Claude can address them first.

> [!WARNING]
> The review gate can create a long-running Claude/Codex loop and may drain usage limits quickly. Only enable it when you plan to actively monitor the session.

## Typical Flows

### Review Before Shipping

```bash
/codex:review
```

### Hand A Problem To Codex

```bash
/codex:rescue investigate why the build is failing in CI
```

### Start Something Long-Running

```bash
/codex:adversarial-review --background
/codex:rescue --background investigate the flaky test
```

Then check in with:

```bash
/codex:status
/codex:result
```

## Codex Integration

The Codex plugin wraps the [Codex app server](https://developers.openai.com/codex/app-server). It uses the global `codex` binary installed in your environment and [applies the same configuration](https://developers.openai.com/codex/config-basic).

### Common Configurations

If you want to change the default reasoning effort or the default model that gets used by the plugin, you can define that inside your user-level or project-level `config.toml`. For example to always use `gpt-5.4-mini` on `high` for a specific project you can add the following to a `.codex/config.toml` file at the root of the directory you started Claude in:

```toml
model = "gpt-5.4-mini"
model_reasoning_effort = "high"
```

Your configuration will be picked up based on:

- user-level config in `~/.codex/config.toml`
- project-level overrides in `.codex/config.toml`
- project-level overrides only load when the [project is trusted](https://developers.openai.com/codex/config-advanced#project-config-files-codexconfigtoml)

Check out the Codex docs for more [configuration options](https://developers.openai.com/codex/config-reference).

### Moving The Work Over To Codex

Delegated tasks and any [stop gate](#what-does-the-review-gate-do) run can also be directly resumed inside Codex by running `codex resume` either with the specific session ID you received from running `/codex:result` or `/codex:status` or by selecting it from the list.

This way you can review the Codex work or continue the work there.

## Configuration

| Variable | Default | Effect |
| --- | --- | --- |
| `CODEX_COMPANION_BROKER_IDLE_MS` | `1800000` | A broker with no clients exits after this long |
| `CODEX_COMPANION_BROKER_START_TIMEOUT_MS` | `5000` | How long to wait for a new broker before using a private app-server |
| `CODEX_COMPANION_APPROVAL_TIMEOUT_MS` | `900000` | A pending approval is declined after this long |
| `CODEX_COMPANION_EXPERIMENTAL_API` | on | Set to `0` to stop opting in to the experimental app-server API (cancel then cannot stop the command) |
| `CODEX_COMPANION_MODE` | auto | `exec` forces the `codex exec` fallback |

`/codex:setup` reports the runtime in use (`app-server` or the `exec` fallback) and which features it supports.

## MCP server

`plugins/codex/scripts/mcp-server.mjs` speaks MCP over stdio with no dependencies and exposes the commands as
tools (`codex_task`, `codex_review`, `codex_status`, `codex_approve`, `codex_steer`, ...). Each tool runs the
same companion script, so permissions and job state match the slash commands. Point any MCP client at it:

```json
{ "mcpServers": { "codex": { "command": "node", "args": ["/path/to/plugins/codex/scripts/mcp-server.mjs"] } } }
```

## Credits and license

Based on [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc) by OpenAI, under the Apache
License 2.0 (see `LICENSE` and `NOTICE`). Changes in this fork are marked in the git history. The
approval, steering and session-control ideas follow the protocol use in
[kvokka/codex-mcp](https://github.com/kvokka/codex-mcp) (MIT), and the `codex exec` fallback and
compatibility report the ones in [xihuai18/codex-mcp](https://github.com/xihuai18/codex-mcp) (MIT); no code
was copied from either.

## FAQ

### Do I need a separate Codex account for this plugin?

If you are already signed into Codex on this machine, that account should work immediately here too. This plugin uses your local Codex CLI authentication.

If you only use Claude Code today and have not used Codex yet, you will also need to sign in to Codex with either a ChatGPT account or an API key. [Codex is available with your ChatGPT subscription](https://developers.openai.com/codex/pricing/), and [`codex login`](https://developers.openai.com/codex/cli/reference/#codex-login) supports both ChatGPT and API key sign-in. Run `/codex:setup` to check whether Codex is ready, and use `!codex login` if it is not.

### Does the plugin use a separate Codex runtime?

No. This plugin delegates through your local [Codex CLI](https://developers.openai.com/codex/cli/) and [Codex app server](https://developers.openai.com/codex/app-server/) on the same machine.

That means:

- it uses the same Codex install you would use directly
- it uses the same local authentication state
- it uses the same repository checkout and machine-local environment

### Will it use the same Codex config I already have?

Yes. If you already use Codex, the plugin picks up the same [configuration](#common-configurations).

### Can I keep using my current API key or base URL setup?

Yes. Because the plugin uses your local Codex CLI, your existing sign-in method and config still apply.

If you need to point the built-in OpenAI provider at a different endpoint, set `openai_base_url` in your [Codex config](https://developers.openai.com/codex/config-advanced/#config-and-state-locations).
