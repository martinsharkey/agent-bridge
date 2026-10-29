---
id: TASK-1
title: Ship v0.6.1 duplicate-doorbell hotfix
status: Accepted
assignee: []
created_date: '2026-10-29T19:06:00Z'
labels:
  - adlc-release
milestone: m-0
dependencies: []
references:
  - CHANGELOG.md 0.6.1
priority: high
ordinal: 1000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
One installed Zoo produced two doorbells per window because extension ids were compared case-sensitively; ids are now compared case-insensitively and one window never runs two doorbells for the same seat.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Shipped as v0.6.1 per CHANGELOG
<!-- AC:END -->
