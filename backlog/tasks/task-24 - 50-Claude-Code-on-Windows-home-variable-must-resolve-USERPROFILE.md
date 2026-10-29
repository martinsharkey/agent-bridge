---
id: TASK-24
title: '#50: Claude Code on Windows - home variable must resolve (USERPROFILE)'
status: Backlog
assignee: []
created_date: '2026-10-29T19:10:00Z'
labels:
  - adlc-test
milestone: m-0
dependencies: []
references:
  - gh issue 50; docs/superpowers/briefs/agent-bridge-v062-finish.md item 2
priority: high
ordinal: 24000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
The MCP server reports CONNECTION_CLOSED on Windows because the config uses a home variable the host does not expand; doctor must expand each config with its own host rules and FAIL on a literal dollar-brace. Committed in the v0.6.5 doctor worktree (3f228db); open issue tracks verification on Windows by the owner's other machine.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 MCP config expands correctly on Windows; doctor FAILs on any unexpanded literal
<!-- AC:END -->
