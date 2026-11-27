---
description: Deny a command or file change a background Codex job is waiting on
argument-hint: '[job-id] [--request <id>]'
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" deny $ARGUMENTS`
