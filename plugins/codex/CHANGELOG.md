# Changelog

## 1.1.1

### Fixed

- Several background jobs finishing at the same time no longer lose a status update. The job index is updated under a lock shared by all processes and replaced atomically, so a finished job can no longer stay `queued` forever and a reader can no longer see a half-written file. (Found by running six concurrent jobs: one of them stayed `queued` although its log showed it had completed.)

## 1.1.0 (hybrid fork)

Fork of 1.0.6 from openai/codex-plugin-cc.

### Fixed

- A job whose app-server or broker dies mid-turn now fails within about a second instead of staying `running` forever.
- The broker exits when its app-server dies, after `CODEX_COMPANION_BROKER_IDLE_MS` with no clients, and is not reused under a different `PATH` or `CODEX_HOME`.
- `/codex:cancel` also cleans the thread's background terminals so the shell command stops.
- `SessionStart` no longer appends duplicate exports to `CLAUDE_ENV_FILE` on every resume and compaction.
- Job state, records, logs and `broker.json` are written owner-only.

### Added

- `--sandbox` and `--approval` for `task`; `/codex:approve`, `/codex:deny`, `/codex:approvals`.
- `/codex:steer` and `task --fork`.
- Token usage and per-command exit codes in `--json`, `/codex:status` and `/codex:result`.
- Hints for common Codex failures.
- A `codex exec` fallback, a runtime and feature report in `/codex:setup`, and `scripts/mcp-server.mjs`.
- A protocol contract test against the installed Codex's generated JSON schema.

## 1.0.0

- Initial version of the Codex plugin for Claude Code
