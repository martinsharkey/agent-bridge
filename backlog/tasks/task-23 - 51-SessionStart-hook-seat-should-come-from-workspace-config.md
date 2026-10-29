---
id: TASK-23
title: '#51: SessionStart hook seat should come from workspace config'
status: Backlog
assignee: []
created_date: '2026-10-29T19:09:00Z'
labels:
  - adlc-test
milestone: m-0
dependencies: []
references:
  - gh issue 51; docs/superpowers/briefs/agent-bridge-v062-finish.md item 3
priority: medium
ordinal: 23000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
SessionStart hook says seat unset - set AGENT_BRIDGE_NAME; the Claude seat should come from workspace policy or the registry when the env var is unset. Committed in the v0.6.5 doctor worktree (3f228db); open issue tracks verification across hosts.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 session-start resolves the seat from policy or registry with no AGENT_BRIDGE_NAME env var
<!-- AC:END -->
