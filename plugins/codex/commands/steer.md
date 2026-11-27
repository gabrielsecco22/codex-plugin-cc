---
description: Send new instructions to the turn a background Codex job is running
argument-hint: '[job-id] <message>'
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" steer $ARGUMENTS`
