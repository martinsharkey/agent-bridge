---
id: TASK-42
title: 'v0.7.0 T5: the resume tool'
status: Test
assignee: []
created_date: '2026-10-29'
labels:
  - adlc-build
milestone: m-2
dependencies:
  - TASK-39
references:
  - docs/superpowers/plans/2026-10-25-hot-load-and-resume.md Task 5
  - commit 1a7ea3d (stage 1, as given by the lead; not verified with git)
priority: high
ordinal: 42000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Committed, release gate pending. MCP tool `resume` (and `buildResume`) reads the journal within a 2,000-token budget (8,000 characters): prunes abandoned trees and superseded steps/decisions, orders by `seq` never `ts`, sections "Open goals", "Evidence", "Blocked on" with next steps; other-seat reads only for policy lead or human seat; per-task offset index `journal/<seat>.idx.json` rebuilt if missing — 50,000 entries return in under 1 s; empty or torn journal yields a valid "no open work" summary. Tested in `test/resume.test.ts`. Plan Task 5 (Stage 1).
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Test suite green under Node 24 and Node 20.12 (release gate pending)
<!-- AC:END -->
