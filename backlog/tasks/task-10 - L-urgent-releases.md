---
id: TASK-10
title: 'L: urgent releases'
status: Backlog
assignee: []
created_date: '2026-10-29T19:07:00Z'
labels:
  - adlc-build
milestone: m-1
dependencies: []
references:
  - docs/superpowers/briefs/agent-bridge-v061-self-heal.md item L
priority: medium
ordinal: 10000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
An annotated tag Urgency: security or critical marks a release urgent; a cheap 15-minute ls-remote check notices new tags; urgent tags update at once (normal tags wait); update --now CLI and command; UPDATE URGENT broadcast; after 30 minutes busy, warn then reload at next idle; never kill a task. Deferred from v0.6.2 scope.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Urgent tag applied within one quick-check cycle; normal tag waits; urgent tag not on main refused; deadline warning then reload on idle; update --now triggers a check
<!-- AC:END -->
