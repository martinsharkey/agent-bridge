---
id: TASK-25
title: >-
  #46: init --hosts ibm-bob writes an unexpanded home variable so the server
  never starts
status: Backlog
assignee: []
created_date: '2026-10-29T19:10:00Z'
labels:
  - adlc-build
milestone: m-1
dependencies: []
references:
  - gh issue 46
priority: high
ordinal: 25000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
init --hosts ibm-bob writes a home variable in args that Bob does not expand, so the server never starts and doctor still passes.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 init writes a config Bob can start; doctor detects a config the host cannot expand
<!-- AC:END -->
