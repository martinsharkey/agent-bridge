---
id: TASK-19
title: '#55: owner channel (interim before #36)'
status: Backlog
assignee: []
created_date: '2026-10-29T19:09:00Z'
labels:
  - adlc-plan
milestone: m-1
dependencies: []
references:
  - gh issue 55; docs/superpowers/briefs/agent-bridge-v062-finish.md item 8
priority: medium
ordinal: 19000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Failed or deferred updates, STALE seats and blocked tasks never reach the owner. The v0.6.5 doorbell worktree (e0eecf4) shipped editor notifications for owner-level events as the interim; this open issue tracks the full owner channel before the RM4 phone channel.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Every owner-level event (update failed/deferred/waiting idle, STALE seat, blocked or interrupted task, pending approval) reaches the owner through a durable channel
<!-- AC:END -->
