---
id: TASK-28
title: '#43: doctor installed-VSIX check misses hosts and sorts versions as strings'
status: Backlog
assignee: []
created_date: '2026-10-29T19:10:00Z'
labels:
  - adlc-test
milestone: m-0
dependencies: []
references:
  - gh issue 43; docs/superpowers/briefs/agent-bridge-v061-self-heal.md item I
priority: medium
ordinal: 28000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
The installed-VSIX check must search every registered host's extension folders (VS Code, Insiders, Bob) and pick the highest version with a numeric semver comparison. Committed in the v0.6.5 doctor worktree (3f228db); open issue tracks verification.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 An Insiders-only or Bob-only machine finds the VSIX; 0.6.0 and 0.10.0 give 0.10.0
<!-- AC:END -->
