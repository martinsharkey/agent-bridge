---
id: TASK-27
title: '#44: updater after a swap - VSIX install retry and post-swap init scope'
status: Backlog
assignee: []
created_date: '2026-10-29T19:10:00Z'
labels:
  - adlc-test
milestone: m-0
dependencies: []
references:
  - gh issue 44; docs/superpowers/briefs/agent-bridge-v062-finish.md item 4
priority: medium
ordinal: 27000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
VSIX install failure is never retried and post-swap init runs on every open workspace. The v0.6.5 updater worktree (7731d56) shipped the fallback and retry; the open issue tracks verification and any remainder.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Loaded extension version always matches the installed release; post-swap repair touches only recorded bridge-owned entries
<!-- AC:END -->
