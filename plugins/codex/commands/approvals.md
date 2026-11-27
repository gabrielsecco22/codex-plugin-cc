---
description: List the approvals background Codex jobs are waiting on
argument-hint: '[job-id]'
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" approvals $ARGUMENTS`
