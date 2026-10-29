---
id: TASK-14
title: '#63: updater staged tests fail only under the extension host (Windows)'
status: Backlog
assignee: []
created_date: '2026-10-29T19:08:00Z'
labels:
  - adlc-test
milestone: m-0
dependencies: []
references:
  - gh issue 63; docs/superpowers/briefs/agent-bridge-v062-finish.md line 50
priority: high
ordinal: 14000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Staged tests fail only when run by the extension host on Windows and the output is discarded: save the failing run's output, name the failing test in the broadcast and doctor, and run the staged build and tests with a clean env (no ELECTRON_RUN_AS_NODE or VSCODE_) and the system node. Added to the ab-wt-updater worktree by the lead 2026-10-26.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Failing staged test output is preserved and named in broadcast and doctor; staged tests run under a clean env with system node
<!-- AC:END -->
